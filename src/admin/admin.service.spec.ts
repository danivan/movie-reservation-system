import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  BadRequestException,
  InternalServerErrorException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { QueryFailedError } from 'typeorm';
import { ReservationStatus } from 'src/types';
import { Reservation } from 'src/reservation/entities/reservation.entity';
import {
  ReservationService,
  ReservationView,
} from 'src/reservation/reservation.service';
import { Showtime } from 'src/showtime/entities/showtime.entity';
import { spyOnAllLogging } from '../../test/utils/spy-on-logging';
import { AdminService } from './admin.service';
import { FindAdminReservationsQueryDto } from './dto/find-admin-reservations-query.dto';
import { ReportRangeQueryDto } from './dto/report-range-query.dto';
import { RevenueReportQueryDto } from './dto/revenue-report-query.dto';

type Row = Record<string, unknown>;
type Call = { method: string; args: unknown[] };
// What the builder was created on: repository.createQueryBuilder(alias) or
// manager.createQueryBuilder(Entity, alias).
type Root = { entity: unknown; alias: unknown };
type Builder = { root: Root; calls: Call[]; terminals: string[] };
type Selection = { expr: string; alias: string };

const TERMINALS = [
  'getMany',
  'getManyAndCount',
  'getRawMany',
  'getRawOne',
  'getCount',
  'getOne',
];

const SECRET = 'secret-param-a91c';
const REPORT_FAILED = 'Failed to read report';
const RANGE_MESSAGE = 'Date range must be at most 366 days';
const REVERSED_MESSAGE = 'from must not be after to';
const REQUIRED_MESSAGE = 'from and to are required';
const STATUS_MESSAGE = 'status must be one of: confirmed, cancelled';
const GROUP_BY_MESSAGE = 'groupBy must be one of: day, movie';
const PAGE_MESSAGE = 'page must be an integer from 1 to 10000';
const LIMIT_MESSAGE = 'limit must be an integer from 1 to 100';

const escapeRegExp = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Day bounds on the showtime's startsAt, as in ShowtimeService.findAll.
const LOWER_BOUND =
  's."startsAt" >= (CAST(:from AS timestamp) AT TIME ZONE :tz)';
const UPPER_BOUND =
  's."startsAt" < (CAST(CAST(:to AS date) + 1 AS timestamp) AT TIME ZONE :tz)';

// Showtime report expressions, from the Interface.
const CAPACITY_SUBQUERY =
  '(SELECT COUNT(*) FROM seat WHERE seat."auditoriumId" = s."auditoriumId")';
const SHOWTIME_SEATS_SUBQUERY =
  '(SELECT COUNT(*) FROM reservation_seat rs WHERE rs."showtimeId" = s.id AND rs.active)';
const CAPACITY_EXPR = `${CAPACITY_SUBQUERY}::int`;
const SHOWTIME_SEATS_EXPR = `${SHOWTIME_SEATS_SUBQUERY}::int`;
// Revenue has no precision cap, so a large sum can't overflow numeric(p,s).
const SHOWTIME_REVENUE_EXPR =
  'COALESCE((SELECT SUM(r."totalPrice") FROM reservation r WHERE r."showtimeId" = s.id AND r.status = :confirmed), 0.00)::text';
// COALESCE(ROUND(100.0 * seatsSold / NULLIF(capacity, 0), 2), 0) with the
// two subqueries inlined; each may carry its own ::int cast.
const OCCUPANCY_PATTERN = new RegExp(
  '^' +
    escapeRegExp('COALESCE(ROUND(100.0 * ') +
    escapeRegExp(SHOWTIME_SEATS_SUBQUERY) +
    '(::int)?' +
    escapeRegExp(' / NULLIF(') +
    escapeRegExp(CAPACITY_SUBQUERY) +
    '(::int)?' +
    escapeRegExp(', 0), 2), 0)::numeric(5,2)::text') +
    '$',
);

// Revenue report expressions, from the Interface (no precision caps).
const REVENUE_EXPR = 'SUM(r."totalPrice")::text';
const TOTAL_REVENUE_EXPR = 'COALESCE(SUM(r."totalPrice"), 0.00)::text';
const CAPPED_NUMERIC = /numeric\((12|14),2\)/;
const RESERVATIONS_EXPR = 'COUNT(r.id)::int';
const REVENUE_SEATS_EXPR =
  'COALESCE(SUM((SELECT COUNT(*) FROM reservation_seat rs WHERE rs."reservationId" = r.id)), 0)::int';
const DAY_EXPR = `to_char((s."startsAt" AT TIME ZONE :tz)::date, 'YYYY-MM-DD')`;

// Raw SQL as compared here: whitespace collapsed only. Quotes and case are
// kept, so a camelCase column must be quoted (rs."showtimeId"), or Postgres
// would fold it to lower case.
const ws = (sql: unknown): string =>
  String(sql)
    .replace(/\s+/g, ' ')
    .replace(/\(\s/g, '(')
    .replace(/\s\)/g, ')')
    .trim();

