import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { QueryFailedError, Repository } from 'typeorm';
import { Movie } from 'src/movie/entities/movie.entity';
import { Auditorium } from 'src/auditorium/entities/auditorium.entity';
import { Seat } from 'src/auditorium/entities/seat.entity';
import { Reservation } from 'src/reservation/entities/reservation.entity';
import { ReservationSeat } from 'src/reservation/entities/reservation-seat.entity';
import {
  CreateShowtimeDto,
  MAX_PG_INTEGER,
  PRICE_PATTERN,
  STARTS_AT_PATTERN,
} from './dto/create-showtime.dto';
import { UpdateShowtimeDto } from './dto/update-showtime.dto';
import {
  DATE_PATTERN,
  FindShowtimesQueryDto,
} from './dto/find-showtimes-query.dto';
import { Showtime } from './entities/showtime.entity';

type ShowtimeAction = 'create' | 'read' | 'update' | 'remove';

// The only columns update() may write.
type ShowtimeChanges = Partial<
  Pick<Showtime, 'movieId' | 'auditoriumId' | 'startsAt' | 'endsAt' | 'price'>
>;

type DriverError = { code?: string; constraint?: string };

// A showtime in the date list: no movie (it's on the group), and only the
// auditorium's id and name.
export type ShowtimeListItem = Omit<Showtime, 'movie' | 'auditorium'> & {
  auditorium: Pick<Auditorium, 'id' | 'name'>;
};

export interface ShowtimesByMovie {
  movie: Movie;
  showtimes: ShowtimeListItem[];
}

// A seat of the showtime's auditorium and whether it can still be booked.
export interface SeatAvailability {
  id: number;
  row: number;
  number: number;
  available: boolean;
}

const DEFAULT_TIMEZONE = 'UTC';
// 'UTC' or Area/Location (e.g. America/New_York, Etc/GMT+5).
const TIMEZONE_PATTERN = /^(UTC|[A-Za-z_]+(\/[A-Za-z0-9_+-]+)+)$/;
const DEFAULT_CLEANUP_BUFFER_MIN = 15;
const MAX_CLEANUP_BUFFER_MIN = 120;

// FK constraint names from the Showtime migration, to tell which referenced
// row went missing on a 23503.
const MOVIE_FK = 'FK_1af27f8171269552599f8e18ff1';
const AUDITORIUM_FK = 'FK_fc3a4f165818327d11f12f9573d';

const driverErrorOf = (error: unknown): DriverError | undefined =>
  error instanceof QueryFailedError
    ? (error.driverError as DriverError | undefined)
    : undefined;

// Service-level copies of the DTO rules, for callers that skip the pipe.
const assertId = (field: string, value: unknown): void => {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_PG_INTEGER
  ) {
    throw new BadRequestException(
      `${field} must be an integer from 1 to ${MAX_PG_INTEGER}`,
    );
  }
};

const parseStartsAt = (value: unknown): Date => {
  if (typeof value !== 'string' || !STARTS_AT_PATTERN.test(value)) {
    throw new BadRequestException(
      'startsAt must be an ISO 8601 date-time with an explicit UTC offset',
    );
  }
  const startsAt = new Date(value);
  if (Number.isNaN(startsAt.getTime())) {
    throw new BadRequestException(
      'startsAt must be an ISO 8601 date-time with an explicit UTC offset',
    );
  }
  return startsAt;
};

const assertFuture = (startsAt: Date): void => {
  if (startsAt.getTime() <= Date.now()) {
    throw new BadRequestException('startsAt must be in the future');
  }
};

const assertPrice = (value: unknown): void => {
  if (typeof value !== 'string' || !PRICE_PATTERN.test(value)) {
    throw new BadRequestException(
      'price must be a decimal string with at most 2 decimals',
    );
  }
};

// YYYY-MM-DD and a real calendar date (no 2030-02-30).
const assertDate = (value: unknown): void => {
  const valid =
    typeof value === 'string' &&
    DATE_PATTERN.test(value) &&
    !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
  if (!valid) {
    throw new BadRequestException('date must be a valid YYYY-MM-DD date');
  }
};

