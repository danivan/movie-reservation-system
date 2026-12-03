import { DataSourceOptions } from 'typeorm';
import { User } from '../user/entities/user.entity';
import { Movie } from '../movie/entities/movie.entity';
import { Baseline1796283363136 } from './migrations/1796283363136-Baseline';

// Register every entity here AND in its feature module's forFeature().
export const ENTITIES = [User, Movie];

// Register every migration here after generating it (see CLAUDE.md).
// Explicit imports instead of a glob, so ts-jest, ts-node and dist all load
// the same list.
export const MIGRATIONS = [Baseline1796283363136];

// Shared by the Nest app (via ConfigService) and the TypeORM CLI data source
// (via process.env), so the two can't drift.
export const buildTypeOrmOptions = (
  get: (key: string) => string | undefined,
): DataSourceOptions => ({
  type: 'postgres',
  host: get('DB_HOST'),
  // `||`, not `??`: an empty DB_PORT must not become port 0.
  port: Number(get('DB_PORT') || 5432),
  username: get('DB_USERNAME'),
  password: get('DB_PASSWORD'),
  database: get('DB_NAME'),
  entities: ENTITIES,
  migrations: MIGRATIONS,
  // Schema changes go through migrations in every environment. synchronize
  // can't create extensions, exclusion constraints or data backfills, and
  // must never run against production data.
  synchronize: false,
});
