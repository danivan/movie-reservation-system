import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { Showtime } from 'src/showtime/entities/showtime.entity';
import { Seat } from 'src/auditorium/entities/seat.entity';
import { Reservation } from './reservation.entity';

@Entity()
@Index(['reservationId'])
// Postgres doesn't index FKs: back the RESTRICT checks on showtime and seat
// delete (the partial guard index covers only active rows).
@Index(['showtimeId'])
@Index(['seatId'])
// Overbooking guard: a seat has at most one active booking per showtime.
// Atomic, so concurrent bookings of the same seat fail with 23505. Cancelling
// sets active = false, which frees the seat.
@Index(['showtimeId', 'seatId'], { unique: true, where: '"active"' })
export class ReservationSeat {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'int' })
  reservationId: number;

  @ManyToOne(() => Reservation, (reservation) => reservation.seats, {
    onDelete: 'CASCADE',
    nullable: false,
  })
  @JoinColumn({ name: 'reservationId' })
  reservation?: Reservation;

  // Denormalized from the reservation so the guard index can use it.
  @Column({ type: 'int' })
  showtimeId: number;

  @ManyToOne(() => Showtime, { onDelete: 'RESTRICT', nullable: false })
  @JoinColumn({ name: 'showtimeId' })
  showtime?: Showtime;

  @Column({ type: 'int' })
  seatId: number;

  @ManyToOne(() => Seat, { onDelete: 'RESTRICT', nullable: false })
  @JoinColumn({ name: 'seatId' })
  seat?: Seat;

  // Snapshot of the showtime price when booked, a decimal string.
  @Column({ type: 'numeric', precision: 10, scale: 2 })
  price: string;

  @Column({ type: 'boolean', default: true })
  active: boolean;
}
