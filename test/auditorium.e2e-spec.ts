import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { randomBytes } from 'crypto';
import { DataSource, ILike } from 'typeorm';
import { AppModule } from 'src/app.module';
import { User } from 'src/user/entities/user.entity';
import { Auditorium } from 'src/auditorium/entities/auditorium.entity';
import { Seat } from 'src/auditorium/entities/seat.entity';
import { spyOnAllLogging } from './utils/spy-on-logging';

// Every user and auditorium this suite creates carries this prefix (email
// or name), so afterAll removes exactly this run's rows. Seats go with
// their auditorium (ON DELETE CASCADE).
const RUN_PREFIX = `e2e-aud-${Date.now()}-`;
const PASSWORD = randomBytes(12).toString('hex');
let emailSeq = 0;
const uniqueEmail = () => `${RUN_PREFIX}${emailSeq++}@test.dev`;
let nameSeq = 0;
const uniqueName = () => `${RUN_PREFIX}hall-${nameSeq++}`;

describe('Auditorium (e2e)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let adminToken: string;
  let userToken: string;

  const server = () => app.getHttpServer();
  const users = () => dataSource.getRepository(User);
  const auditoriums = () => dataSource.getRepository(Auditorium);
  const seats = () => dataSource.getRepository(Seat);

  const authed = (req: request.Test, token: string) =>
    req.set('Authorization', `Bearer ${token}`);

  // Registers a user (optionally promoted in the DB) and returns its token.
  const seedToken = async (isAdmin: boolean): Promise<string> => {
    const email = uniqueEmail();
    await request(server())
      .post('/auth/register')
      .send({ firstname: 'Ada', lastname: 'Aud', email, password: PASSWORD })
      .expect(201);
    if (isAdmin) {
      await users().update({ email }, { isAdmin: true });
    }
    const res = await request(server())
      .post('/auth/login')
      .send({ username: email, password: PASSWORD })
      .expect(201);
    return res.body.access_token;
  };

  const makeBody = (overrides: Record<string, unknown> = {}) => ({
    name: uniqueName(),
    rows: 3,
    seatsPerRow: 4,
    ...overrides,
  });

  const create = (body: Record<string, unknown>, token = adminToken) =>
    authed(request(server()).post('/auditorium').send(body), token);

  const createOk = async (overrides: Record<string, unknown> = {}) =>
    (await create(makeBody(overrides)).expect(201)).body as {
      id: number;
      name: string;
      capacity: number;
    };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    await app.init();
    dataSource = app.get(DataSource);

    adminToken = await seedToken(true);
    userToken = await seedToken(false);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await auditoriums().delete({ name: ILike(`${RUN_PREFIX}%`) });
      await users().delete({ email: ILike(`${RUN_PREFIX}%`) });
    }
    await app?.close();
  });

  describe('POST /auditorium', () => {
    it('should create the auditorium with rows x seatsPerRow seats', async () => {
      const res = await create(makeBody({ rows: 3, seatsPerRow: 4 })).expect(
        201,
      );

      expect(res.body).toMatchObject({ rows: 3, seatsPerRow: 4, capacity: 12 });
      const rows = await seats().find({
        where: { auditoriumId: res.body.id },
        order: { row: 'ASC', number: 'ASC' },
      });
      expect(rows).toHaveLength(12);
      expect(rows[0]).toMatchObject({ row: 1, number: 1 });
      expect(rows[11]).toMatchObject({ row: 3, number: 4 });
    });

    it('should trim the name', async () => {
      const name = uniqueName();

      const res = await create(makeBody({ name: `  ${name} ` })).expect(201);

      expect(res.body.name).toBe(name);
    });

    it('should return 409 for a taken name and leave the existing auditorium intact', async () => {
      const first = await createOk({ rows: 3, seatsPerRow: 4 });

      const res = await create(
        makeBody({ name: first.name, rows: 1, seatsPerRow: 1 }),
      ).expect(409);

      expect(res.body.message).toBe(
        'An auditorium with this name already exists',
      );
      // Scoped to this run's rows: the shared DB may get other writes.
      expect(await auditoriums().countBy({ name: first.name })).toBe(1);
      expect(await seats().countBy({ auditoriumId: first.id })).toBe(12);
    });

    it.each([
      ['rows 0', { rows: 0 }],
      ['seatsPerRow 101', { seatsPerRow: 101 }],
      ['rows as a string', { rows: '3' }],
      ['an unknown field', { capacity: 1 }],
    ])(
      'should reject %s with 400 and create nothing',
      async (_label, override) => {
        const name = uniqueName();

        await create(makeBody({ name, ...override })).expect(400);

        expect(await auditoriums().findOneBy({ name })).toBeNull();
      },
    );

    it('should reject a NUL in the name with 400', async () => {
      await create(makeBody({ name: `${RUN_PREFIX}a\u0000b` })).expect(400);
    });

    it('should forbid a non-admin with 403', async () => {
      const name = uniqueName();

      await create(makeBody({ name }), userToken).expect(403);

      expect(await auditoriums().findOneBy({ name })).toBeNull();
    });

    it('should require a token (401)', async () => {
      await request(server()).post('/auditorium').send(makeBody()).expect(401);
    });

    it('should require a token (401) for PATCH and DELETE, changing nothing', async () => {
      const created = await createOk();

      await request(server())
        .patch(`/auditorium/${created.id}`)
        .send({ name: uniqueName() })
        .expect(401);
      await request(server()).delete(`/auditorium/${created.id}`).expect(401);

      expect(
        (await auditoriums().findOneByOrFail({ id: created.id })).name,
      ).toBe(created.name);
    });

    it('should return 404 for PATCH and DELETE of an unknown id', async () => {
      const { id } = await createOk();
      await auditoriums().delete({ id });

      await authed(
        request(server())
          .patch(`/auditorium/${id}`)
          .send({ name: uniqueName() }),
        adminToken,
      ).expect(404);
      await authed(
        request(server()).delete(`/auditorium/${id}`),
        adminToken,
      ).expect(404);
    });
  });

  describe('GET /auditorium', () => {
    it('should list auditoriums publicly, with capacity and without seats', async () => {
      const created = await createOk({ rows: 2, seatsPerRow: 5 });

      const res = await request(server()).get('/auditorium').expect(200);

      const listed = res.body.find((a: { id: number }) => a.id === created.id);
      expect(listed).toMatchObject({ name: created.name, capacity: 10 });
      expect(listed).not.toHaveProperty('seats');
    });
  });

  describe('GET /auditorium/:id', () => {
    it('should return the auditorium with its seats in row/number order, publicly', async () => {
      const created = await createOk({ rows: 2, seatsPerRow: 2 });

      const res = await request(server())
        .get(`/auditorium/${created.id}`)
        .expect(200);

      expect(res.body.capacity).toBe(4);
      expect(res.body.seats.map((s: Seat) => [s.row, s.number])).toEqual([
        [1, 1],
        [1, 2],
        [2, 1],
        [2, 2],
      ]);
    });

    it('should return 404 for an unknown id', async () => {
      const { id } = await createOk();
      await auditoriums().delete({ id });

      await request(server()).get(`/auditorium/${id}`).expect(404);
    });

    it.each(['abc', '0x10', '0', '2147483648'])(
      'should return 400 for id %p',
      async (id) => {
        await request(server()).get(`/auditorium/${id}`).expect(400);
      },
    );
  });

  describe('PATCH /auditorium/:id', () => {
    const patch = (
      id: number,
      body: Record<string, unknown>,
      token = adminToken,
    ) => authed(request(server()).patch(`/auditorium/${id}`).send(body), token);

    it('should rename the auditorium', async () => {
      const { id } = await createOk();
      const name = uniqueName();

      const res = await patch(id, { name }).expect(200);

      expect(res.body.name).toBe(name);
      expect((await auditoriums().findOneByOrFail({ id })).name).toBe(name);
    });

    it.each([
      ['rows', { rows: 1 }],
      ['seatsPerRow', { seatsPerRow: 1 }],
    ])(
      'should reject changing %s with 400 and keep the seats',
      async (_l, body) => {
        const { id } = await createOk({ rows: 3, seatsPerRow: 4 });

        await patch(id, body).expect(400);

        expect(await seats().countBy({ auditoriumId: id })).toBe(12);
      },
    );

    it('should return 400 for an empty body', async () => {
      const { id } = await createOk();

      await patch(id, {}).expect(400);
    });

    it('should return 409 when renaming to a taken name', async () => {
      const taken = await createOk();
      const { id } = await createOk();

      await patch(id, { name: taken.name }).expect(409);
    });

    it('should forbid a non-admin with 403', async () => {
      const created = await createOk();

      await patch(created.id, { name: uniqueName() }, userToken).expect(403);

      expect(
        (await auditoriums().findOneByOrFail({ id: created.id })).name,
      ).toBe(created.name);
    });
  });

  describe('DELETE /auditorium/:id', () => {
    it('should delete the auditorium and its seats', async () => {
      const { id } = await createOk();

      await authed(
        request(server()).delete(`/auditorium/${id}`),
        adminToken,
      ).expect(200);

      expect(await auditoriums().findOneBy({ id })).toBeNull();
      expect(await seats().countBy({ auditoriumId: id })).toBe(0);
    });

    it('should forbid a non-admin with 403', async () => {
      const { id } = await createOk();

      await authed(
        request(server()).delete(`/auditorium/${id}`),
        userToken,
      ).expect(403);

      expect(await auditoriums().findOneBy({ id })).not.toBeNull();
    });
  });

  describe('logging', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('should not log on a successful create or a rejected duplicate', async () => {
      const body = makeBody();
      const logging = spyOnAllLogging();

      await create(body).expect(201);
      await create(body).expect(409);

      logging.expectNoLogging();
    });
  });
});
