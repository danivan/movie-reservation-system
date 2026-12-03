import { DataSource } from 'typeorm';
import { buildTypeOrmOptions } from './typeorm-options';

// Entry point for the TypeORM CLI (npm run migration:*). It runs outside
// Nest, so like main.ts it reads process.env directly. .env is optional:
// CI and production set the variables in the environment.
try {
  process.loadEnvFile();
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
    throw error;
  }
}

export default new DataSource(buildTypeOrmOptions((key) => process.env[key]));