@Injectable()
export class ShowtimeService {
  private readonly logger = new Logger(ShowtimeService.name);
  private readonly timeZone: string;
  private readonly cleanupBufferMin: number;

  constructor(
    @InjectRepository(Showtime)
    private showtimeRepository: Repository<Showtime>,
    @InjectRepository(Movie)
    private movieRepository: Repository<Movie>,
    @InjectRepository(Auditorium)
    private auditoriumRepository: Repository<Auditorium>,
    configService: ConfigService,
  ) {
    // Validated once, so a bad value fails at startup, not per request.
    this.timeZone = ShowtimeService.parseTimeZone(
      configService.get<string>('APP_TIMEZONE'),
    );
    this.cleanupBufferMin = ShowtimeService.parseCleanupBuffer(
      configService.get<string>('CLEANUP_BUFFER_MIN'),
    );
  }

  // 'UTC' or an IANA Area/Location name. It goes to Postgres as a bound
  // parameter, so a name must also mean the same there: offset strings such
  // as "+02:00" or "GMT+5" are rejected, because Postgres reads them with the
  // POSIX (inverted) sign, and so are abbreviations such as "CET" or "EST",
  // which Postgres may resolve as fixed offsets but ICU as DST zones.
  private static parseTimeZone(raw: string | undefined): string {
    if (raw === undefined || raw === '') {
      return DEFAULT_TIMEZONE;
    }
    let valid = TIMEZONE_PATTERN.test(raw);
    if (valid) {
      try {
        new Intl.DateTimeFormat(undefined, { timeZone: raw });
      } catch {
        valid = false;
      }
    }
    if (!valid) {
      throw new Error('APP_TIMEZONE must be a valid IANA time zone name');
    }
    return raw;
  }

  private static parseCleanupBuffer(raw: string | undefined): number {
    if (raw === undefined || raw === '') {
      return DEFAULT_CLEANUP_BUFFER_MIN;
    }
    const minutes = Number(raw);
    if (!/^\d{1,3}$/.test(raw) || minutes > MAX_CLEANUP_BUFFER_MIN) {
      throw new Error(
        `CLEANUP_BUFFER_MIN must be an integer from 0 to ${MAX_CLEANUP_BUFFER_MIN}`,
      );
    }
    return minutes;
  }

  // Checks, in order: startsAt in the future, the movie, the auditorium.
  // The exclusion constraint rejects an overlap atomically (23P01 -> 409).
  async create(dto: CreateShowtimeDto): Promise<Showtime> {
    const { movieId, auditoriumId, price } = dto;
    assertId('movieId', movieId);
    assertId('auditoriumId', auditoriumId);
    assertPrice(price);
    const startsAt = parseStartsAt(dto.startsAt);
    assertFuture(startsAt);

    const movie = await this.findMovie(movieId);
    await this.assertAuditoriumExists(auditoriumId);
    const endsAt = this.computeEndsAt(startsAt, movie);

    let saved: Showtime;
    try {
      saved = await this.showtimeRepository.save(
        this.showtimeRepository.create({
          movieId,
          auditoriumId,
          startsAt,
          endsAt,
          price,
        }),
      );
    } catch (error) {
      throw this.toHttpError(error, 'create', { movieId, auditoriumId });
    }

    // Reloaded like GET and PATCH: normalised price, with relations.
    return this.findOne(saved.id);
  }

