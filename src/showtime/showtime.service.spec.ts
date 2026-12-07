import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { QueryFailedError } from 'typeorm';
import { Movie } from 'src/movie/entities/movie.entity';
import { Auditorium } from 'src/auditorium/entities/auditorium.entity';
import { Seat } from 'src/auditorium/entities/seat.entity';
import { Reservation } from 'src/reservation/entities/reservation.entity';
import { ReservationSeat } from 'src/reservation/entities/reservation-seat.entity';
import { Genre, ReservationStatus } from 'src/types';
import { spyOnAllLogging } from '../../test/utils/spy-on-logging';
import { ShowtimeService } from './showtime.service';
import { Showtime } from './entities/showtime.entity';
import { CreateShowtimeDto } from './dto/create-showtime.dto';
import { UpdateShowtimeDto } from './dto/update-showtime.dto';
import { FindShowtimesQueryDto } from './dto/find-showtimes-query.dto';

// The fixed "now" for every test. Only Date is faked; real timers and
// microtasks keep running so Nest's module compilation is unaffected.
const NOW = '2027-01-01T12:00:00.000Z';
const FUTURE_START = '2027-01-10T18:00:00Z';

const OVERLAP_MESSAGE =
  'Auditorium is already booked for an overlapping showtime';
const STARTED_MESSAGE = 'Showtime has already started';
const PAST_START_MESSAGE = 'startsAt must be in the future';

const iso = (value: unknown) => new Date(value as string | Date).toISOString();

// The id a lookup asks for: findOneBy({ id }), findOne({ where: { id } }),
// existsBy({ id }), exists({ where: { id } }), or a bare id.
const idOf = (arg: unknown): unknown => {
  if (typeof arg === 'number') {
    return arg;
  }
  const a = arg as { id?: unknown; where?: { id?: unknown } } | undefined;
  return a?.where?.id ?? a?.id;
};

const makeMovie = (overrides: Partial<Movie> = {}): Movie =>
  Object.assign(new Movie(), {
    id: 1,
    title: 'Arrival',
    description: 'A linguist talks to aliens.',
    durationMinutes: 120,
    genre: Genre.SCI_FI,
    releaseDate: '2016-11-11',
    posterUrl: null,
    ...overrides,
  });

const makeAuditorium = (overrides: Partial<Auditorium> = {}): Auditorium =>
  Object.assign(new Auditorium(), {
    id: 3,
    name: 'Hall 1',
    rows: 2,
    seatsPerRow: 3,
    ...overrides,
  });

// The DB contents the existence checks see.
const MOVIES = new Map<number, Movie>([
  [1, makeMovie({ id: 1, durationMinutes: 120 })],
  [8, makeMovie({ id: 8, title: 'Heat', durationMinutes: 90 })],
]);
const AUDITORIUMS = new Map<number, Auditorium>([
  [3, makeAuditorium({ id: 3, name: 'Hall 1' })],
  [4, makeAuditorium({ id: 4, name: 'Hall 2' })],
]);

const makeShowtime = (overrides: Partial<Showtime> = {}): Showtime =>
  Object.assign(new Showtime(), {
    id: 10,
    movieId: 1,
    auditoriumId: 3,
    startsAt: new Date('2027-01-10T18:00:00Z'),
    endsAt: new Date('2027-01-10T20:15:00Z'),
    price: '12.50',
    movie: MOVIES.get(1),
    auditorium: AUDITORIUMS.get(3),
    ...overrides,
  });

type AsyncFn = (...args: any[]) => Promise<unknown>;

