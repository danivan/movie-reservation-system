import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { FindOperator, QueryFailedError } from 'typeorm';
import { AuthUser, Genre, ReservationStatus } from 'src/types';
import { Movie } from 'src/movie/entities/movie.entity';
import { Auditorium } from 'src/auditorium/entities/auditorium.entity';
import { Seat } from 'src/auditorium/entities/seat.entity';
import { Showtime } from 'src/showtime/entities/showtime.entity';
import { spyOnAllLogging } from '../../test/utils/spy-on-logging';
import { ReservationService } from './reservation.service';
import { Reservation } from './entities/reservation.entity';
import { ReservationSeat } from './entities/reservation-seat.entity';
import { CreateReservationDto } from './dto/create-reservation.dto';

type Row = Record<string, any>;

// The fixed "now" for every test. Only Date is faked.
const NOW = '2027-01-01T12:00:00.000Z';

const STARTED_MESSAGE = 'Showtime has already started';
const TAKEN_MESSAGE = 'Seat(s) already taken';
const OWNER_EMAIL = 'owner@example.com';
const SECRET = 'secret-param-5d1e';
// reservation.userId -> user
const USER_FK = 'FK_529dceb01ef681127fef04d755d';

const OWNER: AuthUser = { id: 7, username: OWNER_EMAIL, isAdmin: false };
const ADMIN: AuthUser = { id: 1, username: 'admin@example.com', isAdmin: true };
const OTHER: AuthUser = {
  id: 9,
  username: 'other@example.com',
  isAdmin: false,
};

const MOVIE: Partial<Movie> = {
  id: 1,
  title: 'Arrival',
  description: 'A linguist talks to aliens.',
  durationMinutes: 120,
  genre: Genre.SCI_FI,
  releaseDate: '2016-11-11',
  posterUrl: null,
};

const REPO_METHODS = [
  'findOne',
  'findOneBy',
  'find',
  'findBy',
  'create',
  'save',
  'insert',
  'update',
] as const;
type RepoMock = Record<(typeof REPO_METHODS)[number], jest.Mock>;
const makeRepoMock = (): RepoMock =>
  Object.fromEntries(REPO_METHODS.map((m) => [m, jest.fn()])) as RepoMock;

// Relation paths from find options: { showtime: { movie: true } } or
// ['showtime', 'showtime.movie'] both give 'showtime' and 'showtime.movie'.
const relationPaths = (relations: unknown, prefix = ''): string[] => {
  if (!relations) {
    return [];
  }
  if (Array.isArray(relations)) {
    return relations.map((r) => `${prefix}${String(r)}`);
  }
  return Object.entries(relations as Row).flatMap(([key, value]) =>
    value
      ? [
          `${prefix}${key}`,
          ...(typeof value === 'object'
            ? relationPaths(value, `${prefix}${key}.`)
            : []),
        ]
      : [],
  );
};
const has = (paths: string[], path: string) =>
  paths.some((p) => p === path || p.startsWith(`${path}.`));

const matchValue = (actual: unknown, expected: unknown): boolean => {
  if (expected instanceof FindOperator) {
    return (
      expected.type === 'in' && (expected.value as unknown[]).includes(actual)
    );
  }
  return actual === expected;
};
const matches = (row: Row, where: unknown): boolean => {
  if (where === undefined || where === null) {
    return true;
  }
  if (Array.isArray(where)) {
    return where.some((w) => matches(row, w));
  }
  return Object.entries(where as Row).every(([k, v]) => matchValue(row[k], v));
};

