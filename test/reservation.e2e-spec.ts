import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { randomBytes } from 'crypto';
import { DataSource, ILike, In } from 'typeorm';
import { AppModule } from 'src/app.module';
import { User } from 'src/user/entities/user.entity';
import { Movie } from 'src/movie/entities/movie.entity';
import { Auditorium } from 'src/auditorium/entities/auditorium.entity';
import { Seat } from 'src/auditorium/entities/seat.entity';
import { Showtime } from 'src/showtime/entities/showtime.entity';
import { Reservation } from 'src/reservation/entities/reservation.entity';
import { ReservationSeat } from 'src/reservation/entities/reservation-seat.entity';
import { Genre, ReservationStatus } from 'src/types';
import { resetThrottle } from './utils/reset-throttle';

// Every user, movie and auditorium this suite creates carries this prefix,
// so afterAll removes exactly this run's rows, in FK order: reservations
// (reservation_seat cascades), showtimes, movies, auditoriums, users.
const RUN_PREFIX = `e2e-resv-${Date.now()}-`;
const PASSWORD = randomBytes(12).toString('hex');
let seq = 0;
const unique = (kind: string) => `${RUN_PREFIX}${kind}-${seq++}`;

const DAY_MS = 24 * 3600_000;
const HOUR_MS = 3600_000;
const ELEVEN_IDS = Array.from({ length: 11 }, (_, i) => i + 1);

// A start about a year ahead, one day further per call.
let dayOffset = 0;
const futureStart = () =>
  new Date(Date.now() + (365 + dayOffset++) * DAY_MS).toISOString();
const daysAhead = (days: number) =>
  new Date(Date.now() + days * DAY_MS).toISOString();

type Account = { id: number; token: string };
type SeatRef = { id: number; row: number; number: number };
type Fixture = {
  movie: Movie;
  hall: { id: number; name: string };
  showtimeId: number;
  seats: SeatRef[];
};
type ReservationBody = {
  id: number;
  status: string;
  totalPrice: string;
  cancelledAt: string | null;
  seats: { id: number; row: number; number: number; price: string }[];
};

