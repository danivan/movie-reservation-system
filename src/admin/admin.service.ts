import {
  BadRequestException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { ObjectLiteral, Repository, SelectQueryBuilder } from 'typeorm';
import { ReservationStatus } from 'src/types';
import { assertDateRange, parseTimeZone } from 'src/common/time-zone';
import { Paginated, resolvePagination } from 'src/common/pagination';
import { Reservation } from 'src/reservation/entities/reservation.entity';
import {
  ReservationService,
  ReservationView,
} from 'src/reservation/reservation.service';
import { Showtime } from 'src/showtime/entities/showtime.entity';
import { assertId } from 'src/common/assert-id';
import { FindAdminReservationsQueryDto } from './dto/find-admin-reservations-query.dto';
import { ReportRangeQueryDto } from './dto/report-range-query.dto';
import {
  REVENUE_GROUP_BY,
  RevenueGroupBy,
  RevenueReportQueryDto,
} from './dto/revenue-report-query.dto';

export interface ShowtimeReportRow {
  showtimeId: number;
  startsAt: Date;
  endsAt: Date;
  price: string;
  movie: { id: number; title: string };
  auditorium: { id: number; name: string };
  capacity: number;
  seatsSold: number;
  occupancyPercent: string;
  revenue: string;
}

export interface RevenueDayRow {
  date: string;
  revenue: string;
  reservations: number;
  seatsSold: number;
}

export interface RevenueMovieRow {
  movie: { id: number; title: string };
  revenue: string;
  reservations: number;
  seatsSold: number;
}

export type RevenueRow = RevenueDayRow | RevenueMovieRow;

export interface RevenueReport {
  from: string;
  to: string;
  groupBy: RevenueGroupBy;
  totalRevenue: string;
  reservations: number;
  seatsSold: number;
  rows: RevenueRow[];
}

// Raw rows as the driver returns them: counts may come back as strings.
interface RawShowtimeReportRow {
  showtimeId: number | string;
  startsAt: Date | string;
  endsAt: Date | string;
  price: string;
  movieId: number | string;
  movieTitle: string;
  auditoriumId: number | string;
  auditoriumName: string;
  capacity: number | string;
  seatsSold: number | string;
  occupancyPercent: string;
  revenue: string;
}

interface RawRevenueTotals {
  revenue: string;
  reservations: number | string;
  seatsSold: number | string;
}

interface RawRevenueDayRow extends RawRevenueTotals {
  date: string;
}

interface RawRevenueMovieRow extends RawRevenueTotals {
  movieId: number | string;
  movieTitle: string;
}

// Day bounds on the showtime's startsAt, as local dates in APP_TIMEZONE (same
// SQL as ShowtimeService.findAll). Dates and zone are bound parameters.
const LOWER_BOUND =
  's."startsAt" >= (CAST(:from AS timestamp) AT TIME ZONE :tz)';
const UPPER_BOUND =
  's."startsAt" < (CAST(CAST(:to AS date) + 1 AS timestamp) AT TIME ZONE :tz)';

// Per-showtime figures as correlated scalar subqueries rather than joins, so
// seats and reservation rows never fan out the showtime rows (no GROUP BY,
// and every count stays per showtime).
const CAPACITY_SQL =
  '(SELECT COUNT(*) FROM seat WHERE seat."auditoriumId" = s."auditoriumId")';
const SHOWTIME_SEATS_SOLD_SQL =
  '(SELECT COUNT(*) FROM reservation_seat rs WHERE rs."showtimeId" = s.id AND rs.active)';
const SHOWTIME_REVENUE_SQL =
  'COALESCE((SELECT SUM(r."totalPrice") FROM reservation r WHERE r."showtimeId" = s.id AND r.status = :confirmed), 0.00)::text';
// "0.00" when the auditorium has no seats or nothing has sold.
const OCCUPANCY_SQL = `COALESCE(ROUND(100.0 * ${SHOWTIME_SEATS_SOLD_SQL} / NULLIF(${CAPACITY_SQL}, 0), 2), 0)::numeric(5,2)::text`;

// Revenue aggregates over confirmed reservations. Seats are counted with a
// scalar subquery per reservation instead of a join, so the seat rows can't
// multiply SUM("totalPrice") or COUNT(r.id). A group always has a row, so
// only the ungrouped totals need COALESCE ("0.00" when nothing matches).
// No precision cap: SUM over numeric(10,2) keeps scale 2 and can't overflow.
const REVENUE_SQL = 'SUM(r."totalPrice")';
const GROUP_REVENUE_SQL = `${REVENUE_SQL}::text`;
const TOTAL_REVENUE_SQL = `COALESCE(${REVENUE_SQL}, 0.00)::text`;
const RESERVATIONS_SQL = 'COUNT(r.id)::int';
const RESERVATION_SEATS_SOLD_SQL =
  'COALESCE(SUM((SELECT COUNT(*) FROM reservation_seat rs WHERE rs."reservationId" = r.id)), 0)::int';
const DAY_SQL = `to_char((s."startsAt" AT TIME ZONE :tz)::date, 'YYYY-MM-DD')`;

// Service-level copies of the DTO rules, for callers that skip the pipe.
const assertStatus = (value: unknown): void => {
  const statuses: unknown[] = Object.values(ReservationStatus);
  if (!statuses.includes(value)) {
    throw new BadRequestException(
      `status must be one of: ${Object.values(ReservationStatus).join(', ')}`,
    );
  }
};

const assertGroupBy = (value: unknown): void => {
  const groups: readonly unknown[] = REVENUE_GROUP_BY;
  if (!groups.includes(value)) {
    throw new BadRequestException(
      `groupBy must be one of: ${REVENUE_GROUP_BY.join(', ')}`,
    );
  }
};

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);
  private readonly timeZone: string;

  constructor(
    @InjectRepository(Reservation)
    private reservationRepository: Repository<Reservation>,
    @InjectRepository(Showtime)
    private showtimeRepository: Repository<Showtime>,
    private readonly reservationService: ReservationService,
    configService: ConfigService,
  ) {
    // Validated once, so a bad value fails at startup, not per request.
    this.timeZone = parseTimeZone(configService.get<string>('APP_TIMEZONE'));
  }

  // Two steps, so a page holds exactly `limit` reservations: step 1 pages
  // over reservation ids alone (the showtime join is many-to-one, only for
  // the date filter); step 2 loads the full views for that page through
  // ReservationService, whose seat relation would otherwise fan out the
  // rows that offset/limit count. The steps aren't one snapshot: a
  // reservation cancelled in between shows as cancelled on a
  // status=confirmed page, which is acceptable for an admin listing.
  async findReservations(
    query: FindAdminReservationsQueryDto,
  ): Promise<Paginated<ReservationView>> {
    const { from, to, showtimeId, userId, status } = query;
    assertDateRange(from, to, false);
    if (showtimeId !== undefined) {
      assertId('showtimeId', showtimeId);
    }
    if (userId !== undefined) {
      assertId('userId', userId);
    }
    if (status !== undefined) {
      assertStatus(status);
    }
    const { page, limit, offset } = resolvePagination(query);

    let ids: number[];
    let total: number;
    try {
      const qb = this.reservationRepository
        .createQueryBuilder('r')
        .innerJoin('r.showtime', 's')
        .select('r.id');
      if (from !== undefined) {
        qb.andWhere(LOWER_BOUND, { from, tz: this.timeZone });
      }
      if (to !== undefined) {
        qb.andWhere(UPPER_BOUND, { to, tz: this.timeZone });
      }
      if (showtimeId !== undefined) {
        qb.andWhere('r."showtimeId" = :showtimeId', { showtimeId });
      }
      if (userId !== undefined) {
        qb.andWhere('r."userId" = :userId', { userId });
      }
      if (status !== undefined) {
        qb.andWhere('r.status = :status', { status });
      }
      const [rows, count] = await qb
        .orderBy('r.createdAt', 'DESC')
        .addOrderBy('r.id', 'DESC')
        // r -> s is many-to-one, so it can't fan out; skip/take would wrap
        // the query in a DISTINCT whose ORDER BY needs an unselected column.
        .offset(offset)
        .limit(limit)
        .getManyAndCount();
      ids = rows.map((row) => row.id);
      total = count;
    } catch (error) {
      throw this.toHttpError(error);
    }

    const items = await this.reservationService.findViews(ids);
    return { items, total, page, limit };
  }

  // One row per showtime starting in the range, ordered by start time. The
  // page comes from getRawMany with offset/limit, the total from getCount on
  // the same filters.
  async showtimeReport(
    query: ReportRangeQueryDto,
  ): Promise<Paginated<ShowtimeReportRow>> {
    const { from, to } = query;
    assertDateRange(from, to, true);
    const { page, limit, offset } = resolvePagination(query);

    let rows: RawShowtimeReportRow[];
    let total: number;
    try {
      const base = this.inRange(
        this.showtimeRepository
          .createQueryBuilder('s')
          .innerJoin('s.movie', 'm')
          .innerJoin('s.auditorium', 'a'),
        from,
        to,
      );
      total = await base.clone().getCount();
      rows = await base
        .clone()
        .select('s.id', 'showtimeId')
        .addSelect('s."startsAt"', 'startsAt')
        .addSelect('s."endsAt"', 'endsAt')
        .addSelect('s.price', 'price')
        .addSelect('m.id', 'movieId')
        .addSelect('m.title', 'movieTitle')
        .addSelect('a.id', 'auditoriumId')
        .addSelect('a.name', 'auditoriumName')
        .addSelect(`${CAPACITY_SQL}::int`, 'capacity')
        .addSelect(`${SHOWTIME_SEATS_SOLD_SQL}::int`, 'seatsSold')
        .addSelect(OCCUPANCY_SQL, 'occupancyPercent')
        .addSelect(SHOWTIME_REVENUE_SQL, 'revenue')
        .setParameter('confirmed', ReservationStatus.CONFIRMED)
        .orderBy('s.startsAt', 'ASC')
        .addOrderBy('s.id', 'ASC')
        .offset(offset)
        .limit(limit)
        .getRawMany<RawShowtimeReportRow>();
    } catch (error) {
      throw this.toHttpError(error);
    }

    // Allow-list of the raw columns. Integers become numbers; money and
    // percentages stay decimal strings.
    const items = rows.map((row): ShowtimeReportRow => ({
      showtimeId: Number(row.showtimeId),
      startsAt: new Date(row.startsAt),
      endsAt: new Date(row.endsAt),
      price: row.price,
      movie: { id: Number(row.movieId), title: row.movieTitle },
      auditorium: { id: Number(row.auditoriumId), name: row.auditoriumName },
      capacity: Number(row.capacity),
      seatsSold: Number(row.seatsSold),
      occupancyPercent: row.occupancyPercent,
      revenue: row.revenue,
    }));
    return { items, total, page, limit };
  }

  // Confirmed reservations whose showtime starts in the range: one ungrouped
  // query for the totals, one grouped by local day or by movie for the rows.
  // Only days or movies with a confirmed reservation appear.
  async revenueReport(query: RevenueReportQueryDto): Promise<RevenueReport> {
    const { from, to, groupBy } = query;
    assertDateRange(from, to, true);
    assertGroupBy(groupBy);

    let totals: RawRevenueTotals | undefined;
    let rows: RevenueRow[];
    try {
      const base = this.inRange(
        this.reservationRepository
          .createQueryBuilder('r')
          .innerJoin('r.showtime', 's')
          .where('r.status = :confirmed', {
            confirmed: ReservationStatus.CONFIRMED,
          }),
        from,
        to,
      );

      totals = await this.selectRevenueAggregates(
        base.clone(),
        TOTAL_REVENUE_SQL,
      ).getRawOne<RawRevenueTotals>();

      const grouped = this.selectRevenueAggregates(
        base.clone(),
        GROUP_REVENUE_SQL,
      );
      if (groupBy === 'day') {
        const dayRows = await grouped
          .addSelect(DAY_SQL, 'date')
          // GROUP BY / ORDER BY the output column, so :tz appears once.
          .groupBy('"date"')
          .orderBy('"date"', 'ASC')
          .getRawMany<RawRevenueDayRow>();
        rows = dayRows.map((row): RevenueDayRow => ({
          date: row.date,
          ...this.toRevenueFigures(row),
        }));
      } else {
        const movieRows = await grouped
          .innerJoin('s.movie', 'm')
          .addSelect('m.id', 'movieId')
          .addSelect('m.title', 'movieTitle')
          .groupBy('m.id')
          .addGroupBy('m.title')
          .orderBy(REVENUE_SQL, 'DESC')
          .addOrderBy('m.id', 'ASC')
          .getRawMany<RawRevenueMovieRow>();
        rows = movieRows.map((row): RevenueMovieRow => ({
          movie: { id: Number(row.movieId), title: row.movieTitle },
          ...this.toRevenueFigures(row),
        }));
      }
    } catch (error) {
      throw this.toHttpError(error);
    }

    return {
      from,
      to,
      groupBy,
      totalRevenue: totals?.revenue ?? '0.00',
      reservations: Number(totals?.reservations ?? 0),
      seatsSold: Number(totals?.seatsSold ?? 0),
      rows,
    };
  }

  // Restricts `qb` (with the showtime aliased `s`) to showtimes starting
  // within [from, to] as local dates in APP_TIMEZONE.
  private inRange<T extends ObjectLiteral>(
    qb: SelectQueryBuilder<T>,
    from: string,
    to: string,
  ): SelectQueryBuilder<T> {
    return qb
      .andWhere(LOWER_BOUND)
      .andWhere(UPPER_BOUND)
      .setParameters({ from, to, tz: this.timeZone });
  }

  // Replaces the selection (no entity columns, so GROUP BY stays valid) with
  // revenue, reservations and seatsSold.
  private selectRevenueAggregates<T extends ObjectLiteral>(
    qb: SelectQueryBuilder<T>,
    revenueSql: string,
  ): SelectQueryBuilder<T> {
    return qb
      .select(revenueSql, 'revenue')
      .addSelect(RESERVATIONS_SQL, 'reservations')
      .addSelect(RESERVATION_SEATS_SOLD_SQL, 'seatsSold');
  }

  private toRevenueFigures(
    row: RawRevenueTotals,
  ): Pick<RevenueDayRow, 'revenue' | 'reservations' | 'seatsSold'> {
    return {
      revenue: row.revenue,
      reservations: Number(row.reservations),
      seatsSold: Number(row.seatsSold),
    };
  }

  // Maps a DB failure to an HTTP error. Logs only the error's name, message
  // and stack, never TypeORM's query or parameters.
  private toHttpError(error: unknown): HttpException {
    if (error instanceof HttpException) {
      return error;
    }
    const e: Pick<Error, 'name' | 'message' | 'stack'> =
      error instanceof Error
        ? error
        : { name: 'Error', message: 'Non-Error thrown' };
    this.logger.error(
      `Failed to read report: ${e.name}: ${e.message}`,
      e.stack,
    );
    return new InternalServerErrorException('Failed to read report');
  }
}
