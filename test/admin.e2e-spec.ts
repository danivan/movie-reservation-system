import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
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
import { Genre } from 'src/types';
import { resetThrottle } from './utils/reset-throttle';

// Every user, movie and auditorium this suite creates carries this prefix,
// so afterAll removes exactly this run's rows, in FK order: reservations
// (reservation_seat cascades), showtimes, movies, auditoriums, users.
const RUN_PREFIX = `e2e-admin-${Date.now()}-`;
const PASSWORD = randomBytes(12).toString('hex');
let seq = 0;
const unique = (kind: string) => `${RUN_PREFIX}${kind}-${seq++}`;

const DAY_MS = 24 * 3600_000;

// The reports filter on every showtime in the database, not just this
// suite's, so the scenario lives about eight years ahead: far past the
// ~1-year window the showtime and reservation suites use. beforeAll still
// checks that the chosen days are empty and moves on if they aren't.
const BASE_DAYS_AHEAD = 3000;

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

// APP_TIMEZONE as the app's ConfigService sees it, set in beforeAll after
// app.init(), so day bounds match the service's even when .env isn't
// copied into process.env.
let appTimeZone = 'UTC';

// The instant of wall-clock `time` on `day` in APP_TIMEZONE, so a showtime
// lands on that calendar day whatever the zone. Two passes settle the offset
// across a DST change.
const at = (day: string, time: string) => {
  const zone = appTimeZone;
  const wall = Date.parse(`${day}T${time}:00Z`);
  let instant = wall - offsetMs(wall, zone);
  instant = wall - offsetMs(instant, zone);
  return new Date(instant).toISOString();
};
const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);

type Account = { id: number; token: string };
type SeatRef = { id: number; row: number; number: number };
type SeededShowtime = {
  id: number;
  startsAt: string;
  endsAt: string;
  price: string;
  movie: Movie;
};
type ReservationItem = {
  id: number;
  userId: number;
  status: string;
  totalPrice: string;
  cancelledAt: string | null;
  showtime: {
    id: number;
    price: string;
    movie: { id: number };
    auditorium: Record<string, unknown>;
  };
  seats: { id: number; row: number; number: number; price: string }[];
};

