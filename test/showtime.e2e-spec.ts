import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { randomBytes } from 'crypto';
import { DataSource, ILike, In } from 'typeorm';
import { AppModule } from 'src/app.module';
import { User } from 'src/user/entities/user.entity';
import { Movie } from 'src/movie/entities/movie.entity';
import { Auditorium } from 'src/auditorium/entities/auditorium.entity';
import { Showtime } from 'src/showtime/entities/showtime.entity';
import { Genre } from 'src/types';
import { ConfigService } from '@nestjs/config';
import { ShowtimeService } from 'src/showtime/showtime.service';
import { resetThrottle } from './utils/reset-throttle';

// Every user, movie and auditorium this suite creates carries this prefix,
// so afterAll removes exactly this run's rows (showtimes first: their FKs
// RESTRICT deletes of movies and auditoriums).
const RUN_PREFIX = `e2e-show-${Date.now()}-`;
const PASSWORD = randomBytes(12).toString('hex');
let seq = 0;
const unique = (kind: string) => `${RUN_PREFIX}${kind}-${seq++}`;

const DAY_MS = 24 * 3600_000;
const MIN_MS = 60_000;
const OVERLAP_MESSAGE =
  'Auditorium is already booked for an overlapping showtime';

// A calendar day about a year ahead, offset per test so tests don't share
// days.
let dayOffset = 0;
const nextDay = () => {
  const day = new Date(Date.now() + (365 + dayOffset++) * DAY_MS);
  return day.toISOString().slice(0, 10);
};

// The zone's UTC offset (ms) at an instant, from Intl.
const offsetMs = (instant: number, timeZone: string) => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(new Date(instant))
      .map((p) => [p.type, Number(p.value)]),
  );
  const wall = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return wall - instant;
};

// The instant of wall-clock `time` on `day` in APP_TIMEZONE, so a showtime
// lands on that calendar day whatever the zone. Two passes settle the offset
// across a DST change.
const at = (day: string, time: string) => {
  const zone = process.env.APP_TIMEZONE || 'UTC';
  const wall = Date.parse(`${day}T${time}:00Z`);
  let instant = wall - offsetMs(wall, zone);
  instant = wall - offsetMs(instant, zone);
  return new Date(instant).toISOString();
};
const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);

type ShowtimeBody = {
  id: number;
  movieId: number;
  auditoriumId: number;
  startsAt: string;
  endsAt: string;
  price: string;
};
type GroupBody = {
  movie: { id: number; title: string };
  showtimes: (ShowtimeBody & { auditorium: Record<string, unknown> })[];
};

