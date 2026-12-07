import { PostgresConnectionOptions } from 'typeorm/driver/postgres/PostgresConnectionOptions';
import { User } from '../user/entities/user.entity';
import { Movie } from '../movie/entities/movie.entity';
import { buildTypeOrmOptions, ENTITIES, MIGRATIONS } from './typeorm-options';
import { Baseline1796283363136 } from './migrations/1796283363136-Baseline';
import { AuditoriumSeat1796287418155 } from './migrations/1796287418155-AuditoriumSeat';
import { Showtime1796290186517 } from './migrations/1796290186517-Showtime';
import { Auditorium } from '../auditorium/entities/auditorium.entity';
import { Seat } from '../auditorium/entities/seat.entity';
import { Showtime } from '../showtime/entities/showtime.entity';
import { Reservation1796615108319 } from './migrations/1796615108319-Reservation';
import { Reservation } from '../reservation/entities/reservation.entity';
import { ReservationSeat } from '../reservation/entities/reservation-seat.entity';

describe('buildTypeOrmOptions', () => {
  const build = (env: Record<string, string>) =>
    buildTypeOrmOptions((key) => env[key]) as PostgresConnectionOptions;

  const ENV = {
    DB_HOST: 'db.internal',
    DB_PORT: '6543',
    DB_USERNAME: 'app',
    DB_PASSWORD: 'pw',
    DB_NAME: 'mrs',
  };

  it('should never enable synchronize', () => {
    expect(build(ENV).synchronize).toBe(false);
  });

  it('should not run migrations itself, so the CLI data source never auto-migrates', () => {
    expect(build(ENV).migrationsRun).toBeUndefined();
  });

  it('should map every DB_* variable', () => {
    expect(build(ENV)).toMatchObject({
      type: 'postgres',
      host: 'db.internal',
      port: 6543,
      username: 'app',
      password: 'pw',
      database: 'mrs',
    });
  });

  it.each([
    ['unset', {}],
    ['empty', { DB_PORT: '' }],
  ])('should default the port to 5432 when DB_PORT is %s', (_l, env) => {
    expect(build(env).port).toBe(5432);
  });

  it('should register every entity', () => {
    expect(ENTITIES).toEqual(
      expect.arrayContaining([
        User,
        Movie,
        Auditorium,
        Seat,
        Showtime,
        Reservation,
        ReservationSeat,
      ]),
    );
    expect(build(ENV).entities).toBe(ENTITIES);
  });

  it('should register every migration', () => {
    // Timestamp order, which is also the order they must run in.
    expect(MIGRATIONS).toEqual([
      Baseline1796283363136,
      AuditoriumSeat1796287418155,
      Showtime1796290186517,
      Reservation1796615108319,
    ]);
    expect(build(ENV).migrations).toBe(MIGRATIONS);
  });
});
