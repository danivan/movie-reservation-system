import {
  Check,
  Column,
  Entity,
  Exclusion,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { Movie } from 'src/movie/entities/movie.entity';
import { Auditorium } from 'src/auditorium/entities/auditorium.entity';

// The expression strings are exact: TypeORM derives the CHK_/XCL_ names from
// them, and the Showtime migration uses those names.
@Entity()
@Check('"endsAt" > "startsAt"')
// No two showtimes in the same auditorium may overlap (needs btree_gist).
@Exclusion(
  'USING gist ("auditoriumId" WITH =, tstzrange("startsAt", "endsAt") WITH &&)',
)
// Backs the GET /showtime?date day-range query.
@Index(['startsAt'])
// Postgres doesn't index FKs: backs the RESTRICT check on movie delete,
// MovieService.remove and the ?movieId= filter.
@Index(['movieId'])
export class Showtime {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'int' })
  movieId: number;

  // RESTRICT: past showtimes are history (MovieService.remove deletes only
  // the future ones first).
  @ManyToOne(() => Movie, { onDelete: 'RESTRICT', nullable: false })
  @JoinColumn({ name: 'movieId' })
  movie?: Movie;

  @Column({ type: 'int' })
  auditoriumId: number;

  @ManyToOne(() => Auditorium, { onDelete: 'RESTRICT', nullable: false })
  @JoinColumn({ name: 'auditoriumId' })
  auditorium?: Auditorium;

  @Column({ type: 'timestamptz' })
  startsAt: Date;

  // startsAt + movie duration + cleanup buffer, fixed when the showtime is
  // created or rescheduled.
  @Column({ type: 'timestamptz' })
  endsAt: Date;

  // A decimal string (e.g. "12.50") end to end: no float rounding.
  @Column({ type: 'numeric', precision: 10, scale: 2 })
  price: string;
}