  // The day's showtimes, grouped by movie. Day bounds are computed in SQL
  // from the configured timezone, with date and zone as bound parameters.
  async findAll(query: FindShowtimesQueryDto): Promise<ShowtimesByMovie[]> {
    const { date, movieId } = query;
    assertDate(date);
    if (movieId !== undefined) {
      assertId('movieId', movieId);
    }

    let showtimes: Showtime[];
    try {
      const qb = this.showtimeRepository
        .createQueryBuilder('showtime')
        .innerJoinAndSelect('showtime.movie', 'movie')
        // Only the auditorium's id and name, not its layout.
        .innerJoin('showtime.auditorium', 'auditorium')
        .addSelect(['auditorium.id', 'auditorium.name'])
        .where(
          'showtime.startsAt >= (CAST(:date AS timestamp) AT TIME ZONE :tz)',
        )
        .andWhere(
          'showtime.startsAt < (CAST(CAST(:date AS date) + 1 AS timestamp) AT TIME ZONE :tz)',
        )
        .setParameters({ date, tz: this.timeZone });
      if (movieId !== undefined) {
        qb.andWhere('showtime.movieId = :movieId', { movieId });
      }
      showtimes = await qb
        .orderBy('movie.title', 'ASC')
        .addOrderBy('movie.id', 'ASC')
        .addOrderBy('showtime.startsAt', 'ASC')
        .addOrderBy('showtime.id', 'ASC')
        .getMany();
    } catch (error) {
      throw this.toHttpError(error, 'read');
    }

    return this.groupByMovie(showtimes);
  }

  // With its movie and auditorium.
  async findOne(id: number): Promise<Showtime> {
    let showtime: Showtime | null;
    try {
      showtime = await this.showtimeRepository.findOne({
        where: { id },
        relations: { movie: true, auditorium: true },
      });
    } catch (error) {
      throw this.toHttpError(error, 'read');
    }
    if (!showtime) {
      throw new NotFoundException(`Showtime with ID ${id} not found`);
    }
    return showtime;
  }

  async update(id: number, dto: UpdateShowtimeDto): Promise<Showtime> {
    const { movieId, auditoriumId, price } = dto;
    if (
      movieId === undefined &&
      auditoriumId === undefined &&
      dto.startsAt === undefined &&
      price === undefined
    ) {
      throw new BadRequestException('No fields to update');
    }
    if (movieId !== undefined) {
      assertId('movieId', movieId);
    }
    if (auditoriumId !== undefined) {
      assertId('auditoriumId', auditoriumId);
    }
    if (price !== undefined) {
      assertPrice(price);
    }
    const newStartsAt =
      dto.startsAt === undefined ? undefined : parseStartsAt(dto.startsAt);

    // One transaction that first locks the showtime FOR UPDATE. That
    // conflicts with a booking's FOR SHARE, so a booking either commits
    // before the reservation check below or waits for this change. READ
    // COMMITTED is pinned: after waiting on the lock, the check must see a
    // booking committed meanwhile. Under REPEATABLE READ the locked row
    // would fail with 40001 (a 500) instead.
    let refs: { movieId: number; auditoriumId: number } | undefined;
    try {
      await this.showtimeRepository.manager.transaction(
        'READ COMMITTED',
        async (manager) => {
          const showtimes = manager.getRepository(Showtime);
          const movies = manager.getRepository(Movie);
          const auditoriums = manager.getRepository(Auditorium);
          const reservations = manager.getRepository(Reservation);

          const showtime = await showtimes.findOne({
            where: { id },
            lock: { mode: 'pessimistic_write' },
          });
          if (!showtime) {
            throw new NotFoundException(`Showtime with ID ${id} not found`);
          }
          this.assertNotStarted(showtime);
          if (newStartsAt !== undefined) {
            assertFuture(newStartsAt);
          }

          const targetMovieId = movieId ?? showtime.movieId;
          const targetAuditoriumId = auditoriumId ?? showtime.auditoriumId;
          const startsAt = newStartsAt ?? showtime.startsAt;
          const movieChanged = targetMovieId !== showtime.movieId;
          const auditoriumChanged =
            targetAuditoriumId !== showtime.auditoriumId;
          const startsAtChanged =
            startsAt.getTime() !== showtime.startsAt.getTime();

          // Reservations, active or cancelled, are for this movie, room and
          // time: moving the showtime would rewrite that history (and leave
          // its seat rows pointing at another auditorium). A price-only
          // change is fine: each reserved seat keeps its booked price.
          if (movieChanged || auditoriumChanged || startsAtChanged) {
            if (await reservations.existsBy({ showtimeId: id })) {
              throw new ConflictException('Showtime has reservations');
            }
          }

          const changes: ShowtimeChanges = {};
          if (movieChanged || startsAtChanged) {
            // The movie is re-validated only when it changes; otherwise
            // it's loaded just for its duration.
            const movie = await this.findMovie(targetMovieId, movies);
            if (movieChanged) {
              changes.movieId = targetMovieId;
            }
            if (startsAtChanged) {
              changes.startsAt = startsAt;
            }
            changes.endsAt = this.computeEndsAt(startsAt, movie);
          }
          if (auditoriumChanged) {
            await this.assertAuditoriumExists(targetAuditoriumId, auditoriums);
            changes.auditoriumId = targetAuditoriumId;
          }
          if (price !== undefined) {
            changes.price = price;
          }

          // Nothing differs from the stored row (e.g. the same values
          // resent).
          if (Object.keys(changes).length > 0) {
            refs = { movieId: targetMovieId, auditoriumId: targetAuditoriumId };
            await showtimes.update(id, changes);
          }
        },
      );
    } catch (error) {
      throw this.toHttpError(error, 'update', refs);
    }

    return this.findOne(id);
  }