describe('ReservationService', () => {
  let service: ReservationService;
  let logging: ReturnType<typeof spyOnAllLogging>;

  // The injected repository: reads only. Every write must happen inside the
  // transaction, through the transaction's own repositories.
  const mockReservationRepository = {
    ...makeRepoMock(),
    manager: { transaction: jest.fn() },
  };
  const txRepos = new Map<unknown, RepoMock>([
    [Showtime, makeRepoMock()],
    [Seat, makeRepoMock()],
    [Reservation, makeRepoMock()],
    [ReservationSeat, makeRepoMock()],
  ]);
  const txRepo = (entity: unknown) => txRepos.get(entity) as RepoMock;
  const mockTxManager = {
    getRepository: jest.fn(),
    query: jest.fn(),
    findOne: jest.fn(),
    update: jest.fn(),
    insert: jest.fn(),
  };

  // In-memory tables, shared by the injected and transaction repositories.
  let tables: Map<unknown, Row[]>;
  let nextIds: Map<unknown, number>;
  // One entry per transaction: committed, or rolled back on a throw.
  let txOutcomes: string[];

  const rowsOf = (entity: unknown) => tables.get(entity) as Row[];
  const rowById = (entity: unknown, id: number) =>
    rowsOf(entity).find((r) => r.id === id);

  const auditoriumOf = (id: number) =>
    Object.assign(new Auditorium(), {
      id,
      name: id === 3 ? 'Hall 1' : 'Hall 2',
      rows: 2,
      seatsPerRow: 5,
      seats: rowsOf(Seat)
        .filter((s) => s.auditoriumId === id)
        .map((s) => Object.assign(new Seat(), s)),
    });

  const hydrateShowtime = (id: number, paths: string[], prefix: string) => {
    const row = rowById(Showtime, id);
    if (!row) {
      return undefined;
    }
    const showtime: Row = Object.assign(new Showtime(), row);
    if (has(paths, `${prefix}movie`)) {
      showtime.movie = Object.assign(new Movie(), MOVIE);
    }
    if (has(paths, `${prefix}auditorium`)) {
      showtime.auditorium = auditoriumOf(row.auditoriumId);
    }
    return showtime;
  };

  const hydrate = (entity: unknown, row: Row, paths: string[]): Row => {
    if (entity === Reservation) {
      const out: Row = Object.assign(new Reservation(), row);
      if (has(paths, 'showtime')) {
        out.showtime = hydrateShowtime(row.showtimeId, paths, 'showtime.');
      }
      if (has(paths, 'seats')) {
        const seatPaths = paths
          .filter((p) => p.startsWith('seats.'))
          .map((p) => p.slice('seats.'.length));
        out.seats = rowsOf(ReservationSeat)
          .filter((rs) => rs.reservationId === row.id)
          .map((rs) => hydrate(ReservationSeat, rs, seatPaths));
      }
      if (has(paths, 'user')) {
        out.user = { id: row.userId, email: OWNER_EMAIL };
      }
      return out;
    }
    if (entity === ReservationSeat) {
      const out: Row = Object.assign(new ReservationSeat(), row);
      if (has(paths, 'seat')) {
        out.seat = Object.assign(new Seat(), rowById(Seat, row.seatId));
      }
      return out;
    }
    if (entity === Showtime) {
      return hydrateShowtime(row.id, paths, '') as Row;
    }
    return Object.assign(entity === Seat ? new Seat() : {}, row);
  };

  const newInstance = (entity: unknown): Row => {
    if (entity === Reservation) {
      return new Reservation();
    }
    return entity === ReservationSeat ? new ReservationSeat() : {};
  };

  const write = (entity: unknown, value: Row): Row => {
    if (value.id === undefined) {
      const id = nextIds.get(entity) ?? 1;
      nextIds.set(entity, id + 1);
      value.id = id;
    }
    const rows = rowsOf(entity);
    const i = rows.findIndex((r) => r.id === value.id);
    if (i >= 0) {
      rows[i] = { ...rows[i], ...value };
    } else {
      rows.push({ ...value });
    }
    return value;
  };

  const installReads = (repo: Partial<RepoMock>, entity: unknown) => {
    const one = (where: unknown, relations?: unknown) => {
      const row = rowsOf(entity).find((r) => matches(r, where));
      return row ? hydrate(entity, row, relationPaths(relations)) : null;
    };
    const many = (where: unknown, relations?: unknown) =>
      rowsOf(entity)
        .filter((r) => matches(r, where))
        .map((r) => hydrate(entity, r, relationPaths(relations)));
    repo.findOne?.mockImplementation(async (o: Row = {}) =>
      one(o.where, o.relations),
    );
    repo.findOneBy?.mockImplementation(async (w: unknown) => one(w));
    repo.find?.mockImplementation(async (o: Row = {}) =>
      many(o.where, o.relations),
    );
    repo.findBy?.mockImplementation(async (w: unknown) => many(w));
  };

  const installWrites = (repo: RepoMock, entity: unknown) => {
    repo.create.mockImplementation((data: Row | Row[]) =>
      Array.isArray(data)
        ? data.map((d) => Object.assign(newInstance(entity), d))
        : Object.assign(newInstance(entity), data),
    );
    repo.save.mockImplementation(async (v: Row | Row[]) =>
      Array.isArray(v) ? v.map((r) => write(entity, r)) : write(entity, v),
    );
    repo.insert.mockImplementation(async (v: Row | Row[]) => {
      const list = (Array.isArray(v) ? v : [v]).map((r) =>
        write(entity, { ...r }),
      );
      const identifiers = list.map((r) => ({ id: r.id }));
      return { identifiers, generatedMaps: identifiers, raw: identifiers };
    });
    repo.update.mockImplementation(async (criteria: unknown, patch: Row) => {
      const where = typeof criteria === 'number' ? { id: criteria } : criteria;
      const hits = rowsOf(entity).filter((r) => matches(r, where));
      hits.forEach((r) => Object.assign(r, patch));
      return { affected: hits.length };
    });
  };

  const showtimeRow = (id: number, startsAt: string, auditoriumId = 3) => ({
    id,
    movieId: 1,
    auditoriumId,
    startsAt: new Date(startsAt),
    endsAt: new Date(new Date(startsAt).getTime() + 135 * 60_000),
    price: '12.50',
  });

  // Seats 1-10 in auditorium 3 (2 rows of 5), seat 20 in auditorium 4.
  const seatRows = (): Row[] => [
    ...Array.from({ length: 10 }, (_, i) => ({
      id: i + 1,
      auditoriumId: 3,
      row: Math.floor(i / 5) + 1,
      number: (i % 5) + 1,
    })),
    { id: 20, auditoriumId: 4, row: 1, number: 1 },
  ];

  const reservationRow = (
    id: number,
    userId: number,
    showtimeId: number,
    status = ReservationStatus.CONFIRMED,
  ): Row => ({
    id,
    userId,
    showtimeId,
    status,
    totalPrice: '12.50',
    createdAt: new Date('2026-12-20T10:00:00Z'),
    cancelledAt:
      status === ReservationStatus.CANCELLED
        ? new Date('2026-12-21T10:00:00Z')
        : null,
  });

  const seatBooking = (
    id: number,
    reservationId: number,
    showtimeId: number,
    seatId: number,
    active = true,
  ): Row => ({ id, reservationId, showtimeId, seatId, price: '12.50', active });

  const queryFailed = (code: string, message: string, constraint?: string) =>
    new QueryFailedError(
      'INSERT INTO "reservation_seat" ...',
      [SECRET],
      Object.assign(new Error(message), { code, constraint }),
    );

  const failReservationInsert = (err: Error) => {
    txRepo(Reservation).save.mockRejectedValue(err);
    txRepo(Reservation).insert.mockRejectedValue(err);
  };
  const failSeatInsert = (err: Error) => {
    txRepo(ReservationSeat).save.mockRejectedValue(err);
    txRepo(ReservationSeat).insert.mockRejectedValue(err);
  };

  const loggedOutput = () =>
    logging.spies
      .flatMap(({ spy }) => spy.mock.calls)
      .flat()
      .map((arg) =>
        arg instanceof Error
          ? [String(arg), arg.stack, JSON.stringify(arg)].join('\n')
          : typeof arg === 'string'
            ? arg
            : String(JSON.stringify(arg)),
      )
      .join('\n');

  const allDbFns = (): jest.Mock[] => [
    ...REPO_METHODS.map((m) => mockReservationRepository[m]),
    mockReservationRepository.manager.transaction,
    ...[...txRepos.values()].flatMap((repo) => Object.values(repo)),
    ...Object.values(mockTxManager),
  ];
  const expectNoDbWork = () => {
    for (const fn of allDbFns()) {
      expect(fn).not.toHaveBeenCalled();
    }
  };

  const writeFns = (): jest.Mock[] => [
    ...[...txRepos.values()].flatMap((r) => [r.save, r.insert, r.update]),
    mockTxManager.update,
    mockTxManager.insert,
    mockReservationRepository.save,
    mockReservationRepository.insert,
    mockReservationRepository.update,
  ];
  const expectNoWrites = () => {
    for (const fn of writeFns()) {
      expect(fn).not.toHaveBeenCalled();
    }
  };

  const seatLookups = (): jest.Mock[] => [
    txRepo(Seat).find,
    txRepo(Seat).findBy,
  ];
  const expectNoSeatLookup = () => {
    for (const fn of seatLookups()) {
      expect(fn).not.toHaveBeenCalled();
    }
  };

  // Earliest call among the given mocks (Infinity if none was called).
  const firstCall = (...fns: jest.Mock[]) =>
    Math.min(...fns.flatMap((fn) => fn.mock.invocationCallOrder));

  // Options of every Reservation load on the injected repository.
  const reservationLoads = (): Row[] => [
    ...mockReservationRepository.findOne.mock.calls.map(([o]) => o as Row),
    ...mockReservationRepository.find.mock.calls.map(([o]) => o as Row),
  ];

  const lockedLoads = (entity: unknown, mode: string): Row[] =>
    txRepo(entity)
      .findOne.mock.calls.map(([o]) => o as Row)
      .filter((o) => o?.lock?.mode === mode);

  const makeDto = (
    overrides: Partial<CreateReservationDto> = {},
  ): CreateReservationDto => ({
    showtimeId: 10,
    seatIds: [1, 2],
    ...overrides,
  });

  beforeEach(async () => {
    jest.resetAllMocks();
    jest.useFakeTimers({
      now: new Date(NOW),
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'requestIdleCallback',
        'cancelIdleCallback',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });

    // 10 is in the future; 11 has started; 12 starts exactly now; 13 starts
    // in 1 ms; 14 is in auditorium 4; 15 was last month.
    tables = new Map<unknown, Row[]>([
      [
        Showtime,
        [
          showtimeRow(10, '2027-01-10T18:00:00Z'),
          showtimeRow(11, '2027-01-01T11:00:00Z'),
          showtimeRow(12, NOW),
          showtimeRow(13, '2027-01-01T12:00:00.001Z'),
          showtimeRow(14, '2027-01-05T18:00:00Z', 4),
          showtimeRow(15, '2026-12-01T18:00:00Z'),
        ],
      ],
      [Seat, seatRows()],
      [
        Reservation,
        [
          reservationRow(30, 7, 10),
          reservationRow(31, 7, 10, ReservationStatus.CANCELLED),
          reservationRow(32, 7, 11),
          reservationRow(33, 8, 10),
          reservationRow(34, 7, 11, ReservationStatus.CANCELLED),
          reservationRow(35, 7, 12),
        ],
      ],
      [
        ReservationSeat,
        [
          seatBooking(400, 30, 10, 9),
          seatBooking(401, 30, 10, 6),
          seatBooking(402, 31, 10, 7, false),
          seatBooking(403, 32, 11, 1),
          seatBooking(404, 33, 10, 8),
        ],
      ],
    ]);
    nextIds = new Map<unknown, number>([
      [Reservation, 50],
      [ReservationSeat, 500],
    ]);
    txOutcomes = [];

    installReads(mockReservationRepository, Reservation);
    for (const [entity, repo] of txRepos) {
      installReads(repo, entity);
      installWrites(repo, entity);
    }
    mockTxManager.getRepository.mockImplementation((entity: unknown) =>
      txRepos.get(entity),
    );
    mockTxManager.query.mockResolvedValue([]);
    mockTxManager.findOne.mockImplementation((entity: unknown, o: Row) =>
      txRepo(entity).findOne(o),
    );
    mockTxManager.update.mockImplementation(
      (entity: unknown, criteria: unknown, patch: Row) =>
        txRepo(entity).update(criteria, patch),
    );
    mockTxManager.insert.mockImplementation((entity: unknown, v: Row) =>
      txRepo(entity).insert(v),
    );
    // transaction(work) or transaction(isolationLevel, work). A throw inside
    // work restores the tables, like a real rollback.
    mockReservationRepository.manager.transaction.mockImplementation(
      async (...args: unknown[]) => {
        const work = args[args.length - 1] as (m: unknown) => unknown;
        const snapshot = new Map(
          [...tables].map(([k, rows]) => [k, rows.map((r) => ({ ...r }))]),
        );
        try {
          const result = await work(mockTxManager);
          txOutcomes.push('committed');
          return result;
        } catch (error) {
          tables = snapshot;
          txOutcomes.push('rolled back');
          throw error;
        }
      },
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ReservationService,
        {
          provide: getRepositoryToken(Reservation),
          useValue: mockReservationRepository,
        },
      ],
    }).compile();
    service = module.get(ReservationService);
    logging = spyOnAllLogging();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('create', () => {
    it('should run in one READ COMMITTED transaction', async () => {
      await service.create(makeDto(), OWNER);

      const { transaction } = mockReservationRepository.manager;
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(transaction).toHaveBeenCalledWith(
        'READ COMMITTED',
        expect.any(Function),
      );
      expect(txOutcomes).toEqual(['committed']);
    });

    it('should load the showtime FOR SHARE (pessimistic_read)', async () => {
      await service.create(makeDto(), OWNER);

      const [load] = lockedLoads(Showtime, 'pessimistic_read');
      expect(load?.where).toMatchObject({ id: 10 });
    });

    it('should lock the showtime, then check the seats, then insert the reservation, then its seats', async () => {
      await service.create(makeDto(), OWNER);

      const lock = firstCall(txRepo(Showtime).findOne);
      const seatCheck = firstCall(...seatLookups());
      const reservation = firstCall(
        txRepo(Reservation).save,
        txRepo(Reservation).insert,
      );
      const seats = firstCall(
        txRepo(ReservationSeat).save,
        txRepo(ReservationSeat).insert,
      );
      expect(Number.isFinite(seats)).toBe(true);
      expect(lock).toBeLessThan(seatCheck);
      expect(seatCheck).toBeLessThan(reservation);
      expect(reservation).toBeLessThan(seats);
    });

    it("should look the seats up by id and the showtime's auditorium", async () => {
      await service.create(makeDto({ seatIds: [2, 1] }), OWNER);

      const [options] = txRepo(Seat).find.mock.calls[0] ?? [];
      const [by] = txRepo(Seat).findBy.mock.calls[0] ?? [];
      const where = ((options as Row | undefined)?.where ?? by) as Row;
      expect(where.auditoriumId).toBe(3);
      const ids = where.id as FindOperator<number[]>;
      expect(ids).toBeInstanceOf(FindOperator);
      expect(ids.type).toBe('in');
      expect([...(ids.value as unknown as number[])].sort()).toEqual([1, 2]);
    });

    it('should write a confirmed reservation for the caller', async () => {
      await service.create(makeDto(), OWNER);

      expect(rowById(Reservation, 50)).toMatchObject({
        userId: 7,
        showtimeId: 10,
        status: ReservationStatus.CONFIRMED,
        totalPrice: '25.00',
      });
    });

    it('should ignore a caller-supplied userId, status or totalPrice', async () => {
      const dto = {
        ...makeDto(),
        userId: 8,
        status: ReservationStatus.CANCELLED,
        totalPrice: '0.01',
      } as CreateReservationDto;

      await service.create(dto, OWNER);

      expect(rowById(Reservation, 50)).toMatchObject({
        userId: 7,
        status: ReservationStatus.CONFIRMED,
        totalPrice: '25.00',
      });
    });

    it('should write one active seat row per seat with the showtime price snapshot', async () => {
      await service.create(makeDto({ seatIds: [3, 1] }), OWNER);

      const rows = rowsOf(ReservationSeat)
        .filter((r) => r.reservationId === 50)
        .map(({ showtimeId, seatId, price, active }) => ({
          showtimeId,
          seatId,
          price,
          active,
        }))
        .sort((a, b) => a.seatId - b.seatId);
      expect(rows).toEqual([
        { showtimeId: 10, seatId: 1, price: '12.50', active: true },
        { showtimeId: 10, seatId: 3, price: '12.50', active: true },
      ]);
    });

    it.each([
      ['12.50', 3, '37.50'],
      ['0.10', 3, '0.30'],
      ['0.07', 3, '0.21'],
      ['19.99', 10, '199.90'],
      ['0.00', 2, '0.00'],
      ['12.50', 1, '12.50'],
      ['99999.99', 10, '999999.90'],
      ['12.5', 2, '25.00'],
    ])(
      'should total a price of %p x %p seats as %p without float error',
      async (price, count, total) => {
        (rowById(Showtime, 10) as Row).price = price;
        const seatIds = Array.from({ length: count }, (_, i) => i + 1);

        await service.create(makeDto({ seatIds }), OWNER);

        expect(rowById(Reservation, 50)?.totalPrice).toBe(total);
      },
    );

    it('should return the reloaded reservation in the response shape', async () => {
      const result = await service.create(
        makeDto({ seatIds: [7, 3, 1] }),
        OWNER,
      );

      expect(result).toMatchObject({
        id: 50,
        status: ReservationStatus.CONFIRMED,
        totalPrice: '37.50',
        showtime: { id: 10, price: '12.50', movie: { id: 1 } },
      });
      expect(result.showtime.auditorium).toEqual({ id: 3, name: 'Hall 1' });
      expect(result.seats).toEqual([
        { id: 1, row: 1, number: 1, price: '12.50' },
        { id: 3, row: 1, number: 3, price: '12.50' },
        { id: 7, row: 2, number: 2, price: '12.50' },
      ]);
    });

    it('should never load or return the user relation', async () => {
      const result = await service.create(makeDto(), OWNER);

      expect(result).not.toHaveProperty('user');
      for (const options of reservationLoads()) {
        expect(has(relationPaths(options?.relations), 'user')).toBe(false);
      }
    });

    it("should throw 404 'Showtime with ID 99 not found' without checking seats or writing", async () => {
      const result = service.create(makeDto({ showtimeId: 99 }), OWNER);

      await expect(result).rejects.toBeInstanceOf(NotFoundException);
      await expect(result).rejects.toMatchObject({
        message: 'Showtime with ID 99 not found',
      });
      expectNoSeatLookup();
      expectNoWrites();
    });

    it.each([
      ['started an hour ago', 11],
      ['starts exactly now', 12],
    ])(
      "should reject a showtime that %s with 400 'Showtime has already started' without writing",
      async (_label, showtimeId) => {
        const result = service.create(makeDto({ showtimeId }), OWNER);

        await expect(result).rejects.toBeInstanceOf(BadRequestException);
        await expect(result).rejects.toMatchObject({
          message: STARTED_MESSAGE,
        });
        expectNoSeatLookup();
        expectNoWrites();
      },
    );

    it('should accept a showtime that starts in one millisecond', async () => {
      const result = await service.create(makeDto({ showtimeId: 13 }), OWNER);

      expect(result).toMatchObject({ id: 50, showtime: { id: 13 } });
    });

    it.each<[string, number[], string]>([
      [
        'unknown and foreign seats, sorted numerically',
        [999, 3, 20, 100],
        'Seat(s) not in this auditorium: 20, 100, 999',
      ],
      [
        'a seat of another auditorium',
        [20],
        'Seat(s) not in this auditorium: 20',
      ],
    ])(
      'should reject %s with 400 without writing',
      async (_label, seatIds, message) => {
        const result = service.create(makeDto({ seatIds }), OWNER);

        await expect(result).rejects.toBeInstanceOf(BadRequestException);
        await expect(result).rejects.toMatchObject({ message });
        expectNoWrites();
      },
    );

    it('should insert the seat rows in ascending seatId order', async () => {
      await service.create(makeDto({ seatIds: [10, 9, 2] }), OWNER);

      const { insert } = txRepo(ReservationSeat);
      expect(insert).toHaveBeenCalledTimes(1);
      const [rows] = insert.mock.calls[0] as [Row[]];
      expect(rows.map((r) => r.seatId)).toEqual([2, 9, 10]);
    });

    it('should accept showtimeId 2147483647', async () => {
      rowsOf(Showtime).push(showtimeRow(2147483647, '2027-01-10T18:00:00Z'));

      const result = await service.create(
        makeDto({ showtimeId: 2147483647 }),
        OWNER,
      );

      expect(result.showtime.id).toBe(2147483647);
      expect(rowById(Reservation, 50)?.showtimeId).toBe(2147483647);
    });

    it("should reject a total above 99999999.99 with 400 'Total price is too large' before any write", async () => {
      (rowById(Showtime, 10) as Row).price = '50000000.00';

      const result = service.create(makeDto(), OWNER);

      await expect(result).rejects.toBeInstanceOf(BadRequestException);
      await expect(result).rejects.toMatchObject({
        message: 'Total price is too large',
      });
      expectNoWrites();
    });

    it('should accept a total of exactly 99999999.99', async () => {
      (rowById(Showtime, 10) as Row).price = '99999999.99';

      const result = await service.create(makeDto({ seatIds: [1] }), OWNER);

      expect(result.totalPrice).toBe('99999999.99');
      expect(rowById(Reservation, 50)?.totalPrice).toBe('99999999.99');
    });

    it.each(['abc', '', '-1.00', '12.345', '123456789.00', null])(
      "should refuse a stored price of %p with 409 'Showtime with ID 10 has an invalid price'",
      async (price) => {
        (rowById(Showtime, 10) as Row).price = price;

        const result = service.create(makeDto(), OWNER);

        await expect(result).rejects.toBeInstanceOf(ConflictException);
        await expect(result).rejects.toMatchObject({
          message: 'Showtime with ID 10 has an invalid price',
        });
        expectNoWrites();
      },
    );

    it("should map a deadlock (40P01) to 409 'Seat(s) already taken' without logging and roll back", async () => {
      failSeatInsert(queryFailed('40P01', 'deadlock detected'));

      const result = service.create(makeDto(), OWNER);

      await expect(result).rejects.toBeInstanceOf(ConflictException);
      await expect(result).rejects.toMatchObject({ message: TAKEN_MESSAGE });
      expect(txOutcomes).toEqual(['rolled back']);
      expect(rowById(Reservation, 50)).toBeUndefined();
      logging.expectNoLogging();
    });

    it('should map a deleted caller (23503 on the reservation user FK) to 401 without logging', async () => {
      failReservationInsert(queryFailed('23503', 'fk violation', USER_FK));

      const result = service.create(makeDto(), OWNER);

      await expect(result).rejects.toBeInstanceOf(UnauthorizedException);
      expect(txOutcomes).toEqual(['rolled back']);
      logging.expectNoLogging();
    });

    it.each([['FK_fe93285f49f8296c2e11c897d1f'], [undefined]])(
      'should map a 23503 on constraint %p to 500 without logging parameters',
      async (constraint) => {
        failReservationInsert(queryFailed('23503', 'fk', constraint));

        const result = service.create(makeDto(), OWNER);

        await expect(result).rejects.toBeInstanceOf(
          InternalServerErrorException,
        );
        expect(txOutcomes).toEqual(['rolled back']);
        expect(loggedOutput()).not.toContain(SECRET);
      },
    );

    it('should map a failed reload after booking to 500 without logging parameters', async () => {
      mockReservationRepository.findOne.mockRejectedValue(
        queryFailed('XX000', 'boom'),
      );

      const result = service.create(makeDto(), OWNER);

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      expect(loggedOutput()).not.toContain(SECRET);
    });

    it("should map a taken seat (23505) to 409 'Seat(s) already taken' and roll back the reservation", async () => {
      const err = queryFailed('23505', 'duplicate key value');
      txRepo(ReservationSeat).insert.mockRejectedValue(err);
      txRepo(ReservationSeat).save.mockRejectedValue(err);

      const result = service.create(makeDto(), OWNER);

      await expect(result).rejects.toBeInstanceOf(ConflictException);
      await expect(result).rejects.toMatchObject({ message: TAKEN_MESSAGE });
      expect(txOutcomes).toEqual(['rolled back']);
      expect(rowById(Reservation, 50)).toBeUndefined();
    });

    it('should not log or echo DB text on a taken seat', async () => {
      const err = queryFailed('23505', 'duplicate key value');
      txRepo(ReservationSeat).insert.mockRejectedValue(err);
      txRepo(ReservationSeat).save.mockRejectedValue(err);

      const caught: unknown = await service
        .create(makeDto(), OWNER)
        .catch((e: unknown) => e);

      expect((caught as ConflictException).getResponse()).toEqual({
        statusCode: 409,
        message: TAKEN_MESSAGE,
        error: 'Conflict',
      });
      logging.expectNoLogging();
    });

    it('should map other write failures to 500 without logging parameters', async () => {
      const err = queryFailed('XX000', 'boom');
      txRepo(ReservationSeat).insert.mockRejectedValue(err);
      txRepo(ReservationSeat).save.mockRejectedValue(err);

      const result = service.create(makeDto(), OWNER);

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      expect(txOutcomes).toEqual(['rolled back']);
      const logged = loggedOutput();
      expect(logged).toContain('boom');
      expect(logged).not.toContain(SECRET);
      expect(logged).not.toContain('INSERT INTO');
    });

    it('should log nothing on a successful booking', async () => {
      await service.create(makeDto(), OWNER);

      logging.expectNoLogging();
    });

    it('should accept 10 seats', async () => {
      const seatIds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

      const result = await service.create(makeDto({ seatIds }), OWNER);

      expect(result.seats).toHaveLength(10);
    });

    describe('for callers that skip the validation pipe', () => {
      it.each([0, -1, 1.5, 2147483648, '10', null, undefined, NaN])(
        'should reject showtimeId %p with 400 before any DB work',
        async (showtimeId) => {
          const dto = makeDto({ showtimeId: showtimeId as number });

          await expect(service.create(dto, OWNER)).rejects.toBeInstanceOf(
            BadRequestException,
          );
          expectNoDbWork();
        },
      );

      it.each<[string, unknown]>([
        ['no seatIds', undefined],
        ['null seatIds', null],
        ['an empty array', []],
        ['11 seats', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]],
        ['a duplicate seat', [1, 2, 1]],
        ['seat id 0', [0]],
        ['a fractional seat id', [1.5]],
        ['seat id 2147483648', [2147483648]],
        ['a string seat id', ['1']],
        ['a non-array', '1,2'],
      ])(
        'should reject %s with 400 before any DB work',
        async (_label, seatIds) => {
          const dto = makeDto({ seatIds: seatIds as number[] });

          await expect(service.create(dto, OWNER)).rejects.toBeInstanceOf(
            BadRequestException,
          );
          expectNoDbWork();
        },
      );
    });
  });

  describe('findMine', () => {
    const ids = (list: { id: number }[]) => list.map((r) => r.id);

    beforeEach(() => {
      // Scrambled, so the order must come from the service.
      tables.set(Reservation, [
        reservationRow(44, 7, 12),
        reservationRow(41, 7, 10, ReservationStatus.CANCELLED),
        reservationRow(46, 8, 14),
        reservationRow(40, 7, 14),
        reservationRow(45, 7, 15),
        reservationRow(42, 7, 14),
        reservationRow(43, 7, 11),
      ]);
      tables.set(ReservationSeat, []);
    });

    it('should split upcoming (startsAt > now) from past (startsAt <= now)', async () => {
      const { upcoming, past } = await service.findMine(OWNER);

      expect(ids(upcoming).sort()).toEqual([40, 41, 42]);
      expect(ids(past).sort()).toEqual([43, 44, 45]);
    });

    it('should order upcoming by startsAt ascending, then id', async () => {
      const { upcoming } = await service.findMine(OWNER);

      expect(ids(upcoming)).toEqual([40, 42, 41]);
    });

    it('should order past by startsAt descending', async () => {
      const { past } = await service.findMine(OWNER);

      expect(ids(past)).toEqual([44, 43, 45]);
    });

    it('should order upcoming ties on the same startsAt by id ascending', async () => {
      rowsOf(Reservation).push(reservationRow(39, 7, 14));

      const { upcoming } = await service.findMine(OWNER);

      expect(ids(upcoming)).toEqual([39, 40, 42, 41]);
    });

    it('should order past ties on the same startsAt by id ascending', async () => {
      rowsOf(Reservation).push(reservationRow(47, 7, 11));
      rowsOf(Reservation).push(reservationRow(38, 7, 11));

      const { past } = await service.findMine(OWNER);

      expect(ids(past)).toEqual([44, 38, 43, 47, 45]);
    });

    it('should include cancelled reservations with their status', async () => {
      const { upcoming } = await service.findMine(OWNER);

      expect(upcoming.find((r) => r.id === 41)?.status).toBe(
        ReservationStatus.CANCELLED,
      );
    });

    it("should return only the caller's reservations", async () => {
      const { upcoming, past } = await service.findMine(OWNER);

      expect([...ids(upcoming), ...ids(past)]).not.toContain(46);
    });

    it('should return empty lists for a caller with no reservations', async () => {
      await expect(service.findMine(OTHER)).resolves.toEqual({
        upcoming: [],
        past: [],
      });
    });

    it('should trim each auditorium to id and name and never load the user', async () => {
      const { upcoming } = await service.findMine(OWNER);

      expect(upcoming[0].showtime.auditorium).toEqual({
        id: 4,
        name: 'Hall 2',
      });
      expect(upcoming[0]).not.toHaveProperty('user');
      for (const options of reservationLoads()) {
        expect(has(relationPaths(options?.relations), 'user')).toBe(false);
      }
    });

    it('should map a DB failure to 500 without logging parameters', async () => {
      mockReservationRepository.find.mockRejectedValue(
        queryFailed('XX000', 'boom'),
      );

      await expect(service.findMine(OWNER)).rejects.toBeInstanceOf(
        InternalServerErrorException,
      );
      expect(loggedOutput()).not.toContain(SECRET);
    });
  });

  describe('findOneAsRequester', () => {
    it('should return the owner their reservation with seats by row then number', async () => {
      const result = await service.findOneAsRequester(30, OWNER);

      expect(result).toMatchObject({ id: 30, showtime: { id: 10 } });
      expect(result.seats).toEqual([
        { id: 6, row: 2, number: 1, price: '12.50' },
        { id: 9, row: 2, number: 4, price: '12.50' },
      ]);
      expect(result).not.toHaveProperty('user');
    });

    it('should return the stored price snapshots after the showtime price changes', async () => {
      (rowById(Reservation, 30) as Row).totalPrice = '25.00';
      (rowById(Showtime, 10) as Row).price = '20.00';

      const result = await service.findOneAsRequester(30, OWNER);

      expect(result.totalPrice).toBe('25.00');
      expect(result.seats.map((s) => s.price)).toEqual(['12.50', '12.50']);
    });

    it('should return createdAt, cancelledAt and the showtime endsAt', async () => {
      const result = await service.findOneAsRequester(31, OWNER);

      expect(result.createdAt).toEqual(new Date('2026-12-20T10:00:00Z'));
      expect(result.cancelledAt).toEqual(new Date('2026-12-21T10:00:00Z'));
      expect(result.showtime.endsAt).toEqual(new Date('2027-01-10T20:15:00Z'));
    });

    it('should return cancelledAt null for a confirmed reservation', async () => {
      const result = await service.findOneAsRequester(30, OWNER);

      expect(result.cancelledAt).toBeNull();
    });

    it('should map a reservation loaded without its showtime to 500', async () => {
      mockReservationRepository.findOne.mockResolvedValue(
        Object.assign(new Reservation(), reservationRow(30, 7, 10)),
      );

      await expect(
        service.findOneAsRequester(30, OWNER),
      ).rejects.toBeInstanceOf(InternalServerErrorException);
    });

    it("should let an admin read another user's reservation", async () => {
      await expect(
        service.findOneAsRequester(33, ADMIN),
      ).resolves.toMatchObject({ id: 33 });
    });

    it.each<[string, number, AuthUser]>([
      ["another user's reservation", 30, OTHER],
      ['a missing reservation', 99, OWNER],
      ['a missing reservation as admin', 99, ADMIN],
    ])('should throw the same 404 for %s', async (_label, id, user) => {
      const result = service.findOneAsRequester(id, user);

      await expect(result).rejects.toBeInstanceOf(NotFoundException);
      await expect(result).rejects.toMatchObject({
        message: `Reservation with ID ${id} not found`,
      });
    });

    it('should map a DB failure to 500 without logging parameters', async () => {
      mockReservationRepository.findOne.mockRejectedValue(
        queryFailed('XX000', 'boom'),
      );

      await expect(
        service.findOneAsRequester(30, OWNER),
      ).rejects.toBeInstanceOf(InternalServerErrorException);
      expect(loggedOutput()).not.toContain(SECRET);
    });
  });

  describe('cancel', () => {
    const seatActive = (id: number) => rowById(ReservationSeat, id)?.active;

    it('should cancel the owner reservation and stamp cancelledAt with now', async () => {
      const result = await service.cancel(30, OWNER);

      expect(rowById(Reservation, 30)).toMatchObject({
        status: ReservationStatus.CANCELLED,
      });
      expect(rowById(Reservation, 30)?.cancelledAt).toEqual(new Date(NOW));
      expect(result).toMatchObject({
        id: 30,
        status: ReservationStatus.CANCELLED,
      });
      expect(result.cancelledAt).toEqual(new Date(NOW));
      expect(result.showtime.endsAt).toEqual(new Date('2027-01-10T20:15:00Z'));
    });

    it('should run the cancel in a READ COMMITTED transaction', async () => {
      await service.cancel(30, OWNER);

      const { transaction } = mockReservationRepository.manager;
      expect(transaction).toHaveBeenCalledWith(
        'READ COMMITTED',
        expect.any(Function),
      );
    });

    it('should take the FOR UPDATE lock without relations or joins', async () => {
      await service.cancel(30, OWNER);

      const loads = lockedLoads(Reservation, 'pessimistic_write');
      expect(loads).toHaveLength(1);
      expect(loads[0].relations).toBeUndefined();
      expect(loads[0].join).toBeUndefined();
    });

    it('should throw 404 when the showtime is missing, without writing', async () => {
      tables.set(
        Showtime,
        rowsOf(Showtime).filter((s) => s.id !== 10),
      );

      const result = service.cancel(30, OWNER);

      await expect(result).rejects.toBeInstanceOf(NotFoundException);
      expectNoWrites();
      expect(rowById(Reservation, 30)?.status).toBe(
        ReservationStatus.CONFIRMED,
      );
    });

    it("should deactivate exactly the reservation's seats", async () => {
      await service.cancel(30, OWNER);

      expect(seatActive(400)).toBe(false);
      expect(seatActive(401)).toBe(false);
      expect(seatActive(403)).toBe(true);
      expect(seatActive(404)).toBe(true);
    });

    it('should load the reservation FOR UPDATE (pessimistic_write) in one transaction', async () => {
      await service.cancel(30, OWNER);

      const [load] = lockedLoads(Reservation, 'pessimistic_write');
      expect(load?.where).toMatchObject({ id: 30 });
      expect(
        mockReservationRepository.manager.transaction,
      ).toHaveBeenCalledTimes(1);
      expect(txOutcomes).toEqual(['committed']);
      expect(mockReservationRepository.update).not.toHaveBeenCalled();
      expect(mockReservationRepository.save).not.toHaveBeenCalled();
    });

    it("should let an admin cancel another user's reservation", async () => {
      await service.cancel(33, ADMIN);

      expect(rowById(Reservation, 33)?.status).toBe(
        ReservationStatus.CANCELLED,
      );
      expect(seatActive(404)).toBe(false);
    });

    it.each<[string, number, AuthUser]>([
      ["another user's reservation", 30, OTHER],
      ['a missing reservation', 99, OWNER],
    ])('should throw 404 for %s without writing', async (_label, id, user) => {
      const result = service.cancel(id, user);

      await expect(result).rejects.toBeInstanceOf(NotFoundException);
      await expect(result).rejects.toMatchObject({
        message: `Reservation with ID ${id} not found`,
      });
      expectNoWrites();
      expect(seatActive(400)).toBe(true);
    });

    it("should refuse an already cancelled reservation with 409 'Reservation is already cancelled'", async () => {
      const result = service.cancel(31, OWNER);

      await expect(result).rejects.toBeInstanceOf(ConflictException);
      await expect(result).rejects.toMatchObject({
        message: 'Reservation is already cancelled',
      });
      expectNoWrites();
    });

    it.each([
      ['started an hour ago', 32],
      ['starts exactly now', 35],
    ])(
      "should refuse a showtime that %s with 400 'Showtime has already started'",
      async (_label, id) => {
        const result = service.cancel(id, OWNER);

        await expect(result).rejects.toBeInstanceOf(BadRequestException);
        await expect(result).rejects.toMatchObject({
          message: STARTED_MESSAGE,
        });
        expectNoWrites();
        expect(rowById(Reservation, id)?.status).toBe(
          ReservationStatus.CONFIRMED,
        );
      },
    );

    it('should report already cancelled before already started', async () => {
      await expect(service.cancel(34, OWNER)).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('should roll back the status change when freeing the seats fails', async () => {
      const err = queryFailed('XX000', 'boom');
      txRepo(ReservationSeat).update.mockRejectedValue(err);
      mockTxManager.update.mockRejectedValue(err);

      const result = service.cancel(30, OWNER);

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      expect(txOutcomes).toEqual(['rolled back']);
      expect(rowById(Reservation, 30)?.status).toBe(
        ReservationStatus.CONFIRMED,
      );
      expect(loggedOutput()).not.toContain(SECRET);
    });

    it('should log nothing on a successful cancel', async () => {
      await service.cancel(30, OWNER);

      logging.expectNoLogging();
    });
  });

  describe('findViews', () => {
    // The relations every reservation view needs (VIEW_RELATIONS).
    const VIEW_PATHS = [
      'showtime',
      'showtime.movie',
      'showtime.auditorium',
      'seats',
      'seats.seat',
    ];
    const findOptions = () =>
      mockReservationRepository.find.mock.calls[0]?.[0] as Row | undefined;

    it('should return [] for no ids without querying', async () => {
      await expect(service.findViews([])).resolves.toEqual([]);
      expectNoDbWork();
    });

    it('should load the ids with In(ids) and the view relations, never the user', async () => {
      await service.findViews([33, 30]);

      const options = findOptions();
      expect(options).toBeDefined();
      const ids = options?.where?.id as FindOperator<number[]>;
      expect(ids).toBeInstanceOf(FindOperator);
      expect(ids.type).toBe('in');
      expect(ids.value).toEqual([33, 30]);
      expect(relationPaths(options?.relations).sort()).toEqual(
        [...VIEW_PATHS].sort(),
      );
    });

    it('should return the views in the order of ids when the rows come back in another order', async () => {
      // The repository returns rows in table order: 30, 31, 33.
      const result = await service.findViews([33, 30, 31]);

      expect(result.map((r) => r.id)).toEqual([33, 30, 31]);
    });

    it('should keep the order of ids when the repository shuffles the rows', async () => {
      const shuffled = [31, 33, 30].map((id) =>
        hydrate(Reservation, rowById(Reservation, id) as Row, VIEW_PATHS),
      );
      mockReservationRepository.find.mockResolvedValue(shuffled);

      const result = await service.findViews([30, 31, 33]);

      expect(result.map((r) => r.id)).toEqual([30, 31, 33]);
    });

    it('should skip ids with no reservation', async () => {
      const result = await service.findViews([99, 30, 98]);

      expect(result.map((r) => r.id)).toEqual([30]);
    });

    it('should return [] when none of the ids exist', async () => {
      await expect(service.findViews([98, 99])).resolves.toEqual([]);
    });

    it('should return each reservation in the view shape, auditorium trimmed and without the user', async () => {
      const [result] = await service.findViews([30]);

      expect(result).toMatchObject({
        id: 30,
        userId: 7,
        status: ReservationStatus.CONFIRMED,
        totalPrice: '12.50',
        showtime: { id: 10, price: '12.50', movie: { id: 1 } },
      });
      expect(result.showtime.auditorium).toEqual({ id: 3, name: 'Hall 1' });
      expect(result.seats).toEqual([
        { id: 6, row: 2, number: 1, price: '12.50' },
        { id: 9, row: 2, number: 4, price: '12.50' },
      ]);
      expect(result).not.toHaveProperty('user');
    });

    it('should include reservations of any user and any status', async () => {
      const result = await service.findViews([31, 33]);

      expect(result.map((r) => [r.id, r.userId, r.status])).toEqual([
        [31, 7, ReservationStatus.CANCELLED],
        [33, 8, ReservationStatus.CONFIRMED],
      ]);
    });

    it("should map a DB failure to 500 'Failed to read reservation' without logging parameters", async () => {
      mockReservationRepository.find.mockRejectedValue(
        queryFailed('XX000', 'boom'),
      );

      const result = service.findViews([30]);

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(result).rejects.toMatchObject({
        message: 'Failed to read reservation',
      });
      const logged = loggedOutput();
      expect(logged).toContain('boom');
      expect(logged).not.toContain(SECRET);
    });
  });
});