describe('Showtime (e2e)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let adminToken: string;
  let userToken: string;

  const server = () => app.getHttpServer();
  const users = () => dataSource.getRepository(User);
  const movies = () => dataSource.getRepository(Movie);
  const auditoriums = () => dataSource.getRepository(Auditorium);
  const showtimes = () => dataSource.getRepository(Showtime);

  const authed = (req: request.Test, token: string) =>
    req.set('Authorization', `Bearer ${token}`);

  // CLEANUP_BUFFER_MIN as the app read it (ConfigModule loads .env into
  // process.env); the Interface default is 15.
  const bufferMin = () => {
    const raw = process.env.CLEANUP_BUFFER_MIN;
    return raw === undefined || raw === '' ? 15 : Number(raw);
  };
  const appTimeZone = () => process.env.APP_TIMEZONE || 'UTC';

  const seedToken = async (isAdmin: boolean): Promise<string> => {
    const email = `${unique('user')}@test.dev`;
    await request(server())
      .post('/auth/register')
      .send({ firstname: 'Sho', lastname: 'Time', email, password: PASSWORD })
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

  const seedMovie = async (overrides: Partial<Movie> = {}): Promise<Movie> =>
    movies().save(
      movies().create({
        title: unique('movie'),
        description: 'A seeded movie.',
        durationMinutes: 120,
        genre: 'drama' as Genre,
        releaseDate: '2010-07-16',
        posterUrl: null,
        ...overrides,
      }),
    );

  const seedAuditorium = async (): Promise<{ id: number; name: string }> => {
    const res = await authed(
      request(server())
        .post('/auditorium')
        .send({ name: unique('hall'), rows: 2, seatsPerRow: 2 }),
      adminToken,
    ).expect(201);
    return res.body;
  };

  const create = (body: Record<string, unknown>, token = adminToken) =>
    authed(request(server()).post('/showtime').send(body), token);

  const createOk = async (body: Record<string, unknown>) =>
    (await create({ price: '12.50', ...body }).expect(201))
      .body as ShowtimeBody;

  const listDay = (query: Record<string, unknown>) =>
    request(server()).get('/showtime').query(query);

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

  beforeEach(() => {
    resetThrottle(app);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      const runMovieIds = (
        await movies().findBy({ title: ILike(`${RUN_PREFIX}%`) })
      ).map((m) => m.id);
      const runAuditoriumIds = (
        await auditoriums().findBy({ name: ILike(`${RUN_PREFIX}%`) })
      ).map((a) => a.id);
      if (runMovieIds.length > 0) {
        await showtimes().delete({ movieId: In(runMovieIds) });
      }
      if (runAuditoriumIds.length > 0) {
        await showtimes().delete({ auditoriumId: In(runAuditoriumIds) });
      }
      await movies().delete({ title: ILike(`${RUN_PREFIX}%`) });
      await auditoriums().delete({ name: ILike(`${RUN_PREFIX}%`) });
      await users().delete({ email: ILike(`${RUN_PREFIX}%`) });
    }
    await app?.close();
  });

  describe('POST /showtime', () => {
    it('should create the showtime with endsAt = startsAt + duration + buffer', async () => {
      const movie = await seedMovie({ durationMinutes: 120 });
      const hall = await seedAuditorium();
      const startsAt = at(nextDay(), '12:00');

      const res = await create({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt,
        price: '12.50',
      }).expect(201);

      expect(res.body).toMatchObject({
        movieId: movie.id,
        auditoriumId: hall.id,
        price: '12.50',
      });
      expect(new Date(res.body.startsAt).toISOString()).toBe(
        new Date(startsAt).toISOString(),
      );
      expect(Date.parse(res.body.endsAt) - Date.parse(startsAt)).toBe(
        (120 + bufferMin()) * MIN_MS,
      );
    });

    it('should reject an overlapping showtime in the same auditorium with 409', async () => {
      const movie = await seedMovie();
      const hall = await seedAuditorium();
      const day = nextDay();
      await createOk({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt: at(day, '12:00'),
      });

      const res = await create({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt: at(day, '13:00'),
        price: '9.00',
      }).expect(409);

      expect(res.body.message).toBe(OVERLAP_MESSAGE);
      expect(await showtimes().countBy({ auditoriumId: hall.id })).toBe(1);
    });

    // tstzrange is half-open: [startsAt, endsAt).
    it('should accept a showtime starting exactly at the previous endsAt', async () => {
      const movie = await seedMovie();
      const hall = await seedAuditorium();
      const first = await createOk({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt: at(nextDay(), '11:00'),
      });

      await create({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt: first.endsAt,
        price: '12.50',
      }).expect(201);
    });

    it('should accept the same time in another auditorium', async () => {
      const movie = await seedMovie();
      const hallA = await seedAuditorium();
      const hallB = await seedAuditorium();
      const startsAt = at(nextDay(), '12:00');
      await createOk({ movieId: movie.id, auditoriumId: hallA.id, startsAt });

      await create({
        movieId: movie.id,
        auditoriumId: hallB.id,
        startsAt,
        price: '12.50',
      }).expect(201);
    });

    it("should reject a past startsAt with 400 'startsAt must be in the future'", async () => {
      const movie = await seedMovie();
      const hall = await seedAuditorium();

      const res = await create({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt: new Date(Date.now() - DAY_MS).toISOString(),
        price: '12.50',
      }).expect(400);

      expect(res.body.message).toBe('startsAt must be in the future');
      expect(await showtimes().countBy({ auditoriumId: hall.id })).toBe(0);
    });

    it('should return 404 for an unknown movie', async () => {
      const gone = await seedMovie();
      await movies().delete({ id: gone.id });
      const hall = await seedAuditorium();

      const res = await create({
        movieId: gone.id,
        auditoriumId: hall.id,
        startsAt: at(nextDay(), '12:00'),
        price: '12.50',
      }).expect(404);

      expect(res.body.message).toBe(`Movie with ID ${gone.id} not found`);
    });

    it('should return 404 for an unknown auditorium', async () => {
      const movie = await seedMovie();
      const gone = await seedAuditorium();
      await auditoriums().delete({ id: gone.id });

      const res = await create({
        movieId: movie.id,
        auditoriumId: gone.id,
        startsAt: at(nextDay(), '12:00'),
        price: '12.50',
      }).expect(404);

      expect(res.body.message).toBe(`Auditorium with ID ${gone.id} not found`);
    });

    it.each([
      ['a startsAt without an offset', { startsAt: '2099-01-10T12:00:00' }],
      ['a numeric price', { price: 12.5 }],
      ['a client-supplied endsAt', { endsAt: '2099-01-10T14:00:00Z' }],
    ])('should reject %s with 400', async (_label, override) => {
      const movie = await seedMovie();
      const hall = await seedAuditorium();

      await create({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt: at(nextDay(), '12:00'),
        price: '12.50',
        ...override,
      }).expect(400);

      expect(await showtimes().countBy({ auditoriumId: hall.id })).toBe(0);
    });

    it('should forbid a non-admin with 403 and create nothing', async () => {
      const movie = await seedMovie();
      const hall = await seedAuditorium();

      await create(
        {
          movieId: movie.id,
          auditoriumId: hall.id,
          startsAt: at(nextDay(), '12:00'),
          price: '12.50',
        },
        userToken,
      ).expect(403);

      expect(await showtimes().countBy({ auditoriumId: hall.id })).toBe(0);
    });

    it('should require a token (401)', async () => {
      await request(server()).post('/showtime').send({}).expect(401);
    });
  });

  describe('GET /showtime?date=', () => {
    it('should group the day by movie title, with showtimes in start order and their auditorium', async () => {
      const day = nextDay();
      // Seeded so that neither creation order nor id order is title order.
      const movieB = await seedMovie({ title: `${RUN_PREFIX}b-${seq++}` });
      const movieA = await seedMovie({ title: `${RUN_PREFIX}a-${seq++}` });
      const hallA = await seedAuditorium();
      const hallB = await seedAuditorium();
      const hallC = await seedAuditorium();
      const a2 = await createOk({
        movieId: movieA.id,
        auditoriumId: hallA.id,
        startsAt: at(day, '13:00'),
      });
      const b1 = await createOk({
        movieId: movieB.id,
        auditoriumId: hallB.id,
        startsAt: at(day, '11:00'),
      });
      const a1 = await createOk({
        movieId: movieA.id,
        auditoriumId: hallC.id,
        startsAt: at(day, '11:00'),
      });
      // Another day: must not appear.
      await createOk({
        movieId: movieA.id,
        auditoriumId: hallA.id,
        startsAt: at(addDays(day, 1), '12:00'),
      });

      const res = await listDay({ date: day }).expect(200);

      const runGroups = (res.body as GroupBody[]).filter((g) =>
        [movieA.id, movieB.id].includes(g.movie.id),
      );
      expect(
        runGroups.map((g) => [g.movie.id, g.showtimes.map((s) => s.id)]),
      ).toEqual([
        [movieA.id, [a1.id, a2.id]],
        [movieB.id, [b1.id]],
      ]);
      expect(runGroups[0].movie.title).toBe(movieA.title);
      expect(runGroups[0].showtimes[1]).toMatchObject({
        price: '12.50',
        auditorium: { id: hallA.id, name: hallA.name },
      });
      expect(runGroups[0].showtimes[1].auditorium).not.toHaveProperty('rows');
      expect(runGroups[0].showtimes[1].auditorium).not.toHaveProperty('seats');
    });

    it('should filter by movieId', async () => {
      const day = nextDay();
      const wanted = await seedMovie();
      const other = await seedMovie();
      const hallA = await seedAuditorium();
      const hallB = await seedAuditorium();
      await createOk({
        movieId: wanted.id,
        auditoriumId: hallA.id,
        startsAt: at(day, '12:00'),
      });
      await createOk({
        movieId: other.id,
        auditoriumId: hallB.id,
        startsAt: at(day, '12:00'),
      });

      const res = await listDay({ date: day, movieId: wanted.id }).expect(200);

      expect((res.body as GroupBody[]).map((g) => g.movie.id)).toEqual([
        wanted.id,
      ]);
    });

    it('should return [] for a date with nothing scheduled', async () => {
      const idle = await seedMovie();

      const res = await listDay({ date: nextDay(), movieId: idle.id }).expect(
        200,
      );

      expect(res.body).toEqual([]);
    });

    // Day bounds come from APP_TIMEZONE; in UTC, 23:30Z belongs to its own
    // day and 00:30Z to the next.
    (appTimeZone() === 'UTC' ? it : it.skip)(
      'should split days at midnight in APP_TIMEZONE (UTC)',
      async () => {
        const day = nextDay();
        const movie = await seedMovie({ durationMinutes: 30 });
        const hallA = await seedAuditorium();
        const hallB = await seedAuditorium();
        const late = await createOk({
          movieId: movie.id,
          auditoriumId: hallA.id,
          startsAt: at(day, '23:30'),
        });
        const early = await createOk({
          movieId: movie.id,
          auditoriumId: hallB.id,
          startsAt: at(addDays(day, 1), '00:30'),
        });

        const sameDay = await listDay({ date: day, movieId: movie.id });
        const nextOne = await listDay({
          date: addDays(day, 1),
          movieId: movie.id,
        });

        expect(
          (sameDay.body as GroupBody[]).flatMap((g) =>
            g.showtimes.map((s) => s.id),
          ),
        ).toEqual([late.id]);
        expect(
          (nextOne.body as GroupBody[]).flatMap((g) =>
            g.showtimes.map((s) => s.id),
          ),
        ).toEqual([early.id]);
      },
    );

    (appTimeZone() === 'UTC' ? it : it.skip)(
      'should include a showtime at exactly 00:00 in its own day and not the previous one',
      async () => {
        const day = nextDay();
        const movie = await seedMovie();
        const hall = await seedAuditorium();
        const midnight = await createOk({
          movieId: movie.id,
          auditoriumId: hall.id,
          startsAt: `${day}T00:00:00Z`,
        });

        const ownDay = await listDay({ date: day, movieId: movie.id });
        const previous = await listDay({
          date: addDays(day, -1),
          movieId: movie.id,
        });

        expect(
          (ownDay.body as GroupBody[]).flatMap((g) =>
            g.showtimes.map((s) => s.id),
          ),
        ).toEqual([midnight.id]);
        expect(previous.body).toEqual([]);
      },
    );

    // Independent of the app's APP_TIMEZONE: a second service over the same
    // repositories, configured for New York (UTC-5 or UTC-4).
    it('should count 03:00Z as the previous local day in America/New_York', async () => {
      const ny = new ShowtimeService(showtimes(), movies(), auditoriums(), {
        get: (key: string) =>
          key === 'APP_TIMEZONE' ? 'America/New_York' : undefined,
      } as unknown as ConfigService);
      const day = nextDay();
      const movie = await seedMovie();
      const hall = await seedAuditorium();
      const late = await createOk({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt: `${addDays(day, 1)}T03:00:00Z`,
      });

      const localDay = await ny.findAll({ date: day, movieId: movie.id });
      const utcDay = await ny.findAll({
        date: addDays(day, 1),
        movieId: movie.id,
      });

      expect(localDay.flatMap((g) => g.showtimes.map((s) => s.id))).toEqual([
        late.id,
      ]);
      expect(utcDay).toEqual([]);
    });

    it.each([
      ['a missing date', {}],
      ['an impossible date', { date: '2027-02-30' }],
      ['a non-numeric movieId', { date: '2027-01-10', movieId: 'abc' }],
    ])('should reject %s with 400', async (_label, query) => {
      await listDay(query).expect(400);
    });
  });

  describe('GET /showtime/:id', () => {
    it('should return the showtime with its movie and auditorium, publicly', async () => {
      const movie = await seedMovie();
      const hall = await seedAuditorium();
      const created = await createOk({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt: at(nextDay(), '12:00'),
      });

      const res = await request(server())
        .get(`/showtime/${created.id}`)
        .expect(200);

      expect(res.body).toMatchObject({
        id: created.id,
        movie: { id: movie.id },
        auditorium: { id: hall.id },
      });
    });

    it('should return 404 for an unknown id', async () => {
      const movie = await seedMovie();
      const hall = await seedAuditorium();
      const { id } = await createOk({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt: at(nextDay(), '12:00'),
      });
      await showtimes().delete({ id });

      const res = await request(server()).get(`/showtime/${id}`).expect(404);

      expect(res.body.message).toBe(`Showtime with ID ${id} not found`);
    });
  });

  describe('PATCH /showtime/:id', () => {
    const patch = (id: number, body: Record<string, unknown>, token: string) =>
      authed(request(server()).patch(`/showtime/${id}`).send(body), token);

    it('should recompute endsAt when startsAt changes', async () => {
      const movie = await seedMovie({ durationMinutes: 120 });
      const hall = await seedAuditorium();
      const day = nextDay();
      const { id } = await createOk({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt: at(day, '12:00'),
      });
      const newStart = at(day, '15:00');

      const res = await patch(id, { startsAt: newStart }, adminToken).expect(
        200,
      );

      expect(new Date(res.body.startsAt).toISOString()).toBe(newStart);
      expect(Date.parse(res.body.endsAt) - Date.parse(newStart)).toBe(
        (120 + bufferMin()) * MIN_MS,
      );
    });

    it('should reject a move into an overlapping slot with 409 and keep the row', async () => {
      const movie = await seedMovie({ durationMinutes: 120 });
      const hall = await seedAuditorium();
      const day = nextDay();
      await createOk({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt: at(day, '08:00'),
      });
      const later = await createOk({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt: at(day, '16:00'),
      });

      const res = await patch(
        later.id,
        { startsAt: at(day, '09:00') },
        adminToken,
      ).expect(409);

      expect(res.body.message).toBe(OVERLAP_MESSAGE);
      const kept = await showtimes().findOneBy({ id: later.id });
      expect(kept?.startsAt.toISOString()).toBe(at(day, '16:00'));
    });

    it('should forbid a non-admin with 403 and change nothing', async () => {
      const movie = await seedMovie();
      const hall = await seedAuditorium();
      const { id } = await createOk({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt: at(nextDay(), '12:00'),
      });

      await patch(id, { price: '1.00' }, userToken).expect(403);

      expect((await showtimes().findOneBy({ id }))?.price).toBe('12.50');
    });
  });

  describe('DELETE /showtime/:id', () => {
    it('should forbid a non-admin with 403 and keep the showtime', async () => {
      const movie = await seedMovie();
      const hall = await seedAuditorium();
      const { id } = await createOk({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt: at(nextDay(), '12:00'),
      });

      await authed(
        request(server()).delete(`/showtime/${id}`),
        userToken,
      ).expect(403);

      expect(await showtimes().findOneBy({ id })).not.toBeNull();
    });

    it('should delete a future showtime', async () => {
      const movie = await seedMovie();
      const hall = await seedAuditorium();
      const { id } = await createOk({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt: at(nextDay(), '12:00'),
      });

      await authed(
        request(server()).delete(`/showtime/${id}`),
        adminToken,
      ).expect(200);

      expect(await showtimes().findOneBy({ id })).toBeNull();
    });

    it('should keep a past showtime and return 409', async () => {
      const movie = await seedMovie();
      const hall = await seedAuditorium();
      // Inserted directly: the API never accepts a past start.
      const past = await showtimes().save(
        showtimes().create({
          movieId: movie.id,
          auditoriumId: hall.id,
          startsAt: new Date(Date.now() - 3 * 3600_000),
          endsAt: new Date(Date.now() - 3600_000),
          price: '12.50',
        }),
      );

      const res = await authed(
        request(server()).delete(`/showtime/${past.id}`),
        adminToken,
      ).expect(409);

      expect(res.body.message).toBe('Showtime has already started');
      expect(await showtimes().findOneBy({ id: past.id })).not.toBeNull();
    });
  });

  describe('delete rules for movies and auditoriums', () => {
    it('should delete a movie with only future showtimes, and its showtimes', async () => {
      const movie = await seedMovie();
      const hall = await seedAuditorium();
      await createOk({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt: at(nextDay(), '12:00'),
      });

      await authed(
        request(server()).delete(`/movie/${movie.id}`),
        adminToken,
      ).expect(200);

      expect(await movies().findOneBy({ id: movie.id })).toBeNull();
      expect(await showtimes().countBy({ movieId: movie.id })).toBe(0);
    });

    it('should refuse with 409 to delete a movie with a past showtime', async () => {
      const movie = await seedMovie();
      const hall = await seedAuditorium();
      await showtimes().save(
        showtimes().create({
          movieId: movie.id,
          auditoriumId: hall.id,
          startsAt: new Date(Date.now() - 3 * 3600_000),
          endsAt: new Date(Date.now() - 3600_000),
          price: '12.50',
        }),
      );
      const future = await createOk({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt: at(nextDay(), '12:00'),
      });

      const res = await authed(
        request(server()).delete(`/movie/${movie.id}`),
        adminToken,
      ).expect(409);

      expect(res.body.message).toBe(
        'Movie has showtimes with reservations or that have started and cannot be deleted',
      );
      expect(await movies().findOneBy({ id: movie.id })).not.toBeNull();
      // The transaction rolled back: the future showtime is still there.
      expect(await showtimes().findOneBy({ id: future.id })).not.toBeNull();
    });

    it('should refuse with 409 to delete an auditorium with a showtime', async () => {
      const movie = await seedMovie();
      const hall = await seedAuditorium();
      await createOk({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt: at(nextDay(), '12:00'),
      });

      const res = await authed(
        request(server()).delete(`/auditorium/${hall.id}`),
        adminToken,
      ).expect(409);

      expect(res.body.message).toBe(
        'Auditorium has showtimes or reservations and cannot be deleted',
      );
      expect(await auditoriums().findOneBy({ id: hall.id })).not.toBeNull();
    });
  });
});
