import { Expose } from 'class-transformer';
import { Column, Entity, OneToMany, PrimaryGeneratedColumn } from 'typeorm';
import { Seat } from './seat.entity';

@Entity()
export class Auditorium {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'varchar', length: 100, unique: true })
  name: string;

  // The layout the seats were generated from. Fixed at creation, like the
  // seats themselves (see AuditoriumService.create).
  @Column({ type: 'int' })
  rows: number;

  @Column({ type: 'int' })
  seatsPerRow: number;

  // Loaded only by findOne; absent (not empty) in lists.
  @OneToMany(() => Seat, (seat) => seat.auditorium)
  seats?: Seat[];

  @Expose()
  get capacity(): number {
    return this.rows * this.seatsPerRow;
  }
}