describe('Admin reports (e2e)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let admin: Account;
  let user: Account;
  let movie1: Movie;
  let movie2: Movie;
  let hall: { id: number; name: string };
  let seats: SeatRef[];
  let d1: string;
  let d2: string;
  let s1: SeededShowtime;
  let s2: SeededShowtime;
  let s3: SeededShowtime;
  let s4: SeededShowtime;
  let r1: number;
  let r2: number;
  let r3: number;
  let r4: number;

  const server = () => app.getHttpServer();
  const users = () => dataSource.getRepository(User);
  const movies = () => dataSource.getRepository(Movie);
  const auditoriums = () => dataSource.getRepository(Auditorium);
  const seatRepo = () => dataSource.getRepository(Seat);
  const showtimes = () => dataSource.getRepository(Showtime);
  const reservations = () => dataSource.getRepository(Reservation);

  const authed = (req: request.Test, token: string) =>
    req.set('Authorization', `Bearer ${token}`);

  const getAs = (
    path: string,
    query: Record<string, unknown>,
    token = admin.token,
  ) => authed(request(server()).get(path).query(query), token);

  const listReservations = (query: Record<string, unknown>) =>
    getAs('/admin/reservations', query);
  const showtimeReport = (query: Record<string, unknown>) =>
    getAs('/admin/reports/showtimes', query);
  const revenueReport = (query: Record<string, unknown>) =>
    getAs('/admin/reports/revenue', query);

  const seedUser = async (isAdmin = false): Promise<Account> => {
    const email = `${unique('user')}@test.dev`;
    await request(server())
      .post('/auth/register')
      .send({ firstname: 'Ad', lastname: 'Min', email, password: PASSWORD })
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

  // A 2 x 5 auditorium: capacity 10.
  const seedAuditorium = async (): Promise<{ id: number; name: string }> => {
    const res = await authed(
      request(server())
        .post('/auditorium')
        .send({ name: unique('hall'), rows: 2, seatsPerRow: 5 }),
      admin.token,
    ).expect(201);
    return { id: res.body.id, name: res.body.name };
  };

  const seatsOf = async (auditoriumId: number): Promise<SeatRef[]> =>
    (
      await seatRepo().find({
        where: { auditoriumId },
        order: { row: 'ASC', number: 'ASC' },
      })
    ).map(({ id, row, number }) => ({ id, row, number }));

  const seedShowtime = async (
    movie: Movie,
    startsAt: string,
    price: string,
  ): Promise<SeededShowtime> => {
    const res = await authed(
      request(server())
        .post('/showtime')
        .send({ movieId: movie.id, auditoriumId: hall.id, startsAt, price }),
      admin.token,
    ).expect(201);
    return {
      id: res.body.id,
      startsAt: res.body.startsAt,
      endsAt: res.body.endsAt,
      price,
      movie,
    };
  };

  const reserveOk = async (
    showtime: SeededShowtime,
    seatIds: number[],
    token: string,
  ): Promise<number> => {
    const res = await authed(
      request(server())
        .post('/reservation')
        .send({ showtimeId: showtime.id, seatIds }),
      token,
    ).expect(201);
    return res.body.id;
  };

  // The first pair of consecutive days (with a day of margin each side) on
  // which no showtime exists yet, so the reports see only this scenario.
  const findFreeDays = async (): Promise<[string, string]> => {
    const today = new Date().toISOString().slice(0, 10);
    for (let shift = 0; shift < 200; shift += 4) {
      const first = addDays(today, BASE_DAYS_AHEAD + shift);
      const busy = await showtimes()
        .createQueryBuilder('s')
        .where('s.startsAt >= :lo AND s.startsAt < :hi', {
          lo: at(addDays(first, -1), '00:00'),
          hi: at(addDays(first, 3), '00:00'),
        })
        .getCount();
      if (busy === 0) {
        return [first, addDays(first, 1)];
      }
    }
    throw new Error('No free pair of days for the admin report scenario');
  };

  const idsOf = (items: { id: number }[]) => items.map((item) => item.id);

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    await app.init();
    dataSource = app.get(DataSource);
    appTimeZone = app.get(ConfigService).get<string>('APP_TIMEZONE') || 'UTC';

    admin = await seedUser(true);
    user = await seedUser();
    // Movie 2 is created first, so it has the LOWER id but the lower
    // revenue: "revenue DESC, then id ASC" differs from "id ASC".
    movie2 = await seedMovie();
    movie1 = await seedMovie();
    hall = await seedAuditorium();
    seats = await seatsOf(hall.id);
    [d1, d2] = await findFreeDays();

    // 120 min + a buffer of at most 120 min: 10:00 and 16:00 never overlap.
    // Each day's 16:00 showtime is created before its 10:00 one, so ids run
    // S2 < S1 < S4 < S3 and only a startsAt sort gives S1, S2, S3, S4.
    s2 = await seedShowtime(movie2, at(d1, '16:00'), '8.00');
    s1 = await seedShowtime(movie1, at(d1, '10:00'), '12.50');
    s4 = await seedShowtime(movie2, at(d2, '16:00'), '9.00');
    s3 = await seedShowtime(movie1, at(d2, '10:00'), '10.00');

    // Sequential, so createdAt (and id) order is R1 < R2 < R3 < R4.
    r1 = await reserveOk(
      s1,
      [seats[0].id, seats[1].id, seats[2].id],
      user.token,
    );
    r2 = await reserveOk(s2, [seats[0].id, seats[1].id], user.token);
    r3 = await reserveOk(s3, [seats[0].id], admin.token);
    r4 = await reserveOk(s1, [seats[3].id, seats[4].id], user.token);
    await authed(
      request(server()).patch(`/reservation/${r4}/cancel`),
      user.token,
    ).expect(200);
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

  describe('GET /admin/reports/showtimes', () => {
    const reportRow = (
      showtime: SeededShowtime,
      seatsSold: number,
      occupancyPercent: string,
      revenue: string,
    ) => ({
      showtimeId: showtime.id,
      startsAt: showtime.startsAt,
      endsAt: showtime.endsAt,
      price: showtime.price,
      movie: { id: showtime.movie.id, title: showtime.movie.title },
      auditorium: { id: hall.id, name: hall.name },
      capacity: 10,
      seatsSold,
      occupancyPercent,
      revenue,
    });

    it('should report capacity, active seats sold, occupancy and confirmed revenue per showtime, ordered by startsAt', async () => {
      const res = await showtimeReport({ from: d1, to: d2 }).expect(200);

      expect(res.body).toEqual({
        items: [
          reportRow(s1, 3, '30.00', '37.50'),
          reportRow(s2, 2, '20.00', '16.00'),
          reportRow(s3, 1, '10.00', '10.00'),
          reportRow(s4, 0, '0.00', '0.00'),
        ],
        total: 4,
        page: 1,
        limit: 20,
      });
    });

    it('should return the second page with page=2&limit=3 and the full total', async () => {
      const res = await showtimeReport({
        from: d1,
        to: d2,
        page: 2,
        limit: 3,
      }).expect(200);

      expect(res.body).toEqual({
        items: [reportRow(s4, 0, '0.00', '0.00')],
        total: 4,
        page: 2,
        limit: 3,
      });
    });

    it('should include only the showtimes of a one-day range', async () => {
      const res = await showtimeReport({ from: d2, to: d2 }).expect(200);

      const ids = res.body.items.map(
        (r: { showtimeId: number }) => r.showtimeId,
      );
      expect(ids).toEqual([s3.id, s4.id]);
      expect(res.body.total).toBe(2);
    });

    it('should accept a range of exactly 366 days', async () => {
      await showtimeReport({ from: d1, to: addDays(d1, 365) }).expect(200);
    });

    it.each([
      ['a missing from', { from: undefined }],
      ['a missing to', { to: undefined }],
      ['limit=101', { limit: 101 }],
      ['limit=0', { limit: 0 }],
      ['page=0', { page: 0 }],
      ['an unknown query param', { foo: '1' }],
    ])('should reject %s with 400', async (_label, override) => {
      await showtimeReport({ from: d1, to: d2, ...override }).expect(400);
    });
  });

  describe('GET /admin/reports/revenue', () => {
    it('should total confirmed revenue by day, excluding the cancelled reservation', async () => {
      const res = await revenueReport({
        from: d1,
        to: d2,
        groupBy: 'day',
      }).expect(200);

      expect(res.body).toEqual({
        from: d1,
        to: d2,
        groupBy: 'day',
        totalRevenue: '63.50',
        reservations: 3,
        seatsSold: 6,
        rows: [
          { date: d1, revenue: '53.50', reservations: 2, seatsSold: 5 },
          { date: d2, revenue: '10.00', reservations: 1, seatsSold: 1 },
        ],
      });
    });

    it('should group by movie, highest revenue first', async () => {
      const res = await revenueReport({
        from: d1,
        to: d2,
        groupBy: 'movie',
      }).expect(200);

      expect(res.body).toEqual({
        from: d1,
        to: d2,
        groupBy: 'movie',
        totalRevenue: '63.50',
        reservations: 3,
        seatsSold: 6,
        rows: [
          {
            movie: { id: movie1.id, title: movie1.title },
            revenue: '47.50',
            reservations: 2,
            seatsSold: 4,
          },
          {
            movie: { id: movie2.id, title: movie2.title },
            revenue: '16.00',
            reservations: 1,
            seatsSold: 2,
          },
        ],
      });
    });

    it('should total only the first day for a range covering D1 alone', async () => {
      const res = await revenueReport({
        from: d1,
        to: d1,
        groupBy: 'day',
      }).expect(200);

      expect(res.body).toEqual({
        from: d1,
        to: d1,
        groupBy: 'day',
        totalRevenue: '53.50',
        reservations: 2,
        seatsSold: 5,
        rows: [{ date: d1, revenue: '53.50', reservations: 2, seatsSold: 5 }],
      });
    });

    it.each([
      ['groupBy=week', { groupBy: 'week' }],
      ['a missing groupBy', { groupBy: undefined }],
      ['a missing from', { from: undefined }],
      ['a missing to', { to: undefined }],
      ['page (not paginated)', { page: 1 }],
      ['an unknown query param', { foo: '1' }],
    ])('should reject %s with 400', async (_label, override) => {
      await revenueReport({
        from: d1,
        to: d2,
        groupBy: 'day',
        ...override,
      }).expect(400);
    });
  });

  describe('GET /admin/reservations', () => {
    it('should list every reservation in the range, cancelled included, newest first', async () => {
      const res = await listReservations({ from: d1, to: d2 }).expect(200);

      expect(idsOf(res.body.items)).toEqual([r4, r3, r2, r1]);
      expect(res.body).toMatchObject({ total: 4, page: 1, limit: 20 });
    });

    it('should return items in the reservation view shape without user data', async () => {
      const res = await listReservations({ from: d1, to: d2 }).expect(200);

      const items: ReservationItem[] = res.body.items;
      const first = items.find((item) => item.id === r1);
      expect(first).toMatchObject({
        id: r1,
        userId: user.id,
        status: 'confirmed',
        totalPrice: '37.50',
        cancelledAt: null,
        showtime: {
          id: s1.id,
          price: '12.50',
          movie: { id: movie1.id },
        },
        seats: [
          { id: seats[0].id, row: 1, number: 1, price: '12.50' },
          { id: seats[1].id, row: 1, number: 2, price: '12.50' },
          { id: seats[2].id, row: 1, number: 3, price: '12.50' },
        ],
      });
      for (const item of items) {
        expect(item.showtime.auditorium).toEqual({
          id: hall.id,
          name: hall.name,
        });
        expect(item).not.toHaveProperty('user');
      }
      expect(JSON.stringify(res.body)).not.toMatch(/"(password|email)"/);
    });

    it('should show the cancelled reservation as cancelled', async () => {
      const res = await listReservations({ from: d1, to: d2 }).expect(200);

      const cancelled = (res.body.items as ReservationItem[]).find(
        (item) => item.id === r4,
      );
      expect(cancelled?.status).toBe('cancelled');
      expect(cancelled?.cancelledAt).not.toBeNull();
    });

    it('should filter by status=cancelled', async () => {
      const res = await listReservations({
        from: d1,
        to: d2,
        status: 'cancelled',
      }).expect(200);

      expect(idsOf(res.body.items)).toEqual([r4]);
      expect(res.body.total).toBe(1);
    });

    it('should filter by status=confirmed', async () => {
      const res = await listReservations({
        from: d1,
        to: d2,
        status: 'confirmed',
      }).expect(200);

      expect(idsOf(res.body.items)).toEqual([r3, r2, r1]);
      expect(res.body.total).toBe(3);
    });

    it('should filter by userId', async () => {
      const res = await listReservations({ userId: user.id }).expect(200);

      expect(idsOf(res.body.items)).toEqual([r4, r2, r1]);
      expect(res.body.total).toBe(3);
    });

    it('should filter by showtimeId', async () => {
      const res = await listReservations({ showtimeId: s1.id }).expect(200);

      expect(idsOf(res.body.items)).toEqual([r4, r1]);
      expect(res.body.total).toBe(2);
    });

    it('should filter by the showtime day with from=D2&to=D2', async () => {
      const res = await listReservations({ from: d2, to: d2 }).expect(200);

      expect(idsOf(res.body.items)).toEqual([r3]);
      expect(res.body.total).toBe(1);
    });

    it('should return an empty page for a showtime with no bookings', async () => {
      const res = await listReservations({ showtimeId: s4.id }).expect(200);

      expect(res.body).toMatchObject({ items: [], total: 0 });
    });

    it('should cap the page with limit=2 and still report the full total', async () => {
      const res = await listReservations({
        from: d1,
        to: d2,
        limit: 2,
      }).expect(200);

      expect(idsOf(res.body.items)).toEqual([r4, r3]);
      expect(res.body).toMatchObject({ total: 4, page: 1, limit: 2 });
    });

    it.each([
      ['limit=101', { limit: 101 }],
      ['status=pending', { status: 'pending' }],
      ['userId=0', { userId: 0 }],
      ['a non-numeric showtimeId', { showtimeId: 'abc' }],
      ['an invalid calendar date', { from: '2027-02-30' }],
      ['an unknown query param', { foo: '1' }],
    ])('should reject %s with 400', async (_label, query) => {
      await listReservations(query).expect(400);
    });
  });

  describe('date range rules', () => {
    const routes = [
      ['/admin/reservations', {}],
      ['/admin/reports/showtimes', {}],
      ['/admin/reports/revenue', { groupBy: 'day' }],
    ] as const;

    it.each(routes)('should reject from after to on %s', async (path, q) => {
      const query = { ...q, from: d2, to: d1 };

      const res = await getAs(path, query).expect(400);

      expect(res.body.message).toBe('from must not be after to');
    });

    it.each(routes)('should reject a 367-day range on %s', async (path, q) => {
      const query = { ...q, from: d1, to: addDays(d1, 366) };

      const res = await getAs(path, query).expect(400);

      expect(res.body.message).toBe('Date range must be at most 366 days');
    });
  });

  describe('access control', () => {
    const routes = [
      ['/admin/reservations', {}],
      ['/admin/reports/showtimes', {}],
      ['/admin/reports/revenue', { groupBy: 'day' }],
    ] as const;

    it.each(routes)('should refuse a non-admin on %s (403)', async (p, q) => {
      const query = { ...q, from: d1, to: d2 };

      await getAs(p, query, user.token).expect(403);
    });

    it.each(routes)('should require a token on %s (401)', async (path) => {
      await request(server()).get(path).expect(401);
    });
  });
});
