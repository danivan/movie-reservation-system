import { Transform } from 'class-transformer';
import {
  IsISO8601,
  IsInt,
  IsString,
  Matches,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import { MAX_PG_INTEGER } from './create-showtime.dto';

// YYYY-MM-DD; year 0000 doesn't exist in Postgres.
export const DATE_PATTERN = /^(?!0000)\d{4}-\d{2}-\d{2}$/;

export class FindShowtimesQueryDto {
  // The regex fixes the format; strict ISO 8601 rejects impossible dates
  // such as 2030-02-30.
  @IsString()
  @Matches(DATE_PATTERN, { message: 'date must be in YYYY-MM-DD format' })
  @IsISO8601({ strict: true })
  date: string;

  // Query values arrive as strings. Only plain decimal digits become a
  // number; anything else stays as-is and fails @IsInt.
  @ValidateIf((_, v) => v !== undefined)
  @Transform(({ value }) =>
    typeof value === 'string' && /^\d{1,10}$/.test(value)
      ? Number(value)
      : value,
  )
  @IsInt()
  @Min(1)
  @Max(MAX_PG_INTEGER)
  movieId?: number;
}
