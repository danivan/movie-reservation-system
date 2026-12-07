import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  FindOptionsRelations,
  FindOptionsWhere,
  In,
  QueryFailedError,
  Repository,
} from 'typeorm';
import { AuthUser, ReservationStatus } from 'src/types';
import { Movie } from 'src/movie/entities/movie.entity';
import { Auditorium } from 'src/auditorium/entities/auditorium.entity';
import { Seat } from 'src/auditorium/entities/seat.entity';
import { Showtime } from 'src/showtime/entities/showtime.entity';
import { assertId } from 'src/common/assert-id';
import {
  CreateReservationDto,
  MAX_SEATS_PER_RESERVATION,
} from './dto/create-reservation.dto';
import { Reservation } from './entities/reservation.entity';
import { ReservationSeat } from './entities/reservation-seat.entity';

type ReservationAction = 'create' | 'read' | 'cancel';

export interface ReservationSeatView {
  id: number;
  row: number;
  number: number;
  price: string;
}

// The showtime with its movie, and only the auditorium's id and name.
export interface ReservationShowtimeView {
  id: number;
  startsAt: Date;
  endsAt: Date;
  price: string;
  movie: Movie;
  auditorium: Pick<Auditorium, 'id' | 'name'>;
}

// What every reservation route returns. The user relation is never included.
export interface ReservationView {
  id: number;
  userId: number;
  status: ReservationStatus;
  totalPrice: string;
  createdAt: Date;
  cancelledAt: Date | null;
  showtime: ReservationShowtimeView;
  seats: ReservationSeatView[];
}

export interface MyReservations {
  upcoming: ReservationView[];
  past: ReservationView[];
}

// Relations every response needs. The user is never loaded.
const VIEW_RELATIONS: FindOptionsRelations<Reservation> = {
  showtime: { movie: true, auditorium: true },
  seats: { seat: true },
};

// numeric(10,2) holds at most 99999999.99.
const MAX_TOTAL_CENTS = 9_999_999_999;
const DECIMAL_PRICE = /^(\d{1,8})(?:\.(\d{1,2}))?$/;

// reservation.userId -> user: the caller was deleted mid-booking.
const USER_FK = 'FK_529dceb01ef681127fef04d755d';

type DriverError = { code?: string; constraint?: string };

const driverErrorOf = (error: unknown): DriverError | undefined =>
  error instanceof QueryFailedError
    ? (error.driverError as DriverError | undefined)
    : undefined;

// Service-level copy of the DTO rule, for callers that skip the pipe.
const assertSeatIds = (value: unknown): void => {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > MAX_SEATS_PER_RESERVATION
  ) {
    throw new BadRequestException(
      `seatIds must be an array of 1 to ${MAX_SEATS_PER_RESERVATION} seat ids`,
    );
  }
  for (const seatId of value) {
    assertId('each value in seatIds', seatId);
  }
  if (new Set(value).size !== value.length) {
    throw new BadRequestException('seatIds must not contain duplicates');
  }
};

// Integer cents from a decimal string ("12.5" -> 1250), so totals never go
// through JS floats. null for anything numeric(10,2) wouldn't return.
const toCents = (price: unknown): number | null => {
  const match = typeof price === 'string' ? DECIMAL_PRICE.exec(price) : null;
  if (!match) {
    return null;
  }
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
};

