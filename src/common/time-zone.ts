import { BadRequestException } from '@nestjs/common';
import { DATE_PATTERN } from 'src/showtime/dto/find-showtimes-query.dto';

export const DEFAULT_TIMEZONE = 'UTC';
// 'UTC' or Area/Location (e.g. America/New_York, Etc/GMT+5).
export const TIMEZONE_PATTERN = /^(UTC|[A-Za-z_]+(\/[A-Za-z0-9_+-]+)+)$/;

// Inclusive day count allowed between from and to.
export const MAX_RANGE_DAYS = 366;

const MS_PER_DAY = 86_400_000;

// 'UTC' or an IANA Area/Location name. It goes to Postgres as a bound
// parameter, so a name must also mean the same there: offset strings such
// as "+02:00" or "GMT+5" are rejected, because Postgres reads them with the
// POSIX (inverted) sign, and so are abbreviations such as "CET" or "EST",
// which Postgres may resolve as fixed offsets but ICU as DST zones.
export const parseTimeZone = (raw: string | undefined): string => {
  if (raw === undefined || raw === '') {
    return DEFAULT_TIMEZONE;
  }
  let valid = TIMEZONE_PATTERN.test(raw);
  if (valid) {
    try {
      new Intl.DateTimeFormat(undefined, { timeZone: raw });
    } catch {
      valid = false;
    }
  }
  if (!valid) {
    throw new Error('APP_TIMEZONE must be a valid IANA time zone name');
  }
  return raw;
};

// YYYY-MM-DD and a real calendar date (no 2030-02-30).
export const assertDate = (value: unknown, field = 'date'): void => {
  const valid =
    typeof value === 'string' &&
    DATE_PATTERN.test(value) &&
    !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
  if (!valid) {
    throw new BadRequestException(`${field} must be a valid YYYY-MM-DD date`);
  }
};

// Midnight UTC of a date already checked by assertDate. ISO parsing keeps
// the full year; Date.UTC would map years 0-99 to 1900-1999.
const utcDay = (value: string): number => Date.parse(`${value}T00:00:00Z`);

// An optional (or, with `required`, mandatory) from/to pair of dates, both
// ends inclusive and at most MAX_RANGE_DAYS days long.
export const assertDateRange = (
  from: unknown,
  to: unknown,
  required: boolean,
): void => {
  if (required && (from === undefined || to === undefined)) {
    throw new BadRequestException('from and to are required');
  }
  if (from !== undefined) {
    assertDate(from, 'from');
  }
  if (to !== undefined) {
    assertDate(to, 'to');
  }
  if (typeof from !== 'string' || typeof to !== 'string') {
    return;
  }
  // Same-length YYYY-MM-DD strings compare in date order.
  if (from > to) {
    throw new BadRequestException('from must not be after to');
  }
  const days = (utcDay(to) - utcDay(from)) / MS_PER_DAY + 1;
  if (days > MAX_RANGE_DAYS) {
    throw new BadRequestException(
      `Date range must be at most ${MAX_RANGE_DAYS} days`,
    );
  }
};
