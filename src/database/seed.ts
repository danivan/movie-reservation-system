import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SeedModule } from './seed.module';
import { SeedService } from './seed.service';

// `npm run seed`: a CLI entry point like main.ts.
async function seed(): Promise<void> {
  const app = await NestFactory.createApplicationContext(SeedModule);
  try {
    await app.get(SeedService).seedInitialAdmin();
  } finally {
    await app.close();
  }
}

seed().catch((error: unknown) => {
  // Name, message and stack only, never a QueryFailedError's parameters.
  const e = error instanceof Error ? error : new Error('Non-Error thrown');
  new Logger('Seed').error(`${e.name}: ${e.message}`, e.stack);
  process.exitCode = 1;
});
