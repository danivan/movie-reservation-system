import {
  Column,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';
import { Auditorium } from './auditorium.entity';

@Entity()
@Unique(['auditoriumId', 'row', 'number'])
export class Seat {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'int' })
  auditoriumId: number;

  @ManyToOne(() => Auditorium, (auditorium) => auditorium.seats, {
    onDelete: 'CASCADE',
    nullable: false,
  })
  @JoinColumn({ name: 'auditoriumId' })
  auditorium?: Auditorium;

  // 1-based; clients choose how to label rows (A, B, ...).
  @Column({ type: 'int' })
  row: number;

  @Column({ type: 'int' })
  number: number;
}
