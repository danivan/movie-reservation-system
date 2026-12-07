import { Exclude } from 'class-transformer';
import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { ReservationStatus } from 'src/types';
import { User } from 'src/user/entities/user.entity';
import { Showtime } from 'src/showtime/entities/showtime.entity';
import { ReservationSeat } from './reservation-seat.entity';

@Entity()
// Postgres doesn't index FKs: backs GET /reservation/me and the RESTRICT
// checks on user and showtime delete.
@Index(['userId'])
@Index(['showtimeId'])
export class Reservation {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'int' })
  userId: number;

  // RESTRICT: reservations are history for reports. Never serialized.
  @Exclude()
  @ManyToOne(() => User, { onDelete: 'RESTRICT', nullable: false })
  @JoinColumn({ name: 'userId' })
  user?: User;

  @Column({ type: 'int' })
  showtimeId: number;

  @ManyToOne(() => Showtime, { onDelete: 'RESTRICT', nullable: false })
  @JoinColumn({ name: 'showtimeId' })
  showtime?: Showtime;

  @Column({
    type: 'enum',
    enum: ReservationStatus,
    default: ReservationStatus.CONFIRMED,
  })
  status: ReservationStatus;

  // Sum of the seat prices, a decimal string (e.g. "37.50"): no float math.
  @Column({ type: 'numeric', precision: 10, scale: 2 })
  totalPrice: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  cancelledAt: Date | null;

  @OneToMany(() => ReservationSeat, (seat) => seat.reservation)
  seats?: ReservationSeat[];
}
