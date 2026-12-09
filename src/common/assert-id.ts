import { BadRequestException } from '@nestjs/common';
import { MAX_PG_INTEGER } from 'src/showtime/dto/create-showtime.dto';

// Service-level copy of the DTO id rule, for callers that skip the pipe.
export const assertId = (field: string, value: unknown): void => {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_PG_INTEGER
  ) {
    throw new BadRequestException(
      `${field} must be an integer from 1 to ${MAX_PG_INTEGER}`,
    );
  }
};