  // Every seat of the showtime's auditorium, ordered by row then number. A
  // seat is available when no active reservation_seat row exists for it and
  // this showtime (LEFT JOIN). ReservationSeat is read through the manager,
  // so ShowtimeModule doesn't depend on ReservationModule.
  async findSeats(id: number): Promise<SeatAvailability[]> {
    const showtime = await this.findExisting(id);

    let rows: SeatAvailability[];
    try {
      rows = await this.showtimeRepository.manager
        .createQueryBuilder(Seat, 'seat')
        .leftJoin(
          ReservationSeat,
          'reservationSeat',
          'reservationSeat.seatId = seat.id AND reservationSeat.showtimeId = :showtimeId AND reservationSeat.active',
          { showtimeId: id },
        )
        .select('seat.id', 'id')
        .addSelect('seat.row', 'row')
        .addSelect('seat.number', 'number')
        .addSelect('reservationSeat.id IS NULL', 'available')
        .where('seat.auditoriumId = :auditoriumId', {
          auditoriumId: showtime.auditoriumId,
        })
        .orderBy('seat.row', 'ASC')
        .addOrderBy('seat.number', 'ASC')
        .getRawMany<SeatAvailability>();
    } catch (error) {
      throw this.toHttpError(error, 'read');
    }

    // Allow-list of the raw columns.
    return rows.map((seat) => ({
      id: seat.id,
      row: seat.row,
      number: seat.number,
      available: seat.available === true,
    }));
  }

  // Past (and running) showtimes are kept as history for reports.
  async remove(id: number): Promise<void> {
    const showtime = await this.findExisting(id);
    this.assertNotStarted(showtime);

    try {
      await this.showtimeRepository.delete(id);
    } catch (error) {
      throw this.toHttpError(error, 'remove');
    }
  }

  // The DB doesn't constrain durationMinutes, so a row written past the DTO
  // could make endsAt <= startsAt and fail the CHECK as a 500.
  private computeEndsAt(startsAt: Date, movie: Movie): Date {
    const { durationMinutes } = movie;
    if (!Number.isInteger(durationMinutes) || durationMinutes < 1) {
      throw new ConflictException(
        `Movie with ID ${movie.id} has an invalid duration`,
      );
    }
    return new Date(
      startsAt.getTime() + (durationMinutes + this.cleanupBufferMin) * 60_000,
    );
  }

  private assertNotStarted(showtime: Showtime): void {
    if (showtime.startsAt.getTime() <= Date.now()) {
      throw new ConflictException('Showtime has already started');
    }
  }

