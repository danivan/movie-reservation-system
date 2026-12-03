import { IsISO8601, IsInt, IsString, Matches, Max, Min } from 'class-validator';

// Postgres `integer` max, the column type of every serial `id`.
export const MAX_PG_INTEGER = 2147483647;

// A full date-time with an explicit offset (`Z` or `±hh:mm`), so the instant
// never depends on the server's timezone.
export const STARTS_AT_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

// Up to 8 integer digits and 2 decimals: fits numeric(10,2).
export const PRICE_PATTERN = /^\d{1,8}(\.\d{1,2})?$/;

export class CreateShowtimeDto {
  @IsInt()
  @Min(1)
  @Max(MAX_PG_INTEGER)
  movieId: number;

  @IsInt()
  @Min(1)
  @Max(MAX_PG_INTEGER)
  auditoriumId: number;

  @IsISO8601({ strict: true })
  @Matches(STARTS_AT_PATTERN, {
    message: 'startsAt must include a time and an explicit UTC offset',
  })
  startsAt: string;

  // A string, not a number, so no float rounding before it reaches numeric.
  @IsString()
  @Matches(PRICE_PATTERN, {
    message: 'price must be a decimal string with at most 2 decimals',
  })
  price: string;
}