// "%d.%02d"
const formatCents = (cents: number): string =>
  `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;

// price x count, in integer cents.
const computeTotal = (showtime: Showtime, count: number): string => {
  const cents = toCents(showtime.price);
  if (cents === null) {
    throw new ConflictException(
      `Showtime with ID ${showtime.id} has an invalid price`,
    );
  }
  const total = cents * count;
  if (total > MAX_TOTAL_CENTS) {
    throw new BadRequestException('Total price is too large');
  }
  return formatCents(total);
};

const startsAtOf = (view: ReservationView): number =>
  view.showtime.startsAt.getTime();

@Injectable()
export class ReservationService {
  private readonly logger = new Logger(ReservationService.name);

  constructor(
    @InjectRepository(Reservation)
    private reservationRepository: Repository<Reservation>,
  ) {}

  // Input asserts first, then one READ COMMITTED transaction. The showtime is
  // read FOR SHARE, so a concurrent move or delete of it waits for this
  // booking to commit. A double booking, even a concurrent one, fails on the
  // partial unique index (23505 -> 409) and rolls the reservation back.
  async create(
    dto: CreateReservationDto,
    requester: AuthUser,
  ): Promise<ReservationView> {
    const { showtimeId, seatIds } = dto;
    assertId('showtimeId', showtimeId);
    assertSeatIds(seatIds);

    let reservationId: number;
    try {
      reservationId = await this.reservationRepository.manager.transaction(
        'READ COMMITTED',
        async (manager) => {
          const showtimes = manager.getRepository(Showtime);
          const auditoriumSeats = manager.getRepository(Seat);
          const reservations = manager.getRepository(Reservation);
          const reservationSeats = manager.getRepository(ReservationSeat);

          const showtime = await showtimes.findOne({
            where: { id: showtimeId },
            lock: { mode: 'pessimistic_read' },
          });
          if (!showtime) {
            throw new NotFoundException(
              `Showtime with ID ${showtimeId} not found`,
            );
          }
          if (showtime.startsAt.getTime() <= Date.now()) {
            throw new BadRequestException('Showtime has already started');
          }

          const seats = await auditoriumSeats.find({
            where: { id: In(seatIds), auditoriumId: showtime.auditoriumId },
          });
          const found = new Set(seats.map((seat) => seat.id));
          const missing = seatIds
            .filter((seatId) => !found.has(seatId))
            .sort((a, b) => a - b);
          if (missing.length > 0) {
            throw new BadRequestException(
              `Seat(s) not in this auditorium: ${missing.join(', ')}`,
            );
          }

          const totalPrice = computeTotal(showtime, seatIds.length);
          const reservation = await reservations.save(
            reservations.create({
              userId: requester.id,
              showtimeId,
              status: ReservationStatus.CONFIRMED,
              totalPrice,
            }),
          );

          // Explicit allow-list per row; price is a snapshot. Sorted by
          // seatId so overlapping concurrent bookings take the index locks
          // in the same order and can't deadlock.
          const sortedSeatIds = [...seatIds].sort((a, b) => a - b);
          await reservationSeats.insert(
            sortedSeatIds.map((seatId) => ({
              reservationId: reservation.id,
              showtimeId,
              seatId,
              price: showtime.price,
              active: true,
            })),
          );
          return reservation.id;
        },
      );
    } catch (error) {
      throw this.toHttpError(error, 'create');
    }

    return this.findView({ id: reservationId }, reservationId);
  }

  // The caller's reservations, cancelled ones included. Upcoming by startsAt
  // ascending, past by startsAt descending; ties by id.
  async findMine(requester: AuthUser): Promise<MyReservations> {
    let reservations: Reservation[];
    try {
      reservations = await this.reservationRepository.find({
        where: { userId: requester.id },
        relations: VIEW_RELATIONS,
      });
    } catch (error) {
      throw this.toHttpError(error, 'read');
    }

    const now = Date.now();
    const views = reservations.map((reservation) => this.toView(reservation));
    const upcoming = views
      .filter((view) => startsAtOf(view) > now)
      .sort((a, b) => startsAtOf(a) - startsAtOf(b) || a.id - b.id);
    const past = views
      .filter((view) => startsAtOf(view) <= now)
      .sort((a, b) => startsAtOf(b) - startsAtOf(a) || a.id - b.id);
    return { upcoming, past };
  }

  // Owner or admin. Anyone else gets the same 404 as a missing id, so ids
  // don't leak.
  async findOneAsRequester(
    id: number,
    requester: AuthUser,
  ): Promise<ReservationView> {
    return this.findView(this.visibleTo(id, requester), id);
  }

  // Owner or admin (404 otherwise). One transaction: the reservation row is
  // locked FOR UPDATE, so two cancels can't both pass the status check.
  // Deactivating its seats frees them through the partial unique index.
  // READ COMMITTED is pinned: after waiting on the row lock, the status check
  // must see a concurrent cancel's commit. Under REPEATABLE READ the locked
  // row would fail with 40001 (a 500) instead of the 409.
  async cancel(id: number, requester: AuthUser): Promise<ReservationView> {
    try {
      await this.reservationRepository.manager.transaction(
        'READ COMMITTED',
        async (manager) => {
          const reservations = manager.getRepository(Reservation);
          const showtimes = manager.getRepository(Showtime);
          const reservationSeats = manager.getRepository(ReservationSeat);

          // No relations here: FOR UPDATE can't apply to an outer join.
          const reservation = await reservations.findOne({
            where: this.visibleTo(id, requester),
            lock: { mode: 'pessimistic_write' },
          });
          if (!reservation) {
            throw new NotFoundException(`Reservation with ID ${id} not found`);
          }
          if (reservation.status === ReservationStatus.CANCELLED) {
            throw new ConflictException('Reservation is already cancelled');
          }

          const showtime = await showtimes.findOneBy({
            id: reservation.showtimeId,
          });
          if (!showtime) {
            throw new NotFoundException(
              `Showtime with ID ${reservation.showtimeId} not found`,
            );
          }
          if (showtime.startsAt.getTime() <= Date.now()) {
            throw new BadRequestException('Showtime has already started');
          }

          await reservations.update(id, {
            status: ReservationStatus.CANCELLED,
            cancelledAt: new Date(),
          });
          await reservationSeats.update(
            { reservationId: id },
            { active: false },
          );
        },
      );
    } catch (error) {
      throw this.toHttpError(error, 'cancel');
    }

    return this.findView({ id }, id);
  }

  // Views for the given ids, in the order of `ids`; ids with no row are
  // skipped. No ownership filter: for callers that already authorized the
  // request (the admin listing).
  async findViews(ids: number[]): Promise<ReservationView[]> {
    if (ids.length === 0) {
      return [];
    }

    let reservations: Reservation[];
    try {
      reservations = await this.reservationRepository.find({
        where: { id: In(ids) },
        relations: VIEW_RELATIONS,
      });
    } catch (error) {
      throw this.toHttpError(error, 'read');
    }

    const byId = new Map(
      reservations.map((reservation) => [reservation.id, reservation]),
    );
    const views: ReservationView[] = [];
    for (const id of ids) {
      const reservation = byId.get(id);
      if (reservation) {
        views.push(this.toView(reservation));
      }
    }
    return views;
  }

  // Admins see any reservation; everyone else only their own.
  private visibleTo(
    id: number,
    requester: AuthUser,
  ): FindOptionsWhere<Reservation> {
    return requester.isAdmin ? { id } : { id, userId: requester.id };
  }

  private async findView(
    where: FindOptionsWhere<Reservation>,
    id: number,
  ): Promise<ReservationView> {
    let reservation: Reservation | null;
    try {
      reservation = await this.reservationRepository.findOne({
        where,
        relations: VIEW_RELATIONS,
      });
    } catch (error) {
      throw this.toHttpError(error, 'read');
    }
    if (!reservation) {
      throw new NotFoundException(`Reservation with ID ${id} not found`);
    }
    return this.toView(reservation);
  }

  // Plain objects: the auditorium is trimmed to { id, name } (its seats and
  // layout never leave), seats are { id: seatId, row, number, price } ordered
  // by row then number, and the user relation is never copied.
  private toView(reservation: Reservation): ReservationView {
    const { showtime } = reservation;
    if (!showtime?.movie || !showtime.auditorium) {
      this.logger.error(
        `Reservation ${reservation.id} was loaded without its showtime`,
      );
      throw new InternalServerErrorException('Failed to read reservation');
    }

    const seats: ReservationSeatView[] = [];
    for (const reservationSeat of reservation.seats ?? []) {
      if (reservationSeat.seat) {
        seats.push({
          id: reservationSeat.seatId,
          row: reservationSeat.seat.row,
          number: reservationSeat.seat.number,
          price: reservationSeat.price,
        });
      }
    }
    seats.sort((a, b) => a.row - b.row || a.number - b.number);

    return {
      id: reservation.id,
      userId: reservation.userId,
      status: reservation.status,
      totalPrice: reservation.totalPrice,
      createdAt: reservation.createdAt,
      cancelledAt: reservation.cancelledAt,
      showtime: {
        id: showtime.id,
        startsAt: showtime.startsAt,
        endsAt: showtime.endsAt,
        price: showtime.price,
        movie: showtime.movie,
        auditorium: {
          id: showtime.auditorium.id,
          name: showtime.auditorium.name,
        },
      },
      seats,
    };
  }

  // Maps a DB failure to an HTTP error. Logs only the error's name, message
  // and stack, never TypeORM's query or parameters.
  // - 23505 on create: a requested seat already has an active booking for
  //   this showtime (the partial unique index). Expected, so not logged.
  // - 40P01 on create: a deadlock with a concurrent booking of the same
  //   seats (a backstop; inserts are sorted). Also a taken seat, not logged.
  // - 23503 on create via reservation.userId: the caller's account was
  //   deleted mid-request, so 401 like JwtStrategy for a deleted user.
  private toHttpError(
    error: unknown,
    action: ReservationAction,
  ): HttpException {
    if (error instanceof HttpException) {
      return error;
    }
    const driverError = driverErrorOf(error);
    if (action === 'create') {
      if (driverError?.code === '23505' || driverError?.code === '40P01') {
        return new ConflictException('Seat(s) already taken');
      }
      if (driverError?.code === '23503' && driverError.constraint === USER_FK) {
        return new UnauthorizedException();
      }
    }

    const e: Pick<Error, 'name' | 'message' | 'stack'> =
      error instanceof Error
        ? error
        : { name: 'Error', message: 'Non-Error thrown' };
    this.logger.error(
      `Failed to ${action} reservation: ${e.name}: ${e.message}`,
      e.stack,
    );
    return new InternalServerErrorException(`Failed to ${action} reservation`);
  }
}