describe('Reservation (e2e)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let adminToken: string;
  let user: Account;
  let other: Account;

  const server = () => app.getHttpServer();
  const users = () => dataSource.getRepository(User);
  const movies = () => dataSource.getRepository(Movie);
  const auditoriums = () => dataSource.getRepository(Auditorium);
  const seatRepo = () => dataSource.getRepository(Seat);
  const showtimes = () => dataSource.getRepository(Showtime);
  const reservations = () => dataSource.getRepository(Reservation);
  const reservationSeats = () => dataSource.getRepository(ReservationSeat);

  const authed = (req: request.Test, token: string) =>
    req.set('Authorization', `Bearer ${token}`);

  const countReservations = (showtimeId: number) =>
    reservations().countBy({ showtimeId });
  const statusOf = async (id: number) =>
    (await reservations().findOneByOrFail({ id })).status;

  const seedUser = async (isAdmin = false): Promise<Account> => {
    const email = `${unique('user')}@test.dev`;
    await request(server())
      .post('/auth/register')
      .send({ firstname: 'Res', lastname: 'Vee', email, password: PASSWORD })
      .expect(201);
    if (isAdmin) {
      await users().update({ email }, { isAdmin: true });
    }
    const { id } = await users().findOneByOrFail({ email });
    const res = await request(server())
      .post('/auth/login')
      .send({ username: email, password: PASSWORD })
      .expect(201);
    return { id, token: res.body.access_token };
  };

  const seedMovie = async (): Promise<Movie> =>
    movies().save(
      movies().create({
        title: unique('movie'),
        description: 'A seeded movie.',
        durationMinutes: 120,
        genre: 'drama' as Genre,
        releaseDate: '2010-07-16',
        posterUrl: null,
      }),
    );

  // A 2 x 2 auditorium: four seats.
  const seedAuditorium = async (): Promise<{ id: number; name: string }> => {
    const res = await authed(
      request(server())
        .post('/auditorium')
        .send({ name: unique('hall'), rows: 2, seatsPerRow: 2 }),
      adminToken,
    ).expect(201);
    return res.body;
  };

  const seatsOf = async (auditoriumId: number): Promise<SeatRef[]> =>
    (
      await seatRepo().find({
        where: { auditoriumId },
        order: { row: 'ASC', number: 'ASC' },
      })
    ).map(({ id, row, number }) => ({ id, row, number }));

  // A future showtime in its own new auditorium, created through the API.
  const seedShowtime = async (
    opts: { price?: string; startsAt?: string } = {},
  ): Promise<Fixture> => {
    const movie = await seedMovie();
    const hall = await seedAuditorium();
    const body = {
      movieId: movie.id,
      auditoriumId: hall.id,
      startsAt: opts.startsAt ?? futureStart(),
      price: opts.price ?? '12.50',
    };
    const res = await authed(
      request(server()).post('/showtime').send(body),
      adminToken,
    ).expect(201);
    return {
      movie,
      hall,
      showtimeId: res.body.id,
      seats: await seatsOf(hall.id),
    };
  };

  // Inserted directly: the API never accepts a past start.
  const seedPastShowtime = async (): Promise<Fixture> => {
    const movie = await seedMovie();
    const hall = await seedAuditorium();
    const showtime = await showtimes().save(
      showtimes().create({
        movieId: movie.id,
        auditoriumId: hall.id,
        startsAt: new Date(Date.now() - 3 * HOUR_MS),
        endsAt: new Date(Date.now() - HOUR_MS),
        price: '12.50',
      }),
    );
    return {
      movie,
      hall,
      showtimeId: showtime.id,
      seats: await seatsOf(hall.id),
    };
  };

  // A confirmed one-seat reservation written directly (for past showtimes).
  const insertReservation = async (
    userId: number,
    fx: Fixture,
    seat: SeatRef,
  ): Promise<number> => {
    const reservation = await reservations().save(
      reservations().create({
        userId,
        showtimeId: fx.showtimeId,
        status: ReservationStatus.CONFIRMED,
        totalPrice: '12.50',
      }),
    );
    await reservationSeats().insert({
      reservationId: reservation.id,
      showtimeId: fx.showtimeId,
      seatId: seat.id,
      price: '12.50',
      active: true,
    });
    return reservation.id;
  };

  const reserve = (body: Record<string, unknown>, token = user.token) =>
    authed(request(server()).post('/reservation').send(body), token);

  const reserveOk = async (
    fx: Fixture,
    seatIds: number[],
    token = user.token,
  ): Promise<ReservationBody> => {
    const res = await reserve({ showtimeId: fx.showtimeId, seatIds }, token);
    expect(res.status).toBe(201);
    return res.body;
  };

  const cancel = (id: number, token = user.token) =>
    authed(request(server()).patch(`/reservation/${id}/cancel`), token);

  const getOne = (id: number, token = user.token) =>
    authed(request(server()).get(`/reservation/${id}`), token);

  const seatMap = (showtimeId: number) =>
    request(server()).get(`/showtime/${showtimeId}/seats`).expect(200);

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    await app.init();
    dataSource = app.get(DataSource);

    adminToken = (await seedUser(true)).token;
    user = await seedUser();
    other = await seedUser();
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
      const runUserIds = (
        await users().findBy({ email: ILike(`${RUN_PREFIX}%`) })
      ).map((u) => u.id);
      const runShowtimeIds = (
        await showtimes().find({
          where: [
            { movieId: In(runMovieIds) },
            { auditoriumId: In(runAuditoriumIds) },
          ],
        })
      ).map((s) => s.id);

      if (runShowtimeIds.length > 0) {
        await reservations().delete({ showtimeId: In(runShowtimeIds) });
      }
      if (runUserIds.length > 0) {
        await reservations().delete({ userId: In(runUserIds) });
      }
      if (runShowtimeIds.length > 0) {
        await showtimes().delete({ id: In(runShowtimeIds) });
      }
      await movies().delete({ title: ILike(`${RUN_PREFIX}%`) });
      await auditoriums().delete({ name: ILike(`${RUN_PREFIX}%`) });
      await users().delete({ email: ILike(`${RUN_PREFIX}%`) });
    }
    await app?.close();
  });

  describe('POST /reservation', () => {
    it('should create a confirmed reservation with its seats and a trimmed auditorium', async () => {
      const fx = await seedShowtime();
      const [first, second] = fx.seats;

      const res = await reserve({
        showtimeId: fx.showtimeId,
        seatIds: [second.id, first.id],
      }).expect(201);

      expect(res.body).toMatchObject({
        status: 'confirmed',
        totalPrice: '25.00',
        cancelledAt: null,
        showtime: {
          id: fx.showtimeId,
          price: '12.50',
          movie: { id: fx.movie.id },
          auditorium: { id: fx.hall.id, name: fx.hall.name },
        },
        seats: [
          { id: first.id, row: 1, number: 1, price: '12.50' },
          { id: second.id, row: 1, number: 2, price: '12.50' },
        ],
      });
      expect(res.body).not.toHaveProperty('user');
      expect(res.body.showtime.auditorium).not.toHaveProperty('seats');
      expect(res.body.showtime.auditorium).not.toHaveProperty('rows');
    });

    it.each([
      ['12.50', 3, '37.50'],
      ['0.10', 3, '0.30'],
    ])('should total %s x %i seats as %s', async (price, count, total) => {
      const fx = await seedShowtime({ price });
      const seatIds = fx.seats.slice(0, count).map((s) => s.id);

      const body = await reserveOk(fx, seatIds);

      expect(body.totalPrice).toBe(total);
      const stored = await reservations().findOneByOrFail({ id: body.id });
      expect(stored.totalPrice).toBe(total);
    });

    it("should reject an already booked seat with 409 'Seat(s) already taken'", async () => {
      const fx = await seedShowtime();
      const [seat, free] = fx.seats;
      await reserveOk(fx, [seat.id]);

      const res = await reserve(
        { showtimeId: fx.showtimeId, seatIds: [free.id, seat.id] },
        other.token,
      ).expect(409);

      expect(res.body.message).toBe('Seat(s) already taken');
      // Rolled back: only the first reservation exists.
      expect(await countReservations(fx.showtimeId)).toBe(1);
    });

    it('should let exactly one of 10 parallel bookings of one seat succeed', async () => {
      const fx = await seedShowtime();
      const seat = fx.seats[0];
      // All 10 come from one IP: exactly the POST throttle limit.
      resetThrottle(app);

      const results = await Promise.all(
        Array.from({ length: 10 }, () =>
          reserve({ showtimeId: fx.showtimeId, seatIds: [seat.id] }),
        ),
      );

      const statuses = results.map((r) => r.status).sort((a, b) => a - b);
      expect(statuses).toEqual([201, ...Array<number>(9).fill(409)]);
      const activeRows = await reservationSeats().countBy({
        showtimeId: fx.showtimeId,
        seatId: seat.id,
        active: true,
      });
      expect(activeRows).toBe(1);
      expect(await countReservations(fx.showtimeId)).toBe(1);
    });

    // Overlapping seat sets in opposite orders: exactly one booking wins and
    // nothing is half-booked. The ascending insert order itself is pinned by
    // the unit test in reservation.service.spec.ts.
    it('should let exactly one of two bookings with overlapping seats in opposite order succeed', async () => {
      const fx = await seedShowtime();
      const [a, b] = fx.seats;

      const results = await Promise.all([
        reserve({ showtimeId: fx.showtimeId, seatIds: [a.id, b.id] }),
        reserve(
          { showtimeId: fx.showtimeId, seatIds: [b.id, a.id] },
          other.token,
        ),
      ]);

      const statuses = results.map((r) => r.status).sort((x, y) => x - y);
      expect(statuses).toEqual([201, 409]);
      const winner = results.find((r) => r.status === 201)?.body.id;
      const activeRows = await reservationSeats().findBy({
        showtimeId: fx.showtimeId,
        active: true,
      });
      expect(activeRows.map((r) => r.seatId).sort((x, y) => x - y)).toEqual(
        [a.id, b.id].sort((x, y) => x - y),
      );
      expect(new Set(activeRows.map((r) => r.reservationId))).toEqual(
        new Set([winner]),
      );
      expect(await countReservations(fx.showtimeId)).toBe(1);
    });

    it('should reject a seat from another auditorium with 400 and book nothing', async () => {
      const fx = await seedShowtime();
      const elsewhere = await seedAuditorium();
      const [foreign] = await seatsOf(elsewhere.id);

      const res = await reserve({
        showtimeId: fx.showtimeId,
        seatIds: [fx.seats[0].id, foreign.id],
      }).expect(400);

      expect(res.body.message).toBe(
        `Seat(s) not in this auditorium: ${foreign.id}`,
      );
      expect(await countReservations(fx.showtimeId)).toBe(0);
    });

    it("should reject a started showtime with 400 'Showtime has already started'", async () => {
      const fx = await seedPastShowtime();

      const res = await reserve({
        showtimeId: fx.showtimeId,
        seatIds: [fx.seats[0].id],
      }).expect(400);

      expect(res.body.message).toBe('Showtime has already started');
      expect(await countReservations(fx.showtimeId)).toBe(0);
    });

    it('should return 404 for an unknown showtime', async () => {
      const fx = await seedShowtime();
      await showtimes().delete({ id: fx.showtimeId });

      const res = await reserve({
        showtimeId: fx.showtimeId,
        seatIds: [fx.seats[0].id],
      }).expect(404);

      expect(res.body.message).toBe(
        `Showtime with ID ${fx.showtimeId} not found`,
      );
    });

    it.each([
      ['an empty seatIds', { seatIds: [] }],
      ['a missing seatIds', { seatIds: undefined }],
      ['duplicate seatIds', { seatIds: [1, 1] }],
      ['11 seatIds', { seatIds: ELEVEN_IDS }],
      ['a seat id of 0', { seatIds: [0] }],
      ['a non-integer showtimeId', { showtimeId: 1.5 }],
      ['an unknown field', { userId: 1 }],
    ])('should reject %s with 400', async (_label, override) => {
      const fx = await seedShowtime();

      await reserve({
        showtimeId: fx.showtimeId,
        seatIds: [fx.seats[0].id],
        ...override,
      }).expect(400);

      expect(await countReservations(fx.showtimeId)).toBe(0);
    });
  });

  describe('GET /reservation/:id', () => {
    it('should return the reservation to its owner', async () => {
      const fx = await seedShowtime();
      const { id } = await reserveOk(fx, [fx.seats[0].id]);

      const res = await getOne(id).expect(200);

      expect(res.body).toMatchObject({ id, status: 'confirmed' });
      expect(res.body).not.toHaveProperty('user');
    });

    it("should return 404 for another user's reservation", async () => {
      const fx = await seedShowtime();
      const { id } = await reserveOk(fx, [fx.seats[0].id]);

      const res = await getOne(id, other.token).expect(404);

      expect(res.body.message).toBe(`Reservation with ID ${id} not found`);
    });

    it('should let an admin read any reservation', async () => {
      const fx = await seedShowtime();
      const { id } = await reserveOk(fx, [fx.seats[0].id]);

      const res = await getOne(id, adminToken).expect(200);

      expect(res.body.id).toBe(id);
    });
  });

  describe('PATCH /reservation/:id/cancel', () => {
    it('should cancel the reservation and free its seat for a re-booking', async () => {
      const fx = await seedShowtime();
      const seat = fx.seats[0];
      const { id } = await reserveOk(fx, [seat.id]);

      const res = await cancel(id).expect(200);

      expect(res.body).toMatchObject({ id, status: 'cancelled' });
      expect(res.body.cancelledAt).not.toBeNull();
      await reserve(
        { showtimeId: fx.showtimeId, seatIds: [seat.id] },
        other.token,
      ).expect(201);
    });

    it("should return 404 for another user's reservation and keep it", async () => {
      const fx = await seedShowtime();
      const { id } = await reserveOk(fx, [fx.seats[0].id]);

      const res = await cancel(id, other.token).expect(404);

      expect(res.body.message).toBe(`Reservation with ID ${id} not found`);
      expect(await statusOf(id)).toBe(ReservationStatus.CONFIRMED);
    });

    it("should let an admin cancel another user's reservation", async () => {
      const fx = await seedShowtime();
      const { id } = await reserveOk(fx, [fx.seats[0].id]);

      const res = await cancel(id, adminToken).expect(200);

      expect(res.body.status).toBe('cancelled');
      expect(await statusOf(id)).toBe(ReservationStatus.CANCELLED);
    });

    it("should reject a second cancel with 409 'Reservation is already cancelled'", async () => {
      const fx = await seedShowtime();
      const { id } = await reserveOk(fx, [fx.seats[0].id]);
      await cancel(id).expect(200);

      const res = await cancel(id).expect(409);

      expect(res.body.message).toBe('Reservation is already cancelled');
    });

    it('should refuse with 400 to cancel a reservation for a started showtime', async () => {
      const fx = await seedPastShowtime();
      const id = await insertReservation(user.id, fx, fx.seats[0]);

      const res = await cancel(id).expect(400);

      expect(res.body.message).toBe('Showtime has already started');
      expect(await statusOf(id)).toBe(ReservationStatus.CONFIRMED);
      const activeRows = await reservationSeats().countBy({
        reservationId: id,
        active: true,
      });
      expect(activeRows).toBe(1);
    });
  });

  describe('GET /reservation/me', () => {
    it("should split the caller's reservations into upcoming and past, cancelled included", async () => {
      const me = await seedUser();
      const later = await seedShowtime({ startsAt: daysAhead(30) });
      const sooner = await seedShowtime({ startsAt: daysAhead(20) });
      const past = await seedPastShowtime();
      const laterRes = await reserveOk(later, [later.seats[0].id], me.token);
      const soonerRes = await reserveOk(sooner, [sooner.seats[0].id], me.token);
      await cancel(laterRes.id, me.token).expect(200);
      const pastId = await insertReservation(me.id, past, past.seats[0]);
      // Someone else's booking must not show up.
      await reserveOk(sooner, [sooner.seats[1].id], other.token);

      const res = await authed(
        request(server()).get('/reservation/me'),
        me.token,
      ).expect(200);

      const upcoming: ReservationBody[] = res.body.upcoming;
      const history: ReservationBody[] = res.body.past;
      expect(upcoming.map((r) => [r.id, r.status])).toEqual([
        [soonerRes.id, 'confirmed'],
        [laterRes.id, 'cancelled'],
      ]);
      expect(history.map((r) => [r.id, r.status])).toEqual([
        [pastId, 'confirmed'],
      ]);
    });
  });

  describe('GET /showtime/:id/seats', () => {
    it('should show booked seats as unavailable until the reservation is cancelled', async () => {
      const fx = await seedShowtime();
      const [a, b, c, d] = fx.seats;
      const { id } = await reserveOk(fx, [b.id, c.id]);

      const booked = await seatMap(fx.showtimeId);

      expect(booked.body).toEqual([
        { id: a.id, row: 1, number: 1, available: true },
        { id: b.id, row: 1, number: 2, available: false },
        { id: c.id, row: 2, number: 1, available: false },
        { id: d.id, row: 2, number: 2, available: true },
      ]);

      await cancel(id).expect(200);
      const freed = await seatMap(fx.showtimeId);

      expect(freed.body).toEqual([
        { id: a.id, row: 1, number: 1, available: true },
        { id: b.id, row: 1, number: 2, available: true },
        { id: c.id, row: 2, number: 1, available: true },
        { id: d.id, row: 2, number: 2, available: true },
      ]);
    });
  });

  describe('showtime, movie and user changes with reservations', () => {
    const patchShowtime = (id: number, body: Record<string, unknown>) =>
      authed(request(server()).patch(`/showtime/${id}`).send(body), adminToken);

    const deleteShowtime = (id: number) =>
      authed(request(server()).delete(`/showtime/${id}`), adminToken);

    it('should refuse with 409 to move a showtime with an active reservation', async () => {
      const fx = await seedShowtime();
      await reserveOk(fx, [fx.seats[0].id]);
      const before = await showtimes().findOneByOrFail({ id: fx.showtimeId });

      const res = await patchShowtime(fx.showtimeId, {
        startsAt: futureStart(),
      }).expect(409);

      expect(res.body.message).toBe('Showtime has reservations');
      const after = await showtimes().findOneByOrFail({ id: fx.showtimeId });
      expect(after.startsAt.toISOString()).toBe(before.startsAt.toISOString());
    });

    it('should refuse with 409 to move a showtime that has only a cancelled reservation', async () => {
      const fx = await seedShowtime();
      const { id } = await reserveOk(fx, [fx.seats[0].id]);
      await cancel(id).expect(200);
      const before = await showtimes().findOneByOrFail({ id: fx.showtimeId });

      const res = await patchShowtime(fx.showtimeId, {
        startsAt: futureStart(),
      }).expect(409);

      expect(res.body.message).toBe('Showtime has reservations');
      const after = await showtimes().findOneByOrFail({ id: fx.showtimeId });
      expect(after.startsAt.toISOString()).toBe(before.startsAt.toISOString());
    });

    it('should allow a price-only change and keep the booked seat price', async () => {
      const fx = await seedShowtime();
      const { id } = await reserveOk(fx, [fx.seats[0].id]);

      const res = await patchShowtime(fx.showtimeId, {
        price: '15.00',
      }).expect(200);

      expect(res.body.price).toBe('15.00');
      const reservation = await getOne(id).expect(200);
      expect(reservation.body.totalPrice).toBe('12.50');
      expect(reservation.body.seats[0].price).toBe('12.50');
    });

    it('should refuse with 409 to delete a showtime with an active reservation', async () => {
      const fx = await seedShowtime();
      await reserveOk(fx, [fx.seats[0].id]);

      const res = await deleteShowtime(fx.showtimeId).expect(409);

      expect(res.body.message).toBe(
        'Showtime has reservations and cannot be deleted',
      );
      expect(await showtimes().findOneBy({ id: fx.showtimeId })).not.toBeNull();
    });

    it('should refuse with 409 to delete a showtime with only a cancelled reservation', async () => {
      const fx = await seedShowtime();
      const { id } = await reserveOk(fx, [fx.seats[0].id]);
      await cancel(id).expect(200);

      const res = await deleteShowtime(fx.showtimeId).expect(409);

      expect(res.body.message).toBe(
        'Showtime has reservations and cannot be deleted',
      );
      expect(await showtimes().findOneBy({ id: fx.showtimeId })).not.toBeNull();
    });

    it('should refuse with 409 to delete a movie with reservations on its future showtime', async () => {
      const fx = await seedShowtime();
      await reserveOk(fx, [fx.seats[0].id]);

      const res = await authed(
        request(server()).delete(`/movie/${fx.movie.id}`),
        adminToken,
      ).expect(409);

      expect(res.body.message).toBe(
        'Movie has showtimes with reservations or that have started and cannot be deleted',
      );
      expect(await movies().findOneBy({ id: fx.movie.id })).not.toBeNull();
      expect(await showtimes().findOneBy({ id: fx.showtimeId })).not.toBeNull();
    });

    it('should refuse with 409 to delete a user with reservations', async () => {
      const booker = await seedUser();
      const fx = await seedShowtime();
      await reserveOk(fx, [fx.seats[0].id], booker.token);

      const res = await authed(
        request(server()).delete(`/user/${booker.id}`),
        adminToken,
      ).expect(409);

      expect(res.body.message).toBe(
        'User has reservations and cannot be deleted',
      );
      expect(await users().findOneBy({ id: booker.id })).not.toBeNull();
    });
  });

  describe('authentication', () => {
    const routes = [
      ['post', '/reservation'],
      ['get', '/reservation/me'],
      ['get', '/reservation/1'],
      ['patch', '/reservation/1/cancel'],
    ] as const;

    it.each(routes)('should require a token for %s %s (401)', async (m, p) => {
      await request(server())[m](p).expect(401);
    });
  });
});
