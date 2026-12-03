import { INestApplication } from '@nestjs/common';
import { getStorageToken, ThrottlerStorageService } from '@nestjs/throttler';

// Empties every rate-limit counter of this app instance. storage.clear() is
// not enough: the count is rebuilt from a second map of hit expirations.
// onApplicationShutdown() clears both, and the sweep timer restarts on the
// next hit.
export const resetThrottle = (app: INestApplication): void => {
  app.get<ThrottlerStorageService>(getStorageToken()).onApplicationShutdown();
};