describe('ShowtimeService', () => {
  let service: ShowtimeService;
  let logging: ReturnType<typeof spyOnAllLogging>;

  const mockShowtimeRepository = {
    create: jest.fn(),
    save: jest.fn(),
    findOne: jest.fn(),
    findOneBy: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    createQueryBuilder: jest.fn(),
  };
  const mockMovieRepository = {
    findOne: jest.fn(),
    findOneBy: jest.fn(),
    existsBy: jest.fn(),
    exists: jest.fn(),
  };
  const mockAuditoriumRepository = {
    findOne: jest.fn(),
    findOneBy: jest.fn(),
    existsBy: jest.fn(),
    exists: jest.fn(),
  };
  const mockConfigService = { get: jest.fn() };
  // The injected repositories' manager. getRepository is left unstubbed, so
  // a read or write that bypasses the transaction's own manager fails.
  const mockManager = {
    transaction: jest.fn(),
    createQueryBuilder: jest.fn(),
    getRepository: jest.fn(),
  };
  for (const repo of [
    mockShowtimeRepository,
    mockMovieRepository,
    mockAuditoriumRepository,
  ]) {
    Object.assign(repo, { manager: mockManager });
  }

  // The manager handed to the transaction callback and its repositories.
  // They share the backing store (stored, movieTable, AUDITORIUMS,
  // reservationRows) with the injected mocks, but are separate objects, so
  // a test can tell which one a lock or write went through. They only work
  // while their transaction is open.
  const txShowtimes = {
    findOne: jest.fn(),
    findOneBy: jest.fn(),
    update: jest.fn(),
    save: jest.fn(),
  };
  const txMovies = {
    findOne: jest.fn(),
    findOneBy: jest.fn(),
    existsBy: jest.fn(),
    exists: jest.fn(),
  };
  const txAuditoriums = {
    findOne: jest.fn(),
    findOneBy: jest.fn(),
    existsBy: jest.fn(),
    exists: jest.fn(),
  };
  const txReservations = {
    exists: jest.fn(),
    existsBy: jest.fn(),
    count: jest.fn(),
    countBy: jest.fn(),
  };
  const txManager = { getRepository: jest.fn() };

  // Reservations "in the DB", active or cancelled.
  let reservationRows: { showtimeId: number; status: ReservationStatus }[];
  // Open transactions.
  let txDepth: number;

  // Movies "in the DB"; stubMovie adds or replaces one.
  let movieTable: Map<number, Movie>;

  // Config values the mock returns; anything unset falls back to the default
  // passed to get(key, default), or undefined.
  let config: Record<string, string>;

  // Showtimes "in the DB": 10 is in the future, 11 has started, 12 starts
  // exactly now.
  let stored: Map<number, Showtime>;

  // Query builder fake: every method records its call and returns the
  // builder; getMany/getRawMany resolve the rows. Nothing about the chain is
  // assumed.
  let qbCalls: { method: string; args: unknown[] }[];
  let qbRows: unknown[];
  let qbFailure: unknown;
  const makeQueryBuilder = (): unknown => {
    const fns: Record<string, jest.Mock> = {};
    const proxy: unknown = new Proxy(fns, {
      get(target, prop) {
        if (typeof prop !== 'string' || prop === 'then') {
          return undefined;
        }
        if (!target[prop]) {
          target[prop] = jest.fn((...args: unknown[]) => {
            qbCalls.push({ method: prop, args });
            const results: Record<string, () => unknown> = {
              getMany: () => qbRows,
              getRawMany: () => qbRows,
              getOne: () => qbRows[0] ?? null,
              getRawOne: () => qbRows[0],
              getCount: () => qbRows.length,
              getExists: () => qbRows.length > 0,
            };
            if (results[prop]) {
              return qbFailure === undefined
                ? Promise.resolve(results[prop]())
                : Promise.reject(qbFailure);
            }
            return proxy;
          });
        }
        return target[prop];
      },
    });
    return proxy;
  };

  const isPlainObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    Object.getPrototypeOf(v) === Object.prototype;

  // SQL text handed to the builder (setParameter's value excluded).
  const sqlFragments = () =>
    qbCalls.flatMap(({ method, args }) =>
      method === 'setParameter'
        ? []
        : args.filter((a): a is string => typeof a === 'string'),
    );

  // Values bound as parameters: setParameter(name, value) or any parameter
  // object passed to where/andWhere/setParameters/...
  const paramValues = () =>
    qbCalls.flatMap(({ method, args }) =>
      method === 'setParameter'
        ? [args[1]]
        : args.filter(isPlainObject).flatMap((o) => Object.values(o)),
    );

  // Every named parameter bound on the builder, by name.
  const namedParams = () =>
    Object.assign(
      {},
      ...qbCalls.map(({ method, args }) =>
        method === 'setParameter'
          ? { [String(args[0])]: args[1] }
          : Object.assign({}, ...args.filter(isPlainObject)),
      ),
    ) as Record<string, unknown>;

  // where/andWhere conditions, whitespace collapsed.
  const whereFragments = () =>
    qbCalls
      .filter(({ method }) => method === 'where' || method === 'andWhere')
      .map(({ args }) => String(args[0]).replace(/\s+/g, ' '));

  // Relation names from findOne's `relations`, as an array or an object.
  const relationNames = (relations: unknown): string[] =>
    Array.isArray(relations)
      ? relations
      : Object.entries((relations ?? {}) as Record<string, unknown>)
          .filter(([, v]) => Boolean(v))
          .map(([k]) => k);

  // numeric(10,2) as Postgres returns it: always two decimals.
  const asNumeric = (price: string) => {
    const [whole, fraction = ''] = price.split('.');
    return `${whole}.${fraction.padEnd(2, '0')}`;
  };

  // Puts this movie in the DB under its id.
  const stubMovie = (movie: Movie) => {
    movieTable.set(movie.id, movie);
  };

  const INVALID_DURATIONS: unknown[] = [0, -5, 90.5, NaN, '120'];

  const SECRET_PRICE = '99999.99';
  const queryFailed = (code: string, message: string, constraint?: string) =>
    new QueryFailedError(
      'INSERT INTO "showtime" ...',
      [SECRET_PRICE],
      Object.assign(new Error(message), { code, constraint }),
    );

  // FK constraint names from the Showtime migration.
  const MOVIE_FK = 'FK_1af27f8171269552599f8e18ff1';
  const AUDITORIUM_FK = 'FK_fc3a4f165818327d11f12f9573d';

  // Makes every lookup on a repository reject.
  const failLookups = (repo: Record<string, jest.Mock>, err: unknown) => {
    for (const name of ['findOne', 'findOneBy', 'existsBy', 'exists']) {
      repo[name]?.mockRejectedValue(err);
    }
  };

  // A tx-scoped repository method fails when used outside its transaction.
  const inTx =
    (fn: AsyncFn): AsyncFn =>
    async (...args) => {
      if (txDepth === 0) {
        throw new Error('Transaction repository used outside its transaction');
      }
      return fn(...args);
    };

  const stubRepo = (
    repo: Record<string, jest.Mock>,
    fns: Record<string, AsyncFn>,
    { tx = false } = {},
  ) => {
    for (const [name, fn] of Object.entries(fns)) {
      repo[name].mockImplementation(tx ? inTx(fn) : fn);
    }
  };

  // Values a caller that skips the pipe could send.
  const BAD_IDS: unknown[] = [0, 2147483648, 1.5, '1', null];
  const BAD_PRICES: unknown[] = [12.5, '1.234', null];
  const NO_OFFSET_START = '2027-01-10T18:00:00';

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

  const allRepoFns = () =>
    [
      mockShowtimeRepository,
      mockMovieRepository,
      mockAuditoriumRepository,
      mockManager,
      txShowtimes,
      txMovies,
      txAuditoriums,
      txReservations,
      txManager,
    ]
      .flatMap((repo) => Object.values(repo) as unknown[])
      .filter((fn): fn is jest.Mock => jest.isMockFunction(fn));
  const expectNoDbWork = () => {
    for (const fn of allRepoFns()) {
      expect(fn).not.toHaveBeenCalled();
    }
  };

  // Neither the transaction's nor the injected showtime repository wrote.
  const expectNoShowtimeWrite = () => {
    for (const fn of [
      txShowtimes.update,
      txShowtimes.save,
      mockShowtimeRepository.update,
      mockShowtimeRepository.save,
    ]) {
      expect(fn).not.toHaveBeenCalled();
    }
  };

  const savedShowtime = () =>
    mockShowtimeRepository.save.mock.calls[0]?.[0] as
      Record<string, unknown> | undefined;
  // The patch written through the transaction's showtime repository.
  const updatePatch = () =>
    txShowtimes.update.mock.calls[0]?.[1] as
      Record<string, unknown> | undefined;
  const deletedIds = () =>
    mockShowtimeRepository.delete.mock.calls.map(([c]) => idOf(c));

  const makeCreateDto = (
    overrides: Partial<CreateShowtimeDto> = {},
  ): CreateShowtimeDto => ({
    movieId: 1,
    auditoriumId: 3,
    startsAt: FUTURE_START,
    price: '12.50',
    ...overrides,
  });

  const buildService = async (): Promise<ShowtimeService> => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ShowtimeService,
        {
          provide: getRepositoryToken(Showtime),
          useValue: mockShowtimeRepository,
        },
        { provide: getRepositoryToken(Movie), useValue: mockMovieRepository },
        {
          provide: getRepositoryToken(Auditorium),
          useValue: mockAuditoriumRepository,
        },
        { provide: ConfigService, useValue: mockConfigService },
      ],
    }).compile();
    return module.get(ShowtimeService);
  };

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

    config = {};
    mockConfigService.get.mockImplementation(
      (key: string, def?: unknown) => config[key] ?? def,
    );

    const lookup =
      <T>(table: Map<number, T>) =>
      async (arg: unknown) =>
        table.get(idOf(arg) as number) ?? null;
    const has =
      <T>(table: Map<number, T>) =>
      async (arg: unknown) =>
        table.has(idOf(arg) as number);
    movieTable = new Map(MOVIES);
    const movieFns = {
      findOne: lookup(movieTable),
      findOneBy: lookup(movieTable),
      existsBy: has(movieTable),
      exists: has(movieTable),
    };
    const auditoriumFns = {
      findOne: lookup(AUDITORIUMS),
      findOneBy: lookup(AUDITORIUMS),
      existsBy: has(AUDITORIUMS),
      exists: has(AUDITORIUMS),
    };
    stubRepo(mockMovieRepository, movieFns);
    stubRepo(txMovies, movieFns, { tx: true });
    stubRepo(mockAuditoriumRepository, auditoriumFns);
    stubRepo(txAuditoriums, auditoriumFns, { tx: true });

    stored = new Map([
      [10, makeShowtime()],
      [
        11,
        makeShowtime({
          id: 11,
          startsAt: new Date('2027-01-01T11:00:00Z'),
          endsAt: new Date('2027-01-01T13:15:00Z'),
        }),
      ],
      [
        12,
        makeShowtime({
          id: 12,
          startsAt: new Date(NOW),
          endsAt: new Date('2027-01-01T14:15:00Z'),
        }),
      ],
    ]);
    const findStored = async (arg: unknown) => {
      const found = stored.get(idOf(arg) as number);
      return found ? Object.assign(new Showtime(), found) : null;
    };
    const updateStored = async (criteria: unknown, patch: object) => {
      const id = idOf(criteria) as number;
      const found = stored.get(id);
      if (found) {
        stored.set(id, Object.assign(new Showtime(), found, patch));
      }
      return { affected: found ? 1 : 0 };
    };
    // Reads only on the injected repository: update() must write through
    // the transaction's repository.
    stubRepo(mockShowtimeRepository, {
      findOne: findStored,
      findOneBy: findStored,
    });
    stubRepo(
      txShowtimes,
      { findOne: findStored, findOneBy: findStored, update: updateStored },
      { tx: true },
    );
    mockShowtimeRepository.delete.mockResolvedValue({ affected: 1 });
    mockShowtimeRepository.create.mockImplementation((data) =>
      Object.assign(new Showtime(), data),
    );
    // Inserts as id 20; the stored row (what a reload sees) has the price as
    // numeric(10,2) returns it, plus its relations.
    mockShowtimeRepository.save.mockImplementation(async (entity) => {
      const saved = Object.assign(entity, { id: 20 });
      stored.set(
        20,
        Object.assign(new Showtime(), saved, {
          price: asNumeric(saved.price),
          movie: MOVIES.get(saved.movieId),
          auditorium: AUDITORIUMS.get(saved.auditoriumId),
        }),
      );
      return saved;
    });

    qbCalls = [];
    qbRows = [];
    qbFailure = undefined;
    mockShowtimeRepository.createQueryBuilder.mockImplementation(() =>
      makeQueryBuilder(),
    );
    mockManager.createQueryBuilder.mockImplementation(() => makeQueryBuilder());

    // Answers only { showtimeId: <number> }; any other filter throws, so a
    // guard that isn't scoped to exactly one showtime fails closed.
    reservationRows = [];
    const countReservations = (where: unknown): number => {
      const w = where as Record<string, unknown> | undefined;
      if (
        !w ||
        Object.keys(w).length !== 1 ||
        typeof w.showtimeId !== 'number'
      ) {
        throw new Error(
          `Unsupported reservation filter ${JSON.stringify(where)}`,
        );
      }
      const id = w.showtimeId;
      return reservationRows.filter((r) => r.showtimeId === id).length;
    };
    stubRepo(
      txReservations,
      {
        existsBy: async (w: unknown) => countReservations(w) > 0,
        exists: async (o?: { where?: unknown }) =>
          countReservations(o?.where) > 0,
        countBy: async (w: unknown) => countReservations(w),
        count: async (o?: { where?: unknown }) => countReservations(o?.where),
      },
      { tx: true },
    );

    const txRepos = new Map<unknown, unknown>([
      [Showtime, txShowtimes],
      [Movie, txMovies],
      [Auditorium, txAuditoriums],
      [Reservation, txReservations],
    ]);
    txManager.getRepository.mockImplementation((entity: { name?: string }) => {
      const repo = txRepos.get(entity);
      if (!repo) {
        throw new Error(`No transaction repository for ${entity?.name}`);
      }
      return repo;
    });
    // transaction(work) or transaction(isolationLevel, work).
    txDepth = 0;
    mockManager.transaction.mockImplementation(async (...args: unknown[]) => {
      const work = args[args.length - 1] as (m: unknown) => unknown;
      txDepth += 1;
      try {
        return await work(txManager);
      } finally {
        txDepth -= 1;
      }
    });

    service = await buildService();
    logging = spyOnAllLogging();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('constructor', () => {
    // Intl accepts the offset forms and abbreviations, but Postgres reads
    // offsets with the POSIX (inverted) sign and may resolve abbreviations
    // differently, so they must be refused too.
    it.each([
      'Mars/Olympus_Mons',
      'Europe/Atlantis',
      'not a zone',
      '+02:00',
      '-05:00',
      'GMT+5',
      'CET',
      'EST',
    ])('should fail to build when APP_TIMEZONE is %p', async (value) => {
      config.APP_TIMEZONE = value;

      await expect(buildService()).rejects.toThrow(/APP_TIMEZONE/);
    });

    it.each([
      '-1',
      '121',
      '1.5',
      'abc',
      '1e1',
      ' 15',
      '15.0',
      '0x0f',
      'Infinity',
    ])('should fail to build when CLEANUP_BUFFER_MIN is %p', async (value) => {
      config.CLEANUP_BUFFER_MIN = value;

      await expect(buildService()).rejects.toThrow(/CLEANUP_BUFFER_MIN/);
    });

    it.each([
      ['0', '2027-01-10T20:00:00.000Z'],
      ['30', '2027-01-10T20:30:00.000Z'],
      ['120', '2027-01-10T22:00:00.000Z'],
    ])(
      'should build with CLEANUP_BUFFER_MIN %p and end a 120-min movie at %s',
      async (value, endsAt) => {
        config.CLEANUP_BUFFER_MIN = value;
        const configured = await buildService();

        await configured.create(makeCreateDto());

        expect(iso(savedShowtime()?.endsAt)).toBe(endsAt);
      },
    );

    it('should default CLEANUP_BUFFER_MIN to 15 minutes', async () => {
      await service.create(makeCreateDto());

      expect(iso(savedShowtime()?.endsAt)).toBe('2027-01-10T20:15:00.000Z');
    });

    it.each(['Europe/Madrid', 'America/New_York', 'Etc/GMT+5', 'UTC'])(
      'should build with APP_TIMEZONE %p and bind it as :tz',
      async (zone) => {
        config.APP_TIMEZONE = zone;
        const configured = await buildService();

        await configured.findAll({ date: '2027-01-10' });

        expect(namedParams().tz).toBe(zone);
      },
    );

    it('should default APP_TIMEZONE to UTC', async () => {
      await service.findAll({ date: '2027-01-10' });

      expect(namedParams().tz).toBe('UTC');
    });

    it('should treat an empty APP_TIMEZONE as unset and use UTC', async () => {
      config.APP_TIMEZONE = '';
      const configured = await buildService();

      await configured.findAll({ date: '2027-01-10' });

      expect(namedParams().tz).toBe('UTC');
    });

    it('should treat an empty CLEANUP_BUFFER_MIN as unset and use 15 minutes', async () => {
      config.CLEANUP_BUFFER_MIN = '';
      const configured = await buildService();

      await configured.create(makeCreateDto());

      expect(iso(savedShowtime()?.endsAt)).toBe('2027-01-10T20:15:00.000Z');
    });

    it('should read the config once at construction', async () => {
      config.CLEANUP_BUFFER_MIN = '30';
      const configured = await buildService();
      config.CLEANUP_BUFFER_MIN = '0';

      await configured.create(makeCreateDto());

      expect(iso(savedShowtime()?.endsAt)).toBe('2027-01-10T20:30:00.000Z');
    });
  });

  describe('create', () => {
    it('should save the showtime with endsAt = startsAt + duration + 15 min buffer', async () => {
      await service.create(makeCreateDto());

      const saved = savedShowtime();
      expect(saved).toMatchObject({
        movieId: 1,
        auditoriumId: 3,
        price: '12.50',
      });
      expect(iso(saved?.startsAt)).toBe('2027-01-10T18:00:00.000Z');
      expect(iso(saved?.endsAt)).toBe('2027-01-10T20:15:00.000Z');
    });

    it("should use the chosen movie's own duration", async () => {
      await service.create(makeCreateDto({ movieId: 8 }));

      expect(iso(savedShowtime()?.endsAt)).toBe('2027-01-10T19:45:00.000Z');
    });

    it('should read a startsAt with an explicit offset as the same instant', async () => {
      await service.create(
        makeCreateDto({ startsAt: '2027-01-10T20:00:00+02:00' }),
      );

      expect(iso(savedShowtime()?.startsAt)).toBe('2027-01-10T18:00:00.000Z');
      expect(iso(savedShowtime()?.endsAt)).toBe('2027-01-10T20:15:00.000Z');
    });

    it('should keep the price as the exact decimal string', async () => {
      await service.create(makeCreateDto({ price: '0.10' }));

      expect(savedShowtime()?.price).toBe('0.10');
    });

    it('should compute endsAt itself and never write a caller-supplied endsAt or id', async () => {
      const dto = {
        ...makeCreateDto(),
        id: 99,
        endsAt: '2030-01-01T00:00:00Z',
      } as CreateShowtimeDto;

      await service.create(dto);

      expect(iso(savedShowtime()?.endsAt)).toBe('2027-01-10T20:15:00.000Z');
      expect(savedShowtime()?.id).not.toBe(99);
    });

    it('should return the saved showtime reloaded with its relations', async () => {
      const result = await service.create(makeCreateDto({ price: '12.5' }));

      // The reloaded row: price as the DB normalises it, plus relations.
      expect(result).toMatchObject({
        id: 20,
        movieId: 1,
        auditoriumId: 3,
        price: '12.50',
        movie: { id: 1, title: 'Arrival' },
        auditorium: { id: 3, name: 'Hall 1' },
      });
      expect(iso(result.endsAt)).toBe('2027-01-10T20:15:00.000Z');
      const [options] = mockShowtimeRepository.findOne.mock.calls[0] as [
        { where: unknown; relations: unknown },
      ];
      expect(options.where).toEqual({ id: 20 });
      expect(relationNames(options.relations)).toEqual(
        expect.arrayContaining(['movie', 'auditorium']),
      );
    });

    it("should throw 404 'Showtime with ID 20 not found' when the saved row can't be reloaded", async () => {
      mockShowtimeRepository.findOne.mockResolvedValue(null);

      const result = service.create(makeCreateDto());

      await expect(result).rejects.toBeInstanceOf(NotFoundException);
      await expect(result).rejects.toMatchObject({
        message: 'Showtime with ID 20 not found',
      });
    });

    it("should map a failing reload to 500 'Failed to read showtime' without logging parameters", async () => {
      mockShowtimeRepository.findOne.mockRejectedValue(
        queryFailed('XX000', 'boom'),
      );

      const result = service.create(makeCreateDto({ price: SECRET_PRICE }));

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(result).rejects.toMatchObject({
        message: 'Failed to read showtime',
      });
      expect(loggedOutput()).not.toContain(SECRET_PRICE);
    });

    it.each(INVALID_DURATIONS)(
      "should refuse a movie with durationMinutes %p with 409 'Movie with ID 9 has an invalid duration' without saving or logging",
      async (durationMinutes) => {
        stubMovie(
          makeMovie({ id: 9, durationMinutes: durationMinutes as number }),
        );

        const result = service.create(makeCreateDto({ movieId: 9 }));

        await expect(result).rejects.toBeInstanceOf(ConflictException);
        await expect(result).rejects.toMatchObject({
          message: 'Movie with ID 9 has an invalid duration',
        });
        expect(mockShowtimeRepository.save).not.toHaveBeenCalled();
        logging.expectNoLogging();
      },
    );

    it("should map a check violation (23514) to 409 'Showtime must end after it starts' without logging", async () => {
      mockShowtimeRepository.save.mockRejectedValue(
        queryFailed('23514', 'violates check constraint'),
      );

      const result = service.create(makeCreateDto());

      await expect(result).rejects.toBeInstanceOf(ConflictException);
      await expect(result).rejects.toMatchObject({
        message: 'Showtime must end after it starts',
      });
      logging.expectNoLogging();
    });

    it('should log nothing on a successful create', async () => {
      await service.create(makeCreateDto());

      logging.expectNoLogging();
    });

    it.each([
      ['exactly now', NOW],
      ['one minute ago', '2027-01-01T11:59:00Z'],
      ['last year', '2026-01-10T18:00:00Z'],
    ])(
      "should reject a startsAt %s with 400 'startsAt must be in the future' before any DB work",
      async (_label, startsAt) => {
        const result = service.create(makeCreateDto({ startsAt }));

        await expect(result).rejects.toBeInstanceOf(BadRequestException);
        await expect(result).rejects.toMatchObject({
          message: PAST_START_MESSAGE,
        });
        expectNoDbWork();
      },
    );

    it('should accept a startsAt one millisecond in the future', async () => {
      await service.create(
        makeCreateDto({ startsAt: '2027-01-01T12:00:00.001Z' }),
      );

      expect(iso(savedShowtime()?.startsAt)).toBe('2027-01-01T12:00:00.001Z');
    });

    it('should reject an unparseable startsAt with 400 before any DB work', async () => {
      await expect(
        service.create(makeCreateDto({ startsAt: 'not-a-date' })),
      ).rejects.toBeInstanceOf(BadRequestException);
      expectNoDbWork();
    });

    it('should check the start time before the movie', async () => {
      const result = service.create(
        makeCreateDto({ startsAt: '2026-01-10T18:00:00Z', movieId: 99 }),
      );

      await expect(result).rejects.toMatchObject({
        message: PAST_START_MESSAGE,
      });
    });

    it("should throw 404 'Movie with ID 99 not found' for an unknown movie without saving", async () => {
      const result = service.create(makeCreateDto({ movieId: 99 }));

      await expect(result).rejects.toBeInstanceOf(NotFoundException);
      await expect(result).rejects.toMatchObject({
        message: 'Movie with ID 99 not found',
      });
      expect(mockShowtimeRepository.save).not.toHaveBeenCalled();
    });

    it("should throw 404 'Auditorium with ID 99 not found' for an unknown auditorium without saving", async () => {
      const result = service.create(makeCreateDto({ auditoriumId: 99 }));

      await expect(result).rejects.toBeInstanceOf(NotFoundException);
      await expect(result).rejects.toMatchObject({
        message: 'Auditorium with ID 99 not found',
      });
      expect(mockShowtimeRepository.save).not.toHaveBeenCalled();
    });

    it('should report the movie first when both movie and auditorium are unknown', async () => {
      await expect(
        service.create(makeCreateDto({ movieId: 98, auditoriumId: 99 })),
      ).rejects.toMatchObject({ message: 'Movie with ID 98 not found' });
    });

    it('should map an overlapping showtime (23P01) to 409 without logging', async () => {
      mockShowtimeRepository.save.mockRejectedValue(
        queryFailed('23P01', 'conflicting key value violates exclusion'),
      );

      const result = service.create(makeCreateDto());

      await expect(result).rejects.toBeInstanceOf(ConflictException);
      await expect(result).rejects.toMatchObject({ message: OVERLAP_MESSAGE });
      logging.expectNoLogging();
    });

    it('should map a concurrently deleted movie or auditorium (23503) to 404', async () => {
      mockShowtimeRepository.save.mockRejectedValue(
        queryFailed('23503', 'violates foreign key constraint'),
      );

      await expect(service.create(makeCreateDto())).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it.each([
      [MOVIE_FK, 'Movie with ID 8 not found'],
      [AUDITORIUM_FK, 'Auditorium with ID 4 not found'],
    ])('should map a 23503 on %s to 404 %p', async (constraint, message) => {
      mockShowtimeRepository.save.mockRejectedValue(
        queryFailed('23503', 'violates foreign key constraint', constraint),
      );

      const result = service.create(
        makeCreateDto({ movieId: 8, auditoriumId: 4 }),
      );

      await expect(result).rejects.toBeInstanceOf(NotFoundException);
      await expect(result).rejects.toMatchObject({ message });
    });

    describe('for callers that skip the validation pipe', () => {
      it.each(BAD_IDS)(
        'should reject movieId %p with 400 before any DB work',
        async (movieId) => {
          const dto = makeCreateDto({ movieId: movieId as number });

          await expect(service.create(dto)).rejects.toBeInstanceOf(
            BadRequestException,
          );
          expectNoDbWork();
        },
      );

      it.each(BAD_IDS)(
        'should reject auditoriumId %p with 400 before any DB work',
        async (auditoriumId) => {
          const dto = makeCreateDto({ auditoriumId: auditoriumId as number });

          await expect(service.create(dto)).rejects.toBeInstanceOf(
            BadRequestException,
          );
          expectNoDbWork();
        },
      );

      it.each(BAD_PRICES)(
        'should reject price %p with 400 before any DB work',
        async (price) => {
          const dto = makeCreateDto({ price: price as string });

          await expect(service.create(dto)).rejects.toBeInstanceOf(
            BadRequestException,
          );
          expectNoDbWork();
        },
      );

      it('should reject a startsAt without a UTC offset with 400 before any DB work', async () => {
        const dto = makeCreateDto({ startsAt: NO_OFFSET_START });

        await expect(service.create(dto)).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expectNoDbWork();
      });
    });

    it("should map other save failures to a generic 500 'Failed to create showtime' without logging parameters", async () => {
      mockShowtimeRepository.save.mockRejectedValue(
        queryFailed('XX000', 'boom'),
      );

      const result = service.create(makeCreateDto({ price: SECRET_PRICE }));

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(result).rejects.toMatchObject({
        message: 'Failed to create showtime',
      });
      const logged = loggedOutput();
      expect(logged).toContain('boom');
      expect(logged).not.toContain(SECRET_PRICE);
      expect(logged).not.toContain('INSERT INTO');
    });

    it('should map a failing movie lookup to a generic 500 without logging parameters', async () => {
      failLookups(mockMovieRepository, queryFailed('XX000', 'boom'));

      await expect(service.create(makeCreateDto())).rejects.toBeInstanceOf(
        InternalServerErrorException,
      );
      expect(loggedOutput()).not.toContain(SECRET_PRICE);
      expect(mockShowtimeRepository.save).not.toHaveBeenCalled();
    });
  });

  describe('findAll', () => {
    const query = (
      overrides: Partial<FindShowtimesQueryDto> = {},
    ): FindShowtimesQueryDto => ({ date: '2027-01-10', ...overrides });

    // One row per showtime as the DB returns them (movie title, movie id,
    // startsAt, id). Each row has its own movie instance, as TypeORM builds
    // them, so grouping must go by movie id, not object identity. The
    // auditorium is a full entity (rows, seatsPerRow), so the list must trim
    // it to { id, name } itself.
    const row = (
      id: number,
      movie: Movie,
      startsAt: string,
      auditorium = AUDITORIUMS.get(3) as Auditorium,
    ) =>
      Object.assign(new Showtime(), {
        id,
        movieId: movie.id,
        auditoriumId: auditorium.id,
        startsAt: new Date(startsAt),
        endsAt: new Date(new Date(startsAt).getTime() + 2 * 3600_000),
        price: '10.00',
        movie: Object.assign(new Movie(), movie),
        auditorium: Object.assign(new Auditorium(), auditorium),
      });

    const alien = makeMovie({ id: 5, title: 'Alien' });
    const heat3 = makeMovie({ id: 3, title: 'Heat' });
    const heat7 = makeMovie({ id: 7, title: 'Heat' });

    it('should group showtimes by movie, keeping movie and showtime order', async () => {
      qbRows = [
        row(101, alien, '2027-01-10T10:00:00Z'),
        row(102, alien, '2027-01-10T14:00:00Z', AUDITORIUMS.get(4)),
        row(103, heat3, '2027-01-10T09:00:00Z'),
        row(104, heat7, '2027-01-10T11:00:00Z'),
        row(105, heat7, '2027-01-10T11:00:00Z', AUDITORIUMS.get(4)),
      ];

      const result = await service.findAll(query());

      expect(
        result.map((g) => [g.movie.id, g.showtimes.map((s) => s.id)]),
      ).toEqual([
        [5, [101, 102]],
        [3, [103]],
        [7, [104, 105]],
      ]);
    });

    it('should return each group with its movie and each showtime with its auditorium id and name', async () => {
      qbRows = [row(101, alien, '2027-01-10T10:00:00Z', AUDITORIUMS.get(4))];

      const [group] = await service.findAll(query());

      expect(group.movie).toMatchObject({ id: 5, title: 'Alien' });
      expect(group.showtimes[0]).toMatchObject({
        id: 101,
        price: '10.00',
        auditorium: { id: 4, name: 'Hall 2' },
      });
      expect(iso(group.showtimes[0].startsAt)).toBe('2027-01-10T10:00:00.000Z');
    });

    it('should not repeat the movie on each showtime of a group', async () => {
      qbRows = [row(101, alien, '2027-01-10T10:00:00Z')];

      const [group] = await service.findAll(query());

      expect(group.showtimes[0]).not.toHaveProperty('movie');
    });

    it("should trim each showtime's auditorium to exactly its id and name", async () => {
      qbRows = [row(101, alien, '2027-01-10T10:00:00Z', AUDITORIUMS.get(4))];

      const [group] = await service.findAll(query());

      expect(group.showtimes[0].auditorium).toEqual({ id: 4, name: 'Hall 2' });
    });

    it('should return [] for a day with no showtimes', async () => {
      qbRows = [];

      await expect(service.findAll(query())).resolves.toEqual([]);
    });

    it('should bind the date and time zone as parameters, never in the SQL text', async () => {
      await service.findAll(query({ date: '2027-03-28' }));

      expect(paramValues()).toEqual(
        expect.arrayContaining(['2027-03-28', 'UTC']),
      );
      const sql = sqlFragments().join('\n');
      expect(sql).not.toContain('2027-03-28');
      expect(sql).not.toContain("'UTC'");
    });

    it('should compute the day bounds in SQL with AT TIME ZONE', async () => {
      await service.findAll(query());

      expect(sqlFragments().join('\n')).toMatch(/AT TIME ZONE/i);
    });

    it('should bound the day from below with startsAt >= local midnight of :date in :tz', async () => {
      await service.findAll(query());

      expect(whereFragments()).toContainEqual(
        expect.stringMatching(
          /^showtime\.startsAt >= \((CAST\(:date AS timestamp\)|:date::timestamp) AT TIME ZONE :tz\)$/,
        ),
      );
    });

    it('should bound the day from above with startsAt < local midnight of :date + 1 day in :tz', async () => {
      await service.findAll(query());

      expect(whereFragments()).toContainEqual(
        expect.stringMatching(
          /^showtime\.startsAt < \((CAST\(CAST\(:date AS date\) \+ 1 AS timestamp\)|\(:date::date \+ 1\)::timestamp) AT TIME ZONE :tz\)$/,
        ),
      );
    });

    it('should bind :date and :tz to the requested date and the configured zone', async () => {
      config.APP_TIMEZONE = 'Europe/Madrid';
      const configured = await buildService();

      await configured.findAll(query({ date: '2027-03-28' }));

      expect(namedParams()).toMatchObject({
        date: '2027-03-28',
        tz: 'Europe/Madrid',
      });
    });

    it('should order by movie title, movie id, startsAt, then showtime id', async () => {
      await service.findAll(query());

      const order = qbCalls
        .filter(({ method }) => method === 'orderBy' || method === 'addOrderBy')
        .map(({ args }) => [args[0], args[1] ?? 'ASC']);
      expect(order).toEqual([
        ['movie.title', 'ASC'],
        ['movie.id', 'ASC'],
        ['showtime.startsAt', 'ASC'],
        ['showtime.id', 'ASC'],
      ]);
    });

    it('should bind movieId as a parameter when given', async () => {
      await service.findAll(query({ movieId: 5 }));

      expect(paramValues()).toContain(5);
    });

    it.each(['2027-02-30', '2027-1-1', ''])(
      'should reject date %p with 400 before building a query',
      async (date) => {
        await expect(service.findAll(query({ date }))).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expectNoDbWork();
      },
    );

    it('should reject movieId 0 with 400 before building a query', async () => {
      await expect(
        service.findAll(query({ movieId: 0 })),
      ).rejects.toBeInstanceOf(BadRequestException);
      expectNoDbWork();
    });

    it("should map a DB failure to a generic 500 'Failed to read showtime' without logging parameters", async () => {
      qbFailure = queryFailed('XX000', 'boom');

      const result = service.findAll(query());

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(result).rejects.toMatchObject({
        message: 'Failed to read showtime',
      });
      expect(loggedOutput()).not.toContain(SECRET_PRICE);
    });
  });

  describe('findOne', () => {
    it('should return the showtime with its movie and auditorium', async () => {
      const result = await service.findOne(10);

      expect(result).toMatchObject({
        id: 10,
        movie: { id: 1 },
        auditorium: { id: 3 },
      });
      const [options] = mockShowtimeRepository.findOne.mock.calls[0] as [
        { where: unknown; relations: unknown },
      ];
      expect(options.where).toEqual({ id: 10 });
      expect(relationNames(options.relations)).toEqual(
        expect.arrayContaining(['movie', 'auditorium']),
      );
    });

    it("should throw 404 'Showtime with ID 99 not found' for an unknown id", async () => {
      const result = service.findOne(99);

      await expect(result).rejects.toBeInstanceOf(NotFoundException);
      await expect(result).rejects.toMatchObject({
        message: 'Showtime with ID 99 not found',
      });
    });

    it("should map a DB failure to a generic 500 'Failed to read showtime'", async () => {
      mockShowtimeRepository.findOne.mockRejectedValue(
        queryFailed('XX000', 'boom'),
      );

      await expect(service.findOne(10)).rejects.toMatchObject({
        message: 'Failed to read showtime',
      });
      expect(loggedOutput()).not.toContain(SECRET_PRICE);
    });
  });

  describe('update', () => {
    it.each<[string, UpdateShowtimeDto]>([
      ['an empty dto', {}],
      ['a dto whose only key is undefined', { price: undefined }],
    ])(
      "should reject %s with 400 'No fields to update' before any DB work",
      async (_label, dto) => {
        const result = service.update(10, dto);

        await expect(result).rejects.toBeInstanceOf(BadRequestException);
        await expect(result).rejects.toMatchObject({
          message: 'No fields to update',
        });
        expectNoDbWork();
      },
    );

    it("should throw 404 'Showtime with ID 99 not found' without a write", async () => {
      const result = service.update(99, { price: '15.00' });

      await expect(result).rejects.toBeInstanceOf(NotFoundException);
      await expect(result).rejects.toMatchObject({
        message: 'Showtime with ID 99 not found',
      });
      expectNoShowtimeWrite();
    });

    it.each([
      ['started an hour ago', 11],
      ['starts exactly now', 12],
    ])(
      "should refuse a showtime that %s with 409 'Showtime has already started'",
      async (_label, id) => {
        const result = service.update(id, { price: '15.00' });

        await expect(result).rejects.toBeInstanceOf(ConflictException);
        await expect(result).rejects.toMatchObject({
          message: STARTED_MESSAGE,
        });
        expectNoShowtimeWrite();
      },
    );

    it('should write only the price, without endsAt or any lookup, when only the price changes', async () => {
      await service.update(10, { price: '15.00' });

      expect(idOf(txShowtimes.update.mock.calls[0]?.[0])).toBe(10);
      expect(updatePatch()).toEqual({ price: '15.00' });
      for (const fn of [
        ...Object.values(mockMovieRepository),
        ...Object.values(mockAuditoriumRepository),
        ...Object.values(txMovies),
        ...Object.values(txAuditoriums),
      ].filter((f) => jest.isMockFunction(f))) {
        expect(fn).not.toHaveBeenCalled();
      }
    });

    it('should return the showtime reloaded after the write', async () => {
      const result = await service.update(10, { price: '15.00' });

      expect(result).toMatchObject({ id: 10, price: '15.00' });
    });

    it('should never write fields outside the allow-list', async () => {
      const dto = {
        price: '15.00',
        id: 99,
        endsAt: '2030-01-01T00:00:00Z',
        movie: { id: 8 },
      } as UpdateShowtimeDto;

      await service.update(10, dto);

      expect(updatePatch()).toEqual({ price: '15.00' });
    });

    it('should recompute endsAt from the new startsAt and the current movie', async () => {
      await service.update(10, { startsAt: '2027-02-01T09:30:00Z' });

      const patch = updatePatch();
      expect(iso(patch?.startsAt)).toBe('2027-02-01T09:30:00.000Z');
      expect(iso(patch?.endsAt)).toBe('2027-02-01T11:45:00.000Z');
    });

    it("should reject a new startsAt in the past with 400 'startsAt must be in the future'", async () => {
      const result = service.update(10, { startsAt: '2026-12-31T23:00:00Z' });

      await expect(result).rejects.toBeInstanceOf(BadRequestException);
      await expect(result).rejects.toMatchObject({
        message: PAST_START_MESSAGE,
      });
      expectNoShowtimeWrite();
    });

    it('should reject a new startsAt equal to now with 400', async () => {
      await expect(
        service.update(10, { startsAt: NOW }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expectNoShowtimeWrite();
    });

    it("should recompute endsAt from the new movie's duration and the current startsAt", async () => {
      await service.update(10, { movieId: 8 });

      const patch = updatePatch();
      expect(patch?.movieId).toBe(8);
      expect(iso(patch?.endsAt)).toBe('2027-01-10T19:45:00.000Z');
    });

    it('should recompute endsAt from both the new startsAt and the new movie', async () => {
      await service.update(10, {
        movieId: 8,
        startsAt: '2027-02-01T09:30:00Z',
      });

      expect(iso(updatePatch()?.endsAt)).toBe('2027-02-01T11:15:00.000Z');
    });

    it("should throw 404 'Movie with ID 99 not found' for an unknown new movie without a write", async () => {
      const result = service.update(10, { movieId: 99 });

      await expect(result).rejects.toBeInstanceOf(NotFoundException);
      await expect(result).rejects.toMatchObject({
        message: 'Movie with ID 99 not found',
      });
      expectNoShowtimeWrite();
    });

    it('should move to another auditorium without recomputing endsAt', async () => {
      await service.update(10, { auditoriumId: 4 });

      expect(updatePatch()).toEqual({ auditoriumId: 4 });
    });

    it("should throw 404 'Auditorium with ID 99 not found' for an unknown new auditorium without a write", async () => {
      const result = service.update(10, { auditoriumId: 99 });

      await expect(result).rejects.toBeInstanceOf(NotFoundException);
      await expect(result).rejects.toMatchObject({
        message: 'Auditorium with ID 99 not found',
      });
      expectNoShowtimeWrite();
    });

    it('should map an overlap (23P01) to 409', async () => {
      txShowtimes.update.mockRejectedValue(
        queryFailed('23P01', 'conflicting key value violates exclusion'),
      );

      const result = service.update(10, { auditoriumId: 4 });

      await expect(result).rejects.toBeInstanceOf(ConflictException);
      await expect(result).rejects.toMatchObject({ message: OVERLAP_MESSAGE });
    });

    it.each(INVALID_DURATIONS)(
      "should refuse a new movie with durationMinutes %p with 409 'Movie with ID 9 has an invalid duration' without a write or logging",
      async (durationMinutes) => {
        stubMovie(
          makeMovie({ id: 9, durationMinutes: durationMinutes as number }),
        );

        const result = service.update(10, { movieId: 9 });

        await expect(result).rejects.toBeInstanceOf(ConflictException);
        await expect(result).rejects.toMatchObject({
          message: 'Movie with ID 9 has an invalid duration',
        });
        expectNoShowtimeWrite();
        logging.expectNoLogging();
      },
    );

    it("should refuse a new startsAt with 409 when the current movie's duration is invalid", async () => {
      stubMovie(makeMovie({ id: 1, durationMinutes: 0 }));

      const result = service.update(10, { startsAt: '2027-02-01T09:30:00Z' });

      await expect(result).rejects.toBeInstanceOf(ConflictException);
      await expect(result).rejects.toMatchObject({
        message: 'Movie with ID 1 has an invalid duration',
      });
      expectNoShowtimeWrite();
    });

    it("should still change only the price when the current movie's duration is invalid", async () => {
      stubMovie(makeMovie({ id: 1, durationMinutes: 0 }));

      const result = await service.update(10, { price: '15.00' });

      expect(updatePatch()).toEqual({ price: '15.00' });
      expect(result).toMatchObject({ id: 10, price: '15.00' });
    });

    it("should map a check violation (23514) to 409 'Showtime must end after it starts' without logging", async () => {
      txShowtimes.update.mockRejectedValue(
        queryFailed('23514', 'violates check constraint'),
      );

      const result = service.update(10, { startsAt: '2027-02-01T09:30:00Z' });

      await expect(result).rejects.toBeInstanceOf(ConflictException);
      await expect(result).rejects.toMatchObject({
        message: 'Showtime must end after it starts',
      });
      logging.expectNoLogging();
    });

    it('should not write when the dto repeats the stored values', async () => {
      // The stored 18:00Z start, in another offset form.
      const result = await service.update(10, {
        movieId: 1,
        auditoriumId: 3,
        startsAt: '2027-01-10T20:00:00+02:00',
      });

      expectNoShowtimeWrite();
      expect(result).toMatchObject({
        id: 10,
        movieId: 1,
        auditoriumId: 3,
        price: '12.50',
      });
      expect(iso(result.startsAt)).toBe('2027-01-10T18:00:00.000Z');
      expect(iso(result.endsAt)).toBe('2027-01-10T20:15:00.000Z');
    });

    it.each<[string, string, UpdateShowtimeDto]>([
      [MOVIE_FK, 'Movie with ID 8 not found', { movieId: 8 }],
      [AUDITORIUM_FK, 'Auditorium with ID 4 not found', { auditoriumId: 4 }],
    ])(
      'should map a 23503 on %s to 404 %p',
      async (constraint, message, dto) => {
        txShowtimes.update.mockRejectedValue(
          queryFailed('23503', 'violates foreign key constraint', constraint),
        );

        const result = service.update(10, dto);

        await expect(result).rejects.toBeInstanceOf(NotFoundException);
        await expect(result).rejects.toMatchObject({ message });
      },
    );

    it("should map a failing showtime lookup to 500 'Failed to update showtime' without a write", async () => {
      failLookups(txShowtimes, queryFailed('XX000', 'boom'));

      const result = service.update(10, { price: '15.00' });

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(result).rejects.toMatchObject({
        message: 'Failed to update showtime',
      });
      expectNoShowtimeWrite();
      expect(loggedOutput()).not.toContain(SECRET_PRICE);
    });

    it("should map a failing auditorium check to 500 'Failed to read showtime' without a write", async () => {
      failLookups(txAuditoriums, queryFailed('XX000', 'boom'));

      const result = service.update(10, { auditoriumId: 4 });

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(result).rejects.toMatchObject({
        message: 'Failed to read showtime',
      });
      expectNoShowtimeWrite();
      expect(loggedOutput()).not.toContain(SECRET_PRICE);
    });

    describe('for callers that skip the validation pipe', () => {
      it.each(BAD_IDS)(
        'should reject movieId %p with 400 before any DB work',
        async (movieId) => {
          const dto: UpdateShowtimeDto = { movieId: movieId as number };

          await expect(service.update(10, dto)).rejects.toBeInstanceOf(
            BadRequestException,
          );
          expectNoDbWork();
        },
      );

      it.each(BAD_IDS)(
        'should reject auditoriumId %p with 400 before any DB work',
        async (auditoriumId) => {
          const dto: UpdateShowtimeDto = {
            auditoriumId: auditoriumId as number,
          };

          await expect(service.update(10, dto)).rejects.toBeInstanceOf(
            BadRequestException,
          );
          expectNoDbWork();
        },
      );

      it.each(BAD_PRICES)(
        'should reject price %p with 400 before any DB work',
        async (price) => {
          const dto: UpdateShowtimeDto = { price: price as string };

          await expect(service.update(10, dto)).rejects.toBeInstanceOf(
            BadRequestException,
          );
          expectNoDbWork();
        },
      );

      it('should reject a startsAt without a UTC offset with 400 before any DB work', async () => {
        const dto: UpdateShowtimeDto = { startsAt: NO_OFFSET_START };

        await expect(service.update(10, dto)).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expectNoDbWork();
      });
    });

    it("should map other write failures to a generic 500 'Failed to update showtime'", async () => {
      txShowtimes.update.mockRejectedValue(queryFailed('XX000', 'boom'));

      const result = service.update(10, { price: SECRET_PRICE });

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(result).rejects.toMatchObject({
        message: 'Failed to update showtime',
      });
      expect(loggedOutput()).not.toContain(SECRET_PRICE);
    });
  });

  describe('update with reservations', () => {
    const RESERVED_MESSAGE = 'Showtime has reservations';

    const giveReservation = (
      showtimeId: number,
      status = ReservationStatus.CONFIRMED,
    ) => {
      reservationRows.push({ showtimeId, status });
    };

    const MOVES: [string, UpdateShowtimeDto][] = [
      ['a new startsAt', { startsAt: '2027-02-01T09:30:00Z' }],
      ['a new auditorium', { auditoriumId: 4 }],
      ['a new movie', { movieId: 8 }],
      [
        'a new startsAt with a new price',
        { startsAt: '2027-02-01T09:30:00Z', price: '15.00' },
      ],
    ];

    it('should load the showtime FOR UPDATE (pessimistic_write) in a transaction', async () => {
      await service.update(10, { startsAt: '2027-02-01T09:30:00Z' });

      const lockedIds = txShowtimes.findOne.mock.calls
        .map(([o]) => o as { lock?: { mode?: string } })
        .filter((o) => o?.lock?.mode === 'pessimistic_write')
        .map((o) => idOf(o));
      expect(lockedIds).toEqual([10]);
      expect(mockManager.transaction).toHaveBeenCalled();
    });

    it('should lock and update the showtime through the transaction manager, not the injected repository', async () => {
      await service.update(10, { auditoriumId: 4 });

      expect(txShowtimes.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ lock: { mode: 'pessimistic_write' } }),
      );
      expect(txShowtimes.update).toHaveBeenCalled();
      expect(updatePatch()).toEqual({ auditoriumId: 4 });
      expect(mockShowtimeRepository.update).not.toHaveBeenCalled();
    });

    it('should run the update transaction at READ COMMITTED', async () => {
      await service.update(10, { auditoriumId: 4 });

      expect(mockManager.transaction).toHaveBeenCalledWith(
        'READ COMMITTED',
        expect.any(Function),
      );
    });

    it.each(MOVES)(
      `should refuse %s with 409 '${RESERVED_MESSAGE}' without a write or logging`,
      async (_label, dto) => {
        giveReservation(10);

        const result = service.update(10, dto);

        await expect(result).rejects.toBeInstanceOf(ConflictException);
        await expect(result).rejects.toMatchObject({
          message: RESERVED_MESSAGE,
        });
        expectNoShowtimeWrite();
        logging.expectNoLogging();
      },
    );

    // Cancelled reservations are history for this movie, room and time too.
    it.each(MOVES)(
      `should refuse %s with 409 '${RESERVED_MESSAGE}' when every reservation is cancelled`,
      async (_label, dto) => {
        giveReservation(10, ReservationStatus.CANCELLED);

        const result = service.update(10, dto);

        await expect(result).rejects.toBeInstanceOf(ConflictException);
        await expect(result).rejects.toMatchObject({
          message: RESERVED_MESSAGE,
        });
        expectNoShowtimeWrite();
      },
    );

    it('should still allow a price-only change', async () => {
      giveReservation(10);

      const result = await service.update(10, { price: '15.00' });

      expect(updatePatch()).toEqual({ price: '15.00' });
      expect(result).toMatchObject({ id: 10, price: '15.00' });
    });

    it('should allow a price change that resends the stored time, movie and auditorium', async () => {
      giveReservation(10);

      await service.update(10, {
        movieId: 1,
        auditoriumId: 3,
        startsAt: '2027-01-10T20:00:00+02:00',
        price: '15.00',
      });

      expect(updatePatch()).toEqual({ price: '15.00' });
    });

    it('should allow a move when only another showtime has reservations', async () => {
      giveReservation(11);
      giveReservation(13, ReservationStatus.CANCELLED);

      await service.update(10, { auditoriumId: 4 });

      expect(updatePatch()).toEqual({ auditoriumId: 4 });
    });
  });

  describe('remove', () => {
    it("should map a showtime with reservations (23503) to 409 'Showtime has reservations and cannot be deleted' without logging", async () => {
      mockShowtimeRepository.delete.mockRejectedValue(
        queryFailed('23503', 'violates foreign key constraint'),
      );

      const result = service.remove(10);

      await expect(result).rejects.toBeInstanceOf(ConflictException);
      await expect(result).rejects.toMatchObject({
        message: 'Showtime has reservations and cannot be deleted',
      });
      logging.expectNoLogging();
    });

    it('should delete a future showtime and resolve undefined', async () => {
      await expect(service.remove(10)).resolves.toBeUndefined();

      expect(deletedIds()).toEqual([10]);
    });

    it("should throw 404 'Showtime with ID 99 not found' without a delete", async () => {
      const result = service.remove(99);

      await expect(result).rejects.toBeInstanceOf(NotFoundException);
      await expect(result).rejects.toMatchObject({
        message: 'Showtime with ID 99 not found',
      });
      expect(mockShowtimeRepository.delete).not.toHaveBeenCalled();
    });

    it.each([
      ['started an hour ago', 11],
      ['starts exactly now', 12],
    ])(
      "should keep a showtime that %s and throw 409 'Showtime has already started'",
      async (_label, id) => {
        const result = service.remove(id);

        await expect(result).rejects.toBeInstanceOf(ConflictException);
        await expect(result).rejects.toMatchObject({
          message: STARTED_MESSAGE,
        });
        expect(mockShowtimeRepository.delete).not.toHaveBeenCalled();
      },
    );

    it("should map a failing showtime lookup to 500 'Failed to read showtime' without a delete", async () => {
      failLookups(mockShowtimeRepository, queryFailed('XX000', 'boom'));

      const result = service.remove(10);

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(result).rejects.toMatchObject({
        message: 'Failed to read showtime',
      });
      expect(mockShowtimeRepository.delete).not.toHaveBeenCalled();
      expect(loggedOutput()).not.toContain(SECRET_PRICE);
    });

    it("should map a delete failure to a generic 500 'Failed to remove showtime'", async () => {
      mockShowtimeRepository.delete.mockRejectedValue(
        queryFailed('XX000', 'boom'),
      );

      const result = service.remove(10);

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(result).rejects.toMatchObject({
        message: 'Failed to remove showtime',
      });
      expect(loggedOutput()).not.toContain(SECRET_PRICE);
    });
  });

  // The query's guarantees are pinned without assuming a builder chain.
  describe('findSeats', () => {
    const joinCall = () =>
      qbCalls.find(({ method }) => method.startsWith('leftJoin'));
    // The join's ON condition (the only string argument with an '=').
    const joinCondition = () => {
      const condition = joinCall()?.args.find(
        (a) => typeof a === 'string' && a.includes('='),
      );
      return String(condition).replace(/\s+/g, ' ');
    };

    it("should throw 404 'Showtime with ID 99 not found' without building a query", async () => {
      const result = service.findSeats(99);

      await expect(result).rejects.toBeInstanceOf(NotFoundException);
      await expect(result).rejects.toMatchObject({
        message: 'Showtime with ID 99 not found',
      });
      expect(mockManager.createQueryBuilder).not.toHaveBeenCalled();
      expect(mockShowtimeRepository.createQueryBuilder).not.toHaveBeenCalled();
      expect(qbCalls).toEqual([]);
    });

    it('should return each seat as exactly { id, row, number, available }', async () => {
      qbRows = [
        { id: 1, row: 1, number: 1, available: true },
        { id: 2, row: 1, number: 2, available: false },
      ];

      await expect(service.findSeats(10)).resolves.toEqual([
        { id: 1, row: 1, number: 1, available: true },
        { id: 2, row: 1, number: 2, available: false },
      ]);
    });

    it('should return [] for an auditorium with no seats', async () => {
      qbRows = [];

      await expect(service.findSeats(10)).resolves.toEqual([]);
    });

    it('should LEFT JOIN the reservation seats', async () => {
      await service.findSeats(10);

      const target = joinCall()?.args[0];
      const isReservationSeat =
        target === ReservationSeat || /reservation_?seat/i.test(String(target));
      expect(isReservationSeat).toBe(true);
    });

    it('should query the seats of the Seat entity as alias seat', async () => {
      await service.findSeats(10);

      expect(mockManager.createQueryBuilder).toHaveBeenCalledWith(Seat, 'seat');
    });

    it('should join each reservation seat to its own seat', async () => {
      await service.findSeats(10);

      expect(joinCondition()).toMatch(
        /reservationSeat"?\."?seatId"? = "?seat"?\."?id\b|\bseat"?\."?id"? = "?reservationSeat"?\."?seatId\b/,
      );
    });

    it('should join only the reservation seats of this showtime', async () => {
      await service.findSeats(10);

      expect(joinCondition()).toMatch(/showtimeId"? = :showtimeId\b/);
    });

    it('should join only active reservation seats, so cancelled ones are free', async () => {
      await service.findSeats(10);

      const condition = joinCondition();
      expect(condition).toMatch(/\bactive\b/);
      expect(condition).not.toMatch(/\bNOT\b/i);
      expect(condition).not.toMatch(/active"?\s*(=\s*false|IS FALSE|<>|!=)/i);
    });

    it('should bind the requested showtime id as :showtimeId', async () => {
      stored.set(13, makeShowtime({ id: 13, auditoriumId: 4 }));

      await service.findSeats(13);

      expect(namedParams().showtimeId).toBe(13);
    });

    it("should list only the seats of the showtime's auditorium", async () => {
      stored.set(13, makeShowtime({ id: 13, auditoriumId: 4 }));

      await service.findSeats(13);

      const where = whereFragments().join('\n');
      const param = /auditoriumId"? = :(\w+)/.exec(where)?.[1];
      expect(param).toBeDefined();
      expect(namedParams()[param as string]).toBe(4);
    });

    it('should select available as "no joined reservation seat" (IS NULL)', async () => {
      await service.findSeats(10);

      const selects = qbCalls
        .filter(({ method }) => method === 'select' || method === 'addSelect')
        .map(({ args }) => args);
      expect(selects).toContainEqual([
        expect.stringMatching(/^"?reservationSeat"?\."?id"? IS NULL$/i),
        'available',
      ]);
    });

    it('should order the seats by row, then number', async () => {
      await service.findSeats(10);

      const order = qbCalls
        .filter(({ method }) => method === 'orderBy' || method === 'addOrderBy')
        .map(({ args }) => [String(args[0]), args[1] ?? 'ASC']);
      expect(order).toHaveLength(2);
      expect(order[0][0]).toMatch(/row/i);
      expect(order[1][0]).toMatch(/number/i);
      expect(order.map(([, direction]) => direction)).toEqual(['ASC', 'ASC']);
    });

    it("should map a DB failure to 500 'Failed to read showtime' without logging parameters", async () => {
      qbFailure = queryFailed('XX000', 'boom');

      const result = service.findSeats(10);

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(result).rejects.toMatchObject({
        message: 'Failed to read showtime',
      });
      expect(loggedOutput()).not.toContain(SECRET_PRICE);
    });
  });
});