  // Rows arrive ordered by movie, so each movie's showtimes are contiguous.
  // The movie moves to the group. The auditorium becomes a plain { id, name }:
  // as a partially loaded entity its `capacity` getter would serialize null.
  private groupByMovie(showtimes: Showtime[]): ShowtimesByMovie[] {
    const groups: ShowtimesByMovie[] = [];
    for (const showtime of showtimes) {
      const { movie, auditorium, ...rest } = showtime;
      if (!movie || !auditorium) {
        continue;
      }
      const last = groups[groups.length - 1];
      const item: ShowtimeListItem = {
        ...rest,
        auditorium: { id: auditorium.id, name: auditorium.name },
      };
      if (last && last.movie.id === movie.id) {
        last.showtimes.push(item);
      } else {
        groups.push({ movie, showtimes: [item] });
      }
    }
    return groups;
  }

  // The showtime without its relations.
  private async findExisting(id: number): Promise<Showtime> {
    let showtime: Showtime | null;
    try {
      showtime = await this.showtimeRepository.findOneBy({ id });
    } catch (error) {
      throw this.toHttpError(error, 'read');
    }
    if (!showtime) {
      throw new NotFoundException(`Showtime with ID ${id} not found`);
    }
    return showtime;
  }

  // `movies` is the transaction's repository when called from update().
  private async findMovie(
    id: number,
    movies: Repository<Movie> = this.movieRepository,
  ): Promise<Movie> {
    let movie: Movie | null;
    try {
      movie = await movies.findOneBy({ id });
    } catch (error) {
      throw this.toHttpError(error, 'read');
    }
    if (!movie) {
      throw new NotFoundException(`Movie with ID ${id} not found`);
    }
    return movie;
  }

  // Existence check without loading the seats. `auditoriums` is the
  // transaction's repository when called from update().
  private async assertAuditoriumExists(
    id: number,
    auditoriums: Repository<Auditorium> = this.auditoriumRepository,
  ): Promise<void> {
    let exists: boolean;
    try {
      exists = await auditoriums.existsBy({ id });
    } catch (error) {
      throw this.toHttpError(error, 'read');
    }
    if (!exists) {
      throw new NotFoundException(`Auditorium with ID ${id} not found`);
    }
  }

  // Maps a DB failure to an HTTP error. Logs only the error's name, message
  // and stack, never TypeORM's query or parameters.
  // - 23P01 (exclusion violation): the auditorium is taken at that time.
  // - 23503 on remove: reservations (active or cancelled) reference the
  //   showtime (ON DELETE RESTRICT).
  // - 23503 (FK violation on write): the movie or auditorium was deleted
  //   after it was checked; the constraint name says which.
  // - 23514 (check violation): endsAt <= startsAt, e.g. the movie's duration
  //   changed to an invalid value after it was read.
  private toHttpError(
    error: unknown,
    action: ShowtimeAction,
    refs?: { movieId: number; auditoriumId: number },
  ): HttpException {
    if (error instanceof HttpException) {
      return error;
    }
    const driverError = driverErrorOf(error);
    if (driverError?.code === '23P01') {
      return new ConflictException(
        'Auditorium is already booked for an overlapping showtime',
      );
    }
    if (driverError?.code === '23514') {
      return new ConflictException('Showtime must end after it starts');
    }
    if (driverError?.code === '23503' && action === 'remove') {
      return new ConflictException(
        'Showtime has reservations and cannot be deleted',
      );
    }
    if (driverError?.code === '23503' && refs) {
      const { constraint } = driverError;
      if (constraint === AUDITORIUM_FK) {
        return new NotFoundException(
          `Auditorium with ID ${refs.auditoriumId} not found`,
        );
      }
      if (constraint === MOVIE_FK) {
        return new NotFoundException(`Movie with ID ${refs.movieId} not found`);
      }
      return new NotFoundException('Movie or auditorium not found');
    }

    const e: Pick<Error, 'name' | 'message' | 'stack'> =
      error instanceof Error
        ? error
        : { name: 'Error', message: 'Non-Error thrown' };
    this.logger.error(
      `Failed to ${action} showtime: ${e.name}: ${e.message}`,
      e.stack,
    );
    return new InternalServerErrorException(`Failed to ${action} showtime`);
  }
}