// Loose form for TypeORM property paths (ORDER BY / GROUP BY, which TypeORM
// resolves itself) and for recognising selections: quotes dropped, lower
// case.
const lc = (sql: unknown): string => ws(sql).replace(/"/g, '').toLowerCase();

// Which semantic field a selected expression is. Order matters: the
// occupancy expression may inline the capacity and seats-sold subqueries.
const FIELD_MATCHERS: [string, RegExp][] = [
  ['occupancyPercent', /nullif\(|round\(/],
  ['seatsSold', /reservation_seat/],
  ['revenue', /sum\(r\.totalprice\)/],
  ['reservations', /count\(r\.id\)/],
  ['capacity', /from seat\b/],
  ['date', /to_char\(/],
  ['showtimeId', /^s\.id$/],
  ['startsAt', /^s\.startsat$/],
  ['endsAt', /^s\.endsat$/],
  ['price', /^s\.price$/],
  ['movieId', /^(m\.id|s\.movieid)$/],
  ['movieTitle', /^m\.title$/],
  ['auditoriumId', /^(a\.id|s\.auditoriumid)$/],
  ['auditoriumName', /^a\.name$/],
];

const isPlainObject = (v: unknown): v is Row =>
  typeof v === 'object' &&
  v !== null &&
  !Array.isArray(v) &&
  Object.getPrototypeOf(v) === Object.prototype;

const callsOf = (b: Builder, ...methods: string[]): Call[] =>
  b.calls.filter(({ method }) => methods.includes(method));

// The calls of one clause family that are still in effect, as TypeORM's
// SelectQueryBuilder applies them: the setter (select, where, groupBy,
// orderBy) replaces everything set before it (and clears the clause when
// given nothing); the adders append.
const effective = (b: Builder, setter: string, adders: string[]): Call[] => {
  let calls: Call[] = [];
  for (const call of b.calls) {
    if (call.method === setter) {
      calls = call.args[0] ? [call] : [];
    } else if (adders.includes(call.method)) {
      calls.push(call);
    }
  }
  return calls;
};

// Effective WHERE conditions, raw SQL (whitespace-normalised only).
const wheres = (b: Builder): string[] =>
  effective(b, 'where', ['andWhere', 'orWhere']).map(({ args }) => ws(args[0]));

// Effective ORDER BY as [expression, direction].
const orderOf = (b: Builder): [string, unknown][] =>
  effective(b, 'orderBy', ['addOrderBy']).map(({ args }) => [
    lc(args[0]),
    args[1] ?? 'ASC',
  ]);

// Effective GROUP BY expressions, joined as one list.
const groupByOf = (b: Builder): string =>
  effective(b, 'groupBy', ['addGroupBy'])
    .map(({ args }) => lc(args[0]))
    .join(', ');

const isGrouped = (b: Builder): boolean =>
  effective(b, 'groupBy', ['addGroupBy']).length > 0;

// Join aliases of inner joins.
const innerJoinAliases = (b: Builder): unknown[] =>
  callsOf(b, 'innerJoin', 'innerJoinAndSelect').map(({ args }) => args[1]);

// The last value passed to a single-argument method (skip, take, ...).
const argOf = (b: Builder, method: string): unknown =>
  callsOf(b, method).slice(-1)[0]?.args[0];

// Every named parameter bound on the builder, by name.
const namedParams = (b: Builder): Row =>
  Object.assign(
    {},
    ...b.calls.map(({ method, args }) =>
      method === 'setParameter'
        ? { [String(args[0])]: args[1] }
        : Object.assign({}, ...args.filter(isPlainObject)),
    ),
  ) as Row;

// SQL text handed to the builder (setParameter's value excluded).
const sqlText = (b: Builder): string =>
  b.calls
    .flatMap(({ method, args }) =>
      method === 'setParameter'
        ? []
        : args.flatMap((a) => (Array.isArray(a) ? a : [a])),
    )
    .filter((a): a is string => typeof a === 'string')
    .join('\n');

// Effective select/addSelect entries with the raw-result key each one gets:
// the alias argument, an inline "AS alias", or TypeORM's default
// "<alias>_<column>".
const selections = (b: Builder): Selection[] =>
  effective(b, 'select', ['addSelect']).flatMap(({ args }) => {
    const [selection, alias] = args;
    const list: unknown[] = Array.isArray(selection) ? selection : [selection];
    return list
      .filter((s): s is string => typeof s === 'string')
      .map((raw) => {
        if (!Array.isArray(selection) && typeof alias === 'string') {
          return { expr: raw, alias };
        }
        const inline = /^([\s\S]*\S)\s+AS\s+"?(\w+)"?$/i.exec(raw.trim());
        if (inline) {
          return { expr: inline[1], alias: inline[2] };
        }
        return { expr: raw, alias: raw.replace(/"/g, '').replace('.', '_') };
      });
  });

// Effective selected expressions, raw SQL (whitespace-normalised only).
const selectedExprs = (b: Builder): string[] =>
  selections(b).map(({ expr }) => ws(expr));

// A raw row as the driver would return it for this builder: each value is
// put under the key of the selection that computes that field.
const rawRow = (b: Builder, values: Row): Row => {
  const row: Row = {};
  for (const { expr, alias } of selections(b)) {
    const key = FIELD_MATCHERS.find(([, re]) => re.test(lc(expr)))?.[0];
    if (key !== undefined && key in values) {
      row[alias] = values[key];
    }
  }
  return row;
};

const found = <T>(value: T | undefined): T => {
  expect(value).toBeDefined();
  return value as T;
};

describe('AdminService', () => {
  let service: AdminService;
  let logging: ReturnType<typeof spyOnAllLogging>;

  const mockManager = { createQueryBuilder: jest.fn() };
  const mockReservationRepository = {
    createQueryBuilder: jest.fn(),
    find: jest.fn(),
    manager: mockManager,
  };
  const mockShowtimeRepository = {
    createQueryBuilder: jest.fn(),
    find: jest.fn(),
    manager: mockManager,
  };
  const mockReservationService = { findViews: jest.fn() };
  const mockConfigService = { get: jest.fn() };

  // Config values the mock returns; anything unset falls back to the default
  // passed to get(key, default), or undefined.
  let config: Record<string, string>;

  // Every query builder created, in order.
  let builders: Builder[];
  let qbFailure: unknown;

  // What the "DB" returns. findReservations: getManyAndCount gives the page
  // ids and the total. showtimeReport: getRawMany gives showtimeRows,
  // getCount gives showtimeCount. revenueReport: a grouped query gives
  // revenueRows, an ungrouped one revenueTotals. Rows use the semantic keys
  // of FIELD_MATCHERS and are turned into raw rows per builder.
  let pageIds: number[];
  let pageTotal: number;
  let showtimeRows: Row[];
  let showtimeCount: number;
  let revenueRows: Row[];
  let revenueTotals: Row;

  const ZERO_TOTALS: Row = { revenue: '0.00', reservations: 0, seatsSold: 0 };

  const isShowtimeQuery = (b: Builder) =>
    b.root.entity === Showtime || b.root.alias === 's';

  const resolve = (b: Builder, terminal: string): unknown => {
    switch (terminal) {
      case 'getManyAndCount':
        return [
          pageIds.map((id) => Object.assign(new Reservation(), { id })),
          pageTotal,
        ];
      case 'getCount':
        return showtimeCount;
      case 'getRawMany':
        if (isShowtimeQuery(b)) {
          return showtimeRows.map((r) => rawRow(b, r));
        }
        return isGrouped(b)
          ? revenueRows.map((r) => rawRow(b, r))
          : [rawRow(b, revenueTotals)];
      case 'getRawOne':
        if (isShowtimeQuery(b)) {
          return showtimeRows[0] && rawRow(b, showtimeRows[0]);
        }
        return isGrouped(b)
          ? revenueRows[0] && rawRow(b, revenueRows[0])
          : rawRow(b, revenueTotals);
      case 'getOne':
        return null;
      default:
        return [];
    }
  };

  // Query builder fake: every method records its call on its builder and
  // returns the builder; clone() starts a new builder with the calls so far;
  // terminal methods resolve through resolve() or reject with qbFailure.
  const makeQueryBuilder = (root: Root, calls: Call[] = []): unknown => {
    const builder: Builder = { root, calls: [...calls], terminals: [] };
    builders.push(builder);
    const fns: Record<string, jest.Mock> = {};
    const proxy: unknown = new Proxy(fns, {
      get(target, prop) {
        if (typeof prop !== 'string' || prop === 'then') {
          return undefined;
        }
        if (!target[prop]) {
          target[prop] = jest.fn((...args: unknown[]) => {
            if (prop === 'clone') {
              return makeQueryBuilder(builder.root, builder.calls);
            }
            builder.calls.push({ method: prop, args });
            if (TERMINALS.includes(prop)) {
              builder.terminals.push(prop);
              return qbFailure === undefined
                ? Promise.resolve(resolve(builder, prop))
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

  // Builders that ran one of the given terminal methods.
  const withTerminal = (...names: string[]): Builder[] =>
    builders.filter((b) => b.terminals.some((t) => names.includes(t)));

  const queryFailed = () =>
    new QueryFailedError(
      'SELECT "r"."id" FROM "reservation" "r" WHERE ...',
      [SECRET],
      Object.assign(new Error('boom'), { code: 'XX000' }),
    );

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

  const expectNoQuery = () => {
    expect(builders).toEqual([]);
    for (const fn of [
      mockReservationRepository.createQueryBuilder,
      mockReservationRepository.find,
      mockShowtimeRepository.createQueryBuilder,
      mockShowtimeRepository.find,
      mockManager.createQueryBuilder,
      mockReservationService.findViews,
    ]) {
      expect(fn).not.toHaveBeenCalled();
    }
  };

  const expectBadRequest = async (
    result: Promise<unknown>,
    message: string,
  ) => {
    await expect(result).rejects.toBeInstanceOf(BadRequestException);
    await expect(result).rejects.toMatchObject({ message });
    expectNoQuery();
  };

  const expectReportFailure = async (result: Promise<unknown>) => {
    await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
    await expect(result).rejects.toMatchObject({ message: REPORT_FAILED });
    const logged = loggedOutput();
    expect(logged).toContain('boom');
    expect(logged).not.toContain(SECRET);
  };

  const buildService = async (): Promise<AdminService> => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminService,
        {
          provide: getRepositoryToken(Reservation),
          useValue: mockReservationRepository,
        },
        {
          provide: getRepositoryToken(Showtime),
          useValue: mockShowtimeRepository,
        },
        { provide: ReservationService, useValue: mockReservationService },
        { provide: ConfigService, useValue: mockConfigService },
      ],
    }).compile();
    return module.get(AdminService);
  };

  const view = (id: number) =>
    ({ id, totalPrice: `${id}.00` }) as unknown as ReservationView;
  const viewsFor = async (ids: number[]) => ids.map(view);

  const rangeQuery = (
    overrides: Partial<ReportRangeQueryDto> = {},
  ): ReportRangeQueryDto => ({
    from: '2027-01-01',
    to: '2027-01-31',
    ...overrides,
  });

  const revenueQuery = (
    overrides: Partial<RevenueReportQueryDto> = {},
  ): RevenueReportQueryDto => ({
    from: '2027-01-01',
    to: '2027-01-31',
    groupBy: 'day',
    ...overrides,
  });

  beforeEach(async () => {
    jest.resetAllMocks();

    config = {};
    mockConfigService.get.mockImplementation(
      (key: string, def?: unknown) => config[key] ?? def,
    );

    builders = [];
    qbFailure = undefined;
    pageIds = [];
    pageTotal = 0;
    showtimeRows = [];
    showtimeCount = 0;
    revenueRows = [];
    revenueTotals = ZERO_TOTALS;
    // A real builder starts with its alias selected (DataSource
    // .createQueryBuilder does .select(alias).from(...)), so a query that
    // only addSelect()s aggregates would still select every column.
    const newBuilder = (entity: unknown, alias: unknown) =>
      makeQueryBuilder(
        { entity, alias },
        alias ? [{ method: 'select', args: [alias] }] : [],
      );
    mockReservationRepository.createQueryBuilder.mockImplementation(
      (alias?: string) => newBuilder(Reservation, alias),
    );
    mockShowtimeRepository.createQueryBuilder.mockImplementation(
      (alias?: string) => newBuilder(Showtime, alias),
    );
    mockManager.createQueryBuilder.mockImplementation(
      (entity?: unknown, alias?: unknown) => newBuilder(entity, alias),
    );
    // Input-dependent: one view per requested id, in the requested order.
    mockReservationService.findViews.mockImplementation(viewsFor);

    service = await buildService();
    logging = spyOnAllLogging();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('constructor', () => {
    it.each(['Mars/Olympus_Mons', 'not a zone', '+02:00', 'GMT+5', 'CET'])(
      'should fail to build when APP_TIMEZONE is %p',
      async (value) => {
        config.APP_TIMEZONE = value;

        await expect(buildService()).rejects.toThrow(/APP_TIMEZONE/);
      },
    );

    it('should default APP_TIMEZONE to UTC', async () => {
      await service.findReservations({ from: '2027-01-10' });

      const query = found(withTerminal('getManyAndCount')[0]);
      expect(namedParams(query).tz).toBe('UTC');
    });

    it('should treat an empty APP_TIMEZONE as unset and use UTC', async () => {
      config.APP_TIMEZONE = '';
      const configured = await buildService();

      await configured.findReservations({ from: '2027-01-10' });

      const query = found(withTerminal('getManyAndCount')[0]);
      expect(namedParams(query).tz).toBe('UTC');
    });
  });

  describe('date range validation', () => {
    type RangeRun = (from?: string, to?: string) => Promise<unknown>;
    const METHODS: [string, RangeRun][] = [
      [
        'findReservations',
        (from, to) => service.findReservations({ from, to }),
      ],
      [
        'showtimeReport',
        (from, to) =>
          service.showtimeReport({ from, to } as ReportRangeQueryDto),
      ],
      [
        'revenueReport',
        (from, to) =>
          service.revenueReport({
            from,
            to,
            groupBy: 'day',
          } as RevenueReportQueryDto),
      ],
    ];

    describe.each(METHODS)('%s', (_name, run) => {
      it("should reject from after to with 400 'from must not be after to' before any query", async () => {
        await expectBadRequest(
          run('2027-01-10', '2027-01-09'),
          REVERSED_MESSAGE,
        );
      });

      it.each([
        ['367 days', '2027-01-01', '2028-01-02'],
        ['367 days across a leap day', '2027-03-01', '2028-03-01'],
        ['367 days in a leap year', '2028-01-01', '2029-01-01'],
      ])(
        "should reject a span of %s with 400 'Date range must be at most 366 days' before any query",
        async (_label, from, to) => {
          await expectBadRequest(run(from, to), RANGE_MESSAGE);
        },
      );

      it.each([
        ['a single day', '2027-01-10', '2027-01-10'],
        ['exactly 366 days', '2027-01-01', '2028-01-01'],
        ['366 days across a leap day', '2027-03-01', '2028-02-29'],
        ['a whole leap year', '2028-01-01', '2028-12-31'],
      ])(
        'should accept %s and bind from and to as query parameters',
        async (_label, from, to) => {
          await run(from, to);

          const query = found(builders.find((b) => b.terminals.length > 0));
          expect(namedParams(query)).toMatchObject({ from, to });
        },
      );

      it.each([
        ['from', '2027-02-30', '2027-03-10', 'from'],
        ['from', '2027-1-1', '2027-03-10', 'from'],
        ['to', '2027-01-01', '2027-13-01', 'to'],
        ['to', '2027-01-01', '2027-02-29', 'to'],
      ])(
        "should reject an invalid %s with 400 '<field> must be a valid YYYY-MM-DD date' (%p..%p)",
        async (_label, from, to, field) => {
          await expectBadRequest(
            run(from, to),
            `${field} must be a valid YYYY-MM-DD date`,
          );
        },
      );
    });
  });

  describe('findReservations', () => {
    const listQuery = () => found(withTerminal('getManyAndCount')[0]);

    const FILTER_PATTERN = /startsat|showtimeid|userid|status/i;

    it('should query reservation r inner-joined to its showtime s, selecting only r.id', async () => {
      await service.findReservations({ from: '2027-01-10' });

      const query = listQuery();
      expect(query.root).toEqual({ entity: Reservation, alias: 'r' });
      expect(innerJoinAliases(query)).toContain('s');
      expect(selectedExprs(query)).toEqual(['r.id']);
    });

    it('should replace the default r selection with only r.id', async () => {
      await service.findReservations({});

      expect(selectedExprs(listQuery())).not.toContain('r');
      expect(selectedExprs(listQuery())).toEqual(['r.id']);
    });

    it('should add no filter when none is given', async () => {
      await service.findReservations({});

      const filters = wheres(listQuery()).filter((w) => FILTER_PATTERN.test(w));
      expect(filters).toEqual([]);
    });

    it('should bound startsAt from below at local midnight of from in :tz when only from is given', async () => {
      await service.findReservations({ from: '2027-01-10' });

      const query = listQuery();
      expect(wheres(query)).toEqual([ws(LOWER_BOUND)]);
      expect(namedParams(query)).toMatchObject({
        from: '2027-01-10',
        tz: 'UTC',
      });
    });

    it('should bound startsAt from above at local midnight after to in :tz when only to is given', async () => {
      await service.findReservations({ to: '2027-01-12' });

      const query = listQuery();
      expect(wheres(query)).toEqual([ws(UPPER_BOUND)]);
      expect(namedParams(query)).toMatchObject({
        to: '2027-01-12',
        tz: 'UTC',
      });
    });

    it('should bind the configured APP_TIMEZONE as :tz', async () => {
      config.APP_TIMEZONE = 'Europe/Madrid';
      const configured = await buildService();

      await configured.findReservations({
        from: '2027-03-28',
        to: '2027-03-28',
      });

      const query = listQuery();
      expect(wheres(query)).toEqual(
        expect.arrayContaining([ws(LOWER_BOUND), ws(UPPER_BOUND)]),
      );
      expect(namedParams(query)).toMatchObject({
        from: '2027-03-28',
        to: '2027-03-28',
        tz: 'Europe/Madrid',
      });
    });

    it('should filter by showtimeId as a bound parameter when given', async () => {
      await service.findReservations({ showtimeId: 7 });

      const query = listQuery();
      expect(wheres(query)).toEqual(['r."showtimeId" = :showtimeId']);
      expect(namedParams(query).showtimeId).toBe(7);
    });

    it('should filter by userId as a bound parameter when given', async () => {
      await service.findReservations({ userId: 9 });

      const query = listQuery();
      expect(wheres(query)).toEqual(['r."userId" = :userId']);
      expect(namedParams(query).userId).toBe(9);
    });

    it('should filter by status as a bound parameter when given', async () => {
      await service.findReservations({ status: ReservationStatus.CANCELLED });

      const query = listQuery();
      expect(wheres(query)).toEqual(['r.status = :status']);
      expect(namedParams(query).status).toBe(ReservationStatus.CANCELLED);
      expect(lc(sqlText(query))).not.toContain("'cancelled'");
    });

    it('should combine every filter when all are given', async () => {
      await service.findReservations({
        from: '2027-01-10',
        to: '2027-01-12',
        showtimeId: 7,
        userId: 9,
        status: ReservationStatus.CONFIRMED,
      });

      const query = listQuery();
      expect([...wheres(query)].sort()).toEqual(
        [
          ws(LOWER_BOUND),
          ws(UPPER_BOUND),
          'r."showtimeId" = :showtimeId',
          'r."userId" = :userId',
          'r.status = :status',
        ].sort(),
      );
      expect(namedParams(query)).toMatchObject({
        from: '2027-01-10',
        to: '2027-01-12',
        showtimeId: 7,
        userId: 9,
        status: ReservationStatus.CONFIRMED,
        tz: 'UTC',
      });
    });

    it('should order by createdAt descending, then id descending', async () => {
      await service.findReservations({});

      expect(orderOf(listQuery())).toEqual([
        ['r.createdat', 'DESC'],
        ['r.id', 'DESC'],
      ]);
    });

    it('should keep createdAt DESC as the primary sort in the final query', async () => {
      await service.findReservations({ status: ReservationStatus.CONFIRMED });

      expect(orderOf(listQuery())[0]).toEqual(['r.createdat', 'DESC']);
    });

    // skip/take with a join and an id-only select makes TypeORM wrap the
    // query in a DISTINCT subquery that Postgres rejects, so the page must
    // use offset/limit.
    const expectNoSkipTake = (query: Builder) => {
      expect(callsOf(query, 'skip', 'take')).toEqual([]);
    };

    it('should default to page 1 and limit 20 (offset 0, limit 20)', async () => {
      const result = await service.findReservations({});

      const query = listQuery();
      expect(argOf(query, 'offset')).toBe(0);
      expect(argOf(query, 'limit')).toBe(20);
      expect(result).toMatchObject({ page: 1, limit: 20 });
    });

    it('should page with offset (page - 1) * limit and limit', async () => {
      const result = await service.findReservations({ page: 3, limit: 25 });

      const query = listQuery();
      expect(argOf(query, 'offset')).toBe(50);
      expect(argOf(query, 'limit')).toBe(25);
      expect(result).toMatchObject({ page: 3, limit: 25 });
    });

    it('should accept the maximum page 10000 and limit 100', async () => {
      await service.findReservations({ page: 10000, limit: 100 });

      const query = listQuery();
      expect(argOf(query, 'offset')).toBe(999900);
      expect(argOf(query, 'limit')).toBe(100);
    });

    it('should accept the minimum limit 1', async () => {
      await service.findReservations({ page: 2, limit: 1 });

      const query = listQuery();
      expect(argOf(query, 'offset')).toBe(1);
      expect(argOf(query, 'limit')).toBe(1);
    });

    it('should page with offset/limit and never call skip or take', async () => {
      await service.findReservations({ page: 3, limit: 25 });

      expectNoSkipTake(listQuery());
    });

    it('should not call skip or take with the default page either', async () => {
      await service.findReservations({});

      expectNoSkipTake(listQuery());
    });

    it('should pass the page ids to findViews in order and return { items, total, page, limit }', async () => {
      pageIds = [5, 3, 9];
      pageTotal = 42;

      const result = await service.findReservations({ page: 2, limit: 3 });

      expect(mockReservationService.findViews).toHaveBeenCalledWith([5, 3, 9]);
      expect(result).toEqual({
        items: [view(5), view(3), view(9)],
        total: 42,
        page: 2,
        limit: 3,
      });
    });

    it('should return items [] with the real total for a page past the end', async () => {
      pageIds = [];
      pageTotal = 12;

      const result = await service.findReservations({ page: 5 });

      expect(result).toEqual({ items: [], total: 12, page: 5, limit: 20 });
    });

    it('should return items [] and total 0 when nothing matches', async () => {
      const result = await service.findReservations({});

      expect(result).toEqual({ items: [], total: 0, page: 1, limit: 20 });
    });

    describe('for callers that skip the validation pipe', () => {
      const BAD_IDS: unknown[] = [0, -1, 1.5, 2147483648, '7', NaN, null];

      it.each(BAD_IDS)(
        "should reject showtimeId %p with 400 'showtimeId must be an integer from 1 to 2147483647' before any query",
        async (showtimeId) => {
          await expectBadRequest(
            service.findReservations({
              showtimeId,
            } as unknown as FindAdminReservationsQueryDto),
            'showtimeId must be an integer from 1 to 2147483647',
          );
        },
      );

      it.each(BAD_IDS)(
        "should reject userId %p with 400 'userId must be an integer from 1 to 2147483647' before any query",
        async (userId) => {
          await expectBadRequest(
            service.findReservations({
              userId,
            } as unknown as FindAdminReservationsQueryDto),
            'userId must be an integer from 1 to 2147483647',
          );
        },
      );

      it('should accept showtimeId and userId 2147483647', async () => {
        await service.findReservations({
          showtimeId: 2147483647,
          userId: 2147483647,
        });

        expect(namedParams(listQuery())).toMatchObject({
          showtimeId: 2147483647,
          userId: 2147483647,
        });
      });

      it.each(['pending', 'CONFIRMED', '', null])(
        "should reject status %p with 400 'status must be one of: confirmed, cancelled' before any query",
        async (status) => {
          await expectBadRequest(
            service.findReservations({
              status,
            } as unknown as FindAdminReservationsQueryDto),
            STATUS_MESSAGE,
          );
        },
      );

      it.each([0, -1, 1.5, 10001, '2', NaN, null])(
        "should reject page %p with 400 'page must be an integer from 1 to 10000' before any query",
        async (page) => {
          await expectBadRequest(
            service.findReservations({
              page,
            } as unknown as FindAdminReservationsQueryDto),
            PAGE_MESSAGE,
          );
        },
      );

      it.each([0, -1, 2.5, 101, '20', NaN, null])(
        "should reject limit %p with 400 'limit must be an integer from 1 to 100' before any query",
        async (limit) => {
          await expectBadRequest(
            service.findReservations({
              limit,
            } as unknown as FindAdminReservationsQueryDto),
            LIMIT_MESSAGE,
          );
        },
      );
    });

    it("should map a DB failure to 500 'Failed to read report' without logging parameters or loading views", async () => {
      qbFailure = queryFailed();

      await expectReportFailure(
        service.findReservations({ showtimeId: 7, from: '2027-01-10' }),
      );
      expect(mockReservationService.findViews).not.toHaveBeenCalled();
    });

    it('should pass an HTTP error from findViews through unchanged', async () => {
      pageIds = [5];
      pageTotal = 1;
      mockReservationService.findViews.mockRejectedValue(
        new InternalServerErrorException('Failed to read reservation'),
      );

      const result = service.findReservations({});

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(result).rejects.toMatchObject({
        message: 'Failed to read reservation',
      });
    });
  });

  describe('showtimeReport', () => {
    const rowsQuery = () => found(withTerminal('getRawMany')[0]);
    const countQuery = () => found(withTerminal('getCount')[0]);

    const RAW_SHOWTIME: Row = {
      showtimeId: '10',
      startsAt: new Date('2027-01-10T18:00:00Z'),
      endsAt: new Date('2027-01-10T20:15:00Z'),
      price: '12.50',
      movieId: '1',
      movieTitle: 'Arrival',
      auditoriumId: '3',
      auditoriumName: 'Hall 1',
      capacity: '50',
      seatsSold: '12',
      occupancyPercent: '24.00',
      revenue: '150.00',
    };

    it('should query showtime s inner-joined to its movie m and auditorium a', async () => {
      await service.showtimeReport(rangeQuery());

      const query = rowsQuery();
      expect(query.root).toEqual({ entity: Showtime, alias: 's' });
      expect(innerJoinAliases(query)).toEqual(
        expect.arrayContaining(['m', 'a']),
      );
    });

    it('should restrict to showtimes in the range, with from, to and :tz bound', async () => {
      await service.showtimeReport(
        rangeQuery({ from: '2027-01-10', to: '2027-01-12' }),
      );

      const query = rowsQuery();
      expect(wheres(query)).toEqual(
        expect.arrayContaining([ws(LOWER_BOUND), ws(UPPER_BOUND)]),
      );
      expect(namedParams(query)).toMatchObject({
        from: '2027-01-10',
        to: '2027-01-12',
        tz: 'UTC',
      });
    });

    it('should bind the configured APP_TIMEZONE as :tz', async () => {
      config.APP_TIMEZONE = 'America/New_York';
      const configured = await buildService();

      await configured.showtimeReport(rangeQuery());

      expect(namedParams(rowsQuery()).tz).toBe('America/New_York');
    });

    it('should select the capacity as the count of the auditorium seats', async () => {
      await service.showtimeReport(rangeQuery());

      expect(selectedExprs(rowsQuery())).toContain(ws(CAPACITY_EXPR));
    });

    it('should select seatsSold as the count of active reservation seats', async () => {
      await service.showtimeReport(rangeQuery());

      expect(selectedExprs(rowsQuery())).toContain(ws(SHOWTIME_SEATS_EXPR));
    });

    it('should select revenue as the uncapped sum of confirmed totals, 0.00 when none', async () => {
      await service.showtimeReport(rangeQuery());

      expect(selectedExprs(rowsQuery())).toContain(ws(SHOWTIME_REVENUE_EXPR));
    });

    it('should not cap the revenue precision with numeric(12,2) or numeric(14,2)', async () => {
      await service.showtimeReport(rangeQuery());

      const revenue = selectedExprs(rowsQuery()).filter((e) =>
        e.includes('"totalPrice"'),
      );
      expect(revenue.length).toBeGreaterThan(0);
      for (const expr of revenue) {
        expect(expr).not.toMatch(CAPPED_NUMERIC);
      }
    });

    it('should select occupancyPercent as 100 * active seats sold / capacity, rounded to 2 decimals, 0 for zero capacity', async () => {
      await service.showtimeReport(rangeQuery());

      expect(selectedExprs(rowsQuery())).toContainEqual(
        expect.stringMatching(OCCUPANCY_PATTERN),
      );
    });

    it("should bind 'confirmed' as :confirmed, never inline it", async () => {
      await service.showtimeReport(rangeQuery());

      const query = rowsQuery();
      expect(namedParams(query).confirmed).toBe(ReservationStatus.CONFIRMED);
      expect(lc(sqlText(query))).not.toContain("'confirmed'");
    });

    it('should order by startsAt ascending, then showtime id ascending', async () => {
      await service.showtimeReport(rangeQuery());

      expect(orderOf(rowsQuery())).toEqual([
        ['s.startsat', 'ASC'],
        ['s.id', 'ASC'],
      ]);
    });

    it('should sort primarily by startsAt, not by id alone', async () => {
      await service.showtimeReport(rangeQuery());

      expect(orderOf(rowsQuery())[0]).toEqual(['s.startsat', 'ASC']);
    });

    it('should default to offset 0 and limit 20', async () => {
      const result = await service.showtimeReport(rangeQuery());

      const query = rowsQuery();
      expect(argOf(query, 'offset')).toBe(0);
      expect(argOf(query, 'limit')).toBe(20);
      expect(result).toMatchObject({ page: 1, limit: 20 });
    });

    it('should page with offset (page - 1) * limit and limit', async () => {
      const result = await service.showtimeReport(
        rangeQuery({ page: 3, limit: 5 }),
      );

      const query = rowsQuery();
      expect(argOf(query, 'offset')).toBe(10);
      expect(argOf(query, 'limit')).toBe(5);
      expect(result).toMatchObject({ page: 3, limit: 5 });
    });

    it('should take total from getCount over the same range filters', async () => {
      showtimeRows = [RAW_SHOWTIME];
      showtimeCount = 37;

      const result = await service.showtimeReport(
        rangeQuery({ from: '2027-01-10', to: '2027-01-12' }),
      );

      expect(result.total).toBe(37);
      const query = countQuery();
      expect(wheres(query)).toEqual(
        expect.arrayContaining([ws(LOWER_BOUND), ws(UPPER_BOUND)]),
      );
      expect(namedParams(query)).toMatchObject({
        from: '2027-01-10',
        to: '2027-01-12',
        tz: 'UTC',
      });
    });

    it('should convert integer fields arriving as strings to numbers and keep money and occupancy as strings', async () => {
      showtimeRows = [RAW_SHOWTIME];
      showtimeCount = 1;

      const result = await service.showtimeReport(rangeQuery());

      expect(result.items).toEqual([
        {
          showtimeId: 10,
          startsAt: new Date('2027-01-10T18:00:00Z'),
          endsAt: new Date('2027-01-10T20:15:00Z'),
          price: '12.50',
          movie: { id: 1, title: 'Arrival' },
          auditorium: { id: 3, name: 'Hall 1' },
          capacity: 50,
          seatsSold: 12,
          occupancyPercent: '24.00',
          revenue: '150.00',
        },
      ]);
    });

    it('should convert startsAt/endsAt arriving as ISO strings to Dates', async () => {
      showtimeRows = [
        {
          ...RAW_SHOWTIME,
          startsAt: '2027-01-10T18:00:00.000Z',
          endsAt: '2027-01-10T20:15:00.000Z',
        },
      ];
      showtimeCount = 1;

      const [row] = (await service.showtimeReport(rangeQuery())).items;

      expect(row.startsAt).toBeInstanceOf(Date);
      expect(row.endsAt).toBeInstanceOf(Date);
      expect(row.startsAt.toISOString()).toBe('2027-01-10T18:00:00.000Z');
      expect(row.endsAt.toISOString()).toBe('2027-01-10T20:15:00.000Z');
    });

    it('should keep integer fields that arrive as numbers, including 0 for an empty auditorium', async () => {
      showtimeRows = [
        {
          ...RAW_SHOWTIME,
          showtimeId: 11,
          movieId: 1,
          auditoriumId: 4,
          auditoriumName: 'Hall 2',
          capacity: 0,
          seatsSold: 0,
          occupancyPercent: '0.00',
          revenue: '0.00',
        },
      ];
      showtimeCount = 1;

      const [row] = (await service.showtimeReport(rangeQuery())).items;

      expect(row).toMatchObject({
        showtimeId: 11,
        movie: { id: 1, title: 'Arrival' },
        auditorium: { id: 4, name: 'Hall 2' },
        capacity: 0,
        seatsSold: 0,
        occupancyPercent: '0.00',
        revenue: '0.00',
      });
    });

    it('should keep the rows in the order the query returns them', async () => {
      showtimeRows = [
        { ...RAW_SHOWTIME, showtimeId: '12' },
        { ...RAW_SHOWTIME, showtimeId: '10' },
        { ...RAW_SHOWTIME, showtimeId: '11' },
      ];
      showtimeCount = 3;

      const result = await service.showtimeReport(rangeQuery());

      expect(result.items.map((r) => r.showtimeId)).toEqual([12, 10, 11]);
    });

    it('should return items [] and total 0 when no showtime is in the range', async () => {
      const result = await service.showtimeReport(rangeQuery());

      expect(result).toEqual({ items: [], total: 0, page: 1, limit: 20 });
    });

    it('should return items [] with the real total for a page past the end', async () => {
      showtimeCount = 7;

      const result = await service.showtimeReport(rangeQuery({ page: 9 }));

      expect(result).toEqual({ items: [], total: 7, page: 9, limit: 20 });
    });

    it.each<[string, Partial<ReportRangeQueryDto>]>([
      ['from', { to: '2027-01-31' }],
      ['to', { from: '2027-01-01' }],
      ['from and to', {}],
    ])(
      "should reject a missing %s with 400 'from and to are required' before any query",
      async (_label, query) => {
        await expectBadRequest(
          service.showtimeReport(query as ReportRangeQueryDto),
          REQUIRED_MESSAGE,
        );
      },
    );

    it.each<[string, Partial<ReportRangeQueryDto>, string]>([
      ['page 0', { page: 0 }, PAGE_MESSAGE],
      ['limit 101', { limit: 101 }, LIMIT_MESSAGE],
    ])(
      'should reject %s with 400 before any query',
      async (_label, overrides, message) => {
        await expectBadRequest(
          service.showtimeReport(rangeQuery(overrides)),
          message,
        );
      },
    );

    it("should map a DB failure to 500 'Failed to read report' without logging parameters", async () => {
      qbFailure = queryFailed();

      await expectReportFailure(service.showtimeReport(rangeQuery()));
    });
  });

  describe('revenueReport', () => {
    const rawQueries = () => withTerminal('getRawMany', 'getRawOne');
    const groupedQuery = () => found(rawQueries().find(isGrouped));
    const totalsQuery = () => found(rawQueries().find((b) => !isGrouped(b)));

    const DAY_ROWS: Row[] = [
      { date: '2027-01-10', revenue: '10.00', reservations: 1, seatsSold: 2 },
      { date: '2027-01-12', revenue: '20.00', reservations: 2, seatsSold: 3 },
    ];
    const MOVIE_ROWS: Row[] = [
      {
        movieId: 8,
        movieTitle: 'Heat',
        revenue: '20.00',
        reservations: 2,
        seatsSold: 3,
      },
      {
        movieId: 1,
        movieTitle: 'Arrival',
        revenue: '10.00',
        reservations: 1,
        seatsSold: 2,
      },
    ];
    // Deliberately not the sum of either row set (30.00, 3, 5), so totals
    // summed in JS would show.
    const SQL_TOTALS: Row = {
      revenue: '99.99',
      reservations: 7,
      seatsSold: 11,
    };

    describe.each(['day', 'movie'] as const)('grouped by %s', (groupBy) => {
      it('should query reservation r inner-joined to its showtime s', async () => {
        await service.revenueReport(revenueQuery({ groupBy }));

        for (const query of [groupedQuery(), totalsQuery()]) {
          expect(query.root).toEqual({ entity: Reservation, alias: 'r' });
          expect(innerJoinAliases(query)).toContain('s');
        }
      });

      it("should restrict rows and totals to confirmed reservations in the range, with 'confirmed', from, to and :tz bound", async () => {
        await service.revenueReport(
          revenueQuery({ groupBy, from: '2027-01-10', to: '2027-01-12' }),
        );

        for (const query of [groupedQuery(), totalsQuery()]) {
          expect(wheres(query)).toEqual(
            expect.arrayContaining([
              'r.status = :confirmed',
              ws(LOWER_BOUND),
              ws(UPPER_BOUND),
            ]),
          );
          expect(namedParams(query)).toMatchObject({
            confirmed: ReservationStatus.CONFIRMED,
            from: '2027-01-10',
            to: '2027-01-12',
            tz: 'UTC',
          });
          expect(lc(sqlText(query))).not.toContain("'confirmed'");
        }
      });

      it('should select revenue, reservations and seatsSold per group', async () => {
        await service.revenueReport(revenueQuery({ groupBy }));

        expect(selectedExprs(groupedQuery())).toEqual(
          expect.arrayContaining([
            ws(REVENUE_EXPR),
            ws(RESERVATIONS_EXPR),
            ws(REVENUE_SEATS_EXPR),
          ]),
        );
      });

      it('should keep r.status = :confirmed in effect after adding the range filter', async () => {
        await service.revenueReport(revenueQuery({ groupBy }));

        for (const query of [groupedQuery(), totalsQuery()]) {
          expect(wheres(query)).toContain('r.status = :confirmed');
        }
      });

      it('should not cap the revenue precision with numeric(12,2) or numeric(14,2)', async () => {
        await service.revenueReport(revenueQuery({ groupBy }));

        const revenue = [groupedQuery(), totalsQuery()]
          .flatMap(selectedExprs)
          .filter((e) => e.includes('"totalPrice"'));
        expect(revenue.length).toBeGreaterThan(0);
        for (const expr of revenue) {
          expect(expr).not.toMatch(CAPPED_NUMERIC);
        }
      });

      it('should replace the default r selection with only the aggregates', async () => {
        await service.revenueReport(revenueQuery({ groupBy }));

        expect([...selectedExprs(totalsQuery())].sort()).toEqual(
          [
            ws(TOTAL_REVENUE_EXPR),
            ws(RESERVATIONS_EXPR),
            ws(REVENUE_SEATS_EXPR),
          ].sort(),
        );
        // A bare alias (r, s, m) would select every entity column, which
        // GROUP BY rejects (42803).
        const bareAliases = selectedExprs(groupedQuery()).filter((e) =>
          /^"?\w+"?$/.test(e),
        );
        expect(bareAliases).toEqual([]);
      });

      it('should compute the totals in one ungrouped query with COALESCE to 0.00', async () => {
        await service.revenueReport(revenueQuery({ groupBy }));

        const exprs = selectedExprs(totalsQuery());
        expect(exprs).toContain(ws(TOTAL_REVENUE_EXPR));
        expect(exprs).toEqual(
          expect.arrayContaining([
            ws(RESERVATIONS_EXPR),
            ws(REVENUE_SEATS_EXPR),
          ]),
        );
      });

      it('should take the totals from SQL rather than summing the rows', async () => {
        revenueRows = groupBy === 'day' ? DAY_ROWS : MOVIE_ROWS;
        revenueTotals = SQL_TOTALS;

        const result = await service.revenueReport(revenueQuery({ groupBy }));

        expect(result).toMatchObject({
          totalRevenue: '99.99',
          reservations: 7,
          seatsSold: 11,
        });
      });

      it("should return totalRevenue '0.00', zero counts and no rows when nothing was sold", async () => {
        const result = await service.revenueReport(
          revenueQuery({ groupBy, from: '2027-02-01', to: '2027-02-28' }),
        );

        expect(result).toEqual({
          from: '2027-02-01',
          to: '2027-02-28',
          groupBy,
          totalRevenue: '0.00',
          reservations: 0,
          seatsSold: 0,
          rows: [],
        });
      });

      it("should map a DB failure to 500 'Failed to read report' without logging parameters", async () => {
        qbFailure = queryFailed();

        await expectReportFailure(
          service.revenueReport(revenueQuery({ groupBy })),
        );
      });
    });

    describe('by day', () => {
      it("should select the showtime's local date in :tz as date", async () => {
        await service.revenueReport(revenueQuery({ groupBy: 'day' }));

        const date = selections(groupedQuery()).find(
          ({ alias }) => alias === 'date',
        );
        expect(ws(found(date).expr)).toBe(ws(DAY_EXPR));
      });

      it('should group by the local date', async () => {
        await service.revenueReport(revenueQuery({ groupBy: 'day' }));

        expect([lc(DAY_EXPR), 'date']).toContain(groupByOf(groupedQuery()));
      });

      it('should order by date ascending', async () => {
        await service.revenueReport(revenueQuery({ groupBy: 'day' }));

        const order = orderOf(groupedQuery());
        expect(order).toHaveLength(1);
        expect([lc(DAY_EXPR), 'date']).toContain(order[0][0]);
        expect(order[0][1]).toBe('ASC');
      });

      it('should bind the configured APP_TIMEZONE as :tz', async () => {
        config.APP_TIMEZONE = 'Europe/Madrid';
        const configured = await buildService();

        await configured.revenueReport(revenueQuery({ groupBy: 'day' }));

        expect(namedParams(groupedQuery()).tz).toBe('Europe/Madrid');
      });

      it('should return one row per day in query order, with the SQL totals', async () => {
        revenueRows = DAY_ROWS;
        revenueTotals = SQL_TOTALS;

        const result = await service.revenueReport(
          revenueQuery({
            groupBy: 'day',
            from: '2027-01-01',
            to: '2027-01-31',
          }),
        );

        expect(result).toEqual({
          from: '2027-01-01',
          to: '2027-01-31',
          groupBy: 'day',
          totalRevenue: '99.99',
          reservations: 7,
          seatsSold: 11,
          rows: [
            {
              date: '2027-01-10',
              revenue: '10.00',
              reservations: 1,
              seatsSold: 2,
            },
            {
              date: '2027-01-12',
              revenue: '20.00',
              reservations: 2,
              seatsSold: 3,
            },
          ],
        });
      });
    });

    describe('by movie', () => {
      it('should inner-join the movie m and group by its id and title', async () => {
        await service.revenueReport(revenueQuery({ groupBy: 'movie' }));

        const query = groupedQuery();
        expect(innerJoinAliases(query)).toContain('m');
        expect(groupByOf(query)).toBe('m.id, m.title');
      });

      it('should order by revenue descending, then movie id ascending', async () => {
        await service.revenueReport(revenueQuery({ groupBy: 'movie' }));

        expect(orderOf(groupedQuery())).toEqual([
          ['sum(r.totalprice)', 'DESC'],
          ['m.id', 'ASC'],
        ]);
      });

      it('should keep SUM(totalPrice) DESC as the primary sort', async () => {
        await service.revenueReport(revenueQuery({ groupBy: 'movie' }));

        expect(orderOf(groupedQuery())[0]).toEqual([
          'sum(r.totalprice)',
          'DESC',
        ]);
      });

      it('should return one row per movie in query order, with the SQL totals', async () => {
        revenueRows = MOVIE_ROWS;
        revenueTotals = SQL_TOTALS;

        const result = await service.revenueReport(
          revenueQuery({
            groupBy: 'movie',
            from: '2027-01-01',
            to: '2027-01-31',
          }),
        );

        expect(result).toEqual({
          from: '2027-01-01',
          to: '2027-01-31',
          groupBy: 'movie',
          totalRevenue: '99.99',
          reservations: 7,
          seatsSold: 11,
          rows: [
            {
              movie: { id: 8, title: 'Heat' },
              revenue: '20.00',
              reservations: 2,
              seatsSold: 3,
            },
            {
              movie: { id: 1, title: 'Arrival' },
              revenue: '10.00',
              reservations: 1,
              seatsSold: 2,
            },
          ],
        });
      });
    });

    it.each(['week', 'DAY', 'movies', '', null, undefined])(
      "should reject groupBy %p with 400 'groupBy must be one of: day, movie' before any query",
      async (groupBy) => {
        await expectBadRequest(
          service.revenueReport({
            from: '2027-01-01',
            to: '2027-01-31',
            groupBy,
          } as unknown as RevenueReportQueryDto),
          GROUP_BY_MESSAGE,
        );
      },
    );

    it.each<[string, Partial<RevenueReportQueryDto>]>([
      ['from', { to: '2027-01-31' }],
      ['to', { from: '2027-01-01' }],
      ['from and to', {}],
    ])(
      "should reject a missing %s with 400 'from and to are required' before any query",
      async (_label, query) => {
        await expectBadRequest(
          service.revenueReport({
            groupBy: 'day',
            ...query,
          } as RevenueReportQueryDto),
          REQUIRED_MESSAGE,
        );
      },
    );
  });
});
