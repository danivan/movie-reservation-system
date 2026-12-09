import { BadRequestException } from '@nestjs/common';
import {
  assertDate,
  assertDateRange,
  DEFAULT_TIMEZONE,
  MAX_RANGE_DAYS,
  parseTimeZone,
} from './time-zone';

const TIMEZONE_MESSAGE = 'APP_TIMEZONE must be a valid IANA time zone name';
const REQUIRED = 'from and to are required';
const ORDER = 'from must not be after to';
const TOO_LONG = 'Date range must be at most 366 days';
const invalidDate = (field: string) =>
  `${field} must be a valid YYYY-MM-DD date`;

// Matches the whole message, not a substring of it.
const exactly = (message: string) =>
  new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);

const expectBadRequest = (fn: () => unknown, message: string) => {
  expect(fn).toThrow(BadRequestException);
  expect(fn).toThrow(exactly(message));
};

function date(value: unknown, field?: string) {
  return () =>
    field === undefined ? assertDate(value) : assertDate(value, field);
}

function range(from: unknown, to: unknown, required: boolean) {
  return () => assertDateRange(from, to, required);
}

describe('time-zone', () => {
  describe('constants', () => {
    it('should default the time zone to UTC', () => {
      expect(DEFAULT_TIMEZONE).toBe('UTC');
    });

    it('should cap a date range at 366 days', () => {
      expect(MAX_RANGE_DAYS).toBe(366);
    });
  });

  describe('parseTimeZone', () => {
    it('should default an unset APP_TIMEZONE to UTC', () => {
      expect(parseTimeZone(undefined)).toBe('UTC');
    });

    it('should treat an empty APP_TIMEZONE as unset and use UTC', () => {
      expect(parseTimeZone('')).toBe('UTC');
    });

    it.each([
      'UTC',
      'Europe/Madrid',
      'America/New_York',
      'America/Argentina/Buenos_Aires',
      'Etc/GMT+5',
    ])('should accept the IANA name %p unchanged', (zone) => {
      expect(parseTimeZone(zone)).toBe(zone);
    });

    // Postgres reads offsets with the POSIX (inverted) sign and may resolve
    // abbreviations as fixed offsets, so both must be refused.
    it.each([
      ['an offset', '+02:00'],
      ['a negative offset', '-05:00'],
      ['a GMT offset', 'GMT+5'],
      ['the abbreviation CET', 'CET'],
      ['the abbreviation EST', 'EST'],
      ['a lowercase utc', 'utc'],
      ['an unknown Area/Location', 'Europe/Atlantis'],
      ['an unknown area', 'Mars/Olympus_Mons'],
      ['free text', 'not a zone'],
      ['a name with SQL appended', "Europe/Madrid'; DROP TABLE seat; --"],
      ['a whitespace-padded name', ' Europe/Madrid'],
    ])('should reject %s (%p) with the APP_TIMEZONE error', (_label, raw) => {
      expect(() => parseTimeZone(raw)).toThrow(exactly(TIMEZONE_MESSAGE));
    });
  });

  describe('assertDate', () => {
    it.each(['2027-01-10', '2028-02-29', '0001-01-01', '9999-12-31'])(
      'should accept the valid date %p',
      (value) => {
        expect(date(value)).not.toThrow();
      },
    );

    it("should name the field 'date' in the message by default", () => {
      expectBadRequest(date('2030-02-30'), invalidDate('date'));
    });

    it('should name a custom field in the message', () => {
      expectBadRequest(date('2030-02-30', 'from'), invalidDate('from'));
    });

    it.each([
      ['the impossible date 2030-02-30', '2030-02-30'],
      ['a non-leap 2027-02-29', '2027-02-29'],
      ['day 31 of April', '2027-04-31'],
      ['month 13', '2027-13-01'],
      ['month 00', '2027-00-10'],
      ['day 00', '2027-01-00'],
      ['day 32', '2027-01-32'],
      ['year 0000', '0000-01-01'],
      ['an unpadded date', '2027-1-5'],
      ['a date-time', '2027-01-10T00:00:00Z'],
      ['a compact date', '20270110'],
      ['a padded date', ' 2027-01-10'],
      ['a date with a trailing newline', '2027-01-10\n'],
      ['an empty string', ''],
      ['free text', 'today'],
    ])('should reject %s with BadRequestException', (_label, value) => {
      expectBadRequest(date(value, 'to'), invalidDate('to'));
    });

    it.each<[string, unknown]>([
      ['undefined', undefined],
      ['null', null],
      ['a number', 20270110],
      ['an array of dates', ['2027-01-10']],
      ['a Date object', new Date('2027-01-10T00:00:00Z')],
      ['an object', { date: '2027-01-10' }],
    ])('should reject the non-string %s', (_label, value) => {
      expectBadRequest(date(value), invalidDate('date'));
    });
  });

  describe('assertDateRange', () => {
    describe('when required', () => {
      it.each<[string, unknown, unknown]>([
        ['both are missing', undefined, undefined],
        ['from is missing', undefined, '2027-01-10'],
        ['to is missing', '2027-01-10', undefined],
        ['from is missing and to is invalid', undefined, '2030-02-30'],
      ])('should reject with 400 when %s', (_label, from, to) => {
        expectBadRequest(range(from, to, true), REQUIRED);
      });

      it('should accept a valid range', () => {
        expect(range('2027-01-01', '2027-01-31', true)).not.toThrow();
      });

      it('should reject an invalid from naming the from field', () => {
        expectBadRequest(
          range('2030-02-30', '2030-03-01', true),
          invalidDate('from'),
        );
      });

      it('should reject an invalid to naming the to field', () => {
        expectBadRequest(
          range('2030-02-01', '2030-02-30', true),
          invalidDate('to'),
        );
      });

      it('should treat null as present and reject it as an invalid date', () => {
        expectBadRequest(range(null, '2027-01-10', true), invalidDate('from'));
      });
    });

    describe('when optional', () => {
      it('should accept no bounds at all', () => {
        expect(range(undefined, undefined, false)).not.toThrow();
      });

      it('should accept only a from bound', () => {
        expect(range('2027-01-10', undefined, false)).not.toThrow();
      });

      it('should accept only a to bound', () => {
        expect(range(undefined, '2027-01-10', false)).not.toThrow();
      });

      it('should reject an invalid lone from naming the from field', () => {
        expectBadRequest(
          range('2027-13-01', undefined, false),
          invalidDate('from'),
        );
      });

      it('should reject an invalid lone to naming the to field', () => {
        expectBadRequest(
          range(undefined, '0000-01-01', false),
          invalidDate('to'),
        );
      });

      it('should reject a non-string lone to', () => {
        expectBadRequest(range(undefined, 20270110, false), invalidDate('to'));
      });

      it('should still check the order when both bounds are given', () => {
        expectBadRequest(range('2027-01-11', '2027-01-10', false), ORDER);
      });

      it('should still cap the length when both bounds are given', () => {
        expectBadRequest(range('2027-01-01', '2028-01-02', false), TOO_LONG);
      });
    });

    describe('order', () => {
      it('should accept equal from and to (a one-day range)', () => {
        expect(range('2027-01-10', '2027-01-10', true)).not.toThrow();
      });

      it('should reject a from one day after to', () => {
        expectBadRequest(range('2027-01-11', '2027-01-10', true), ORDER);
      });

      it('should reject a from in a later year than to', () => {
        expectBadRequest(range('2028-01-01', '2027-12-31', true), ORDER);
      });

      it('should report an invalid date before comparing the order', () => {
        expectBadRequest(
          range('2030-02-30', '2030-01-01', true),
          invalidDate('from'),
        );
      });
    });

    describe('length', () => {
      it.each([
        ['exactly 366 days across a year end', '2027-01-01', '2028-01-01'],
        ['the whole leap year 2028 (366 days)', '2028-01-01', '2028-12-31'],
        ['366 days ending on the leap day', '2027-03-01', '2028-02-29'],
        ['365 days', '2027-01-01', '2027-12-31'],
      ])('should accept %s', (_label, from, to) => {
        expect(range(from, to, true)).not.toThrow();
      });

      it.each([
        ['367 days across a year end', '2027-01-01', '2028-01-02'],
        ['367 days through the leap day', '2028-01-01', '2029-01-01'],
        ['367 days from before the leap day', '2027-03-01', '2028-03-01'],
        ['several years', '2027-01-01', '2030-01-01'],
      ])('should reject %s with 400', (_label, from, to) => {
        expectBadRequest(range(from, to, true), TOO_LONG);
      });

      // Date.UTC maps years 0-99 to 1900-1999, so these catch a day count
      // that doesn't handle the first century.
      it.each([
        ['the year-99-to-100 boundary', '0099-12-31', '0100-01-01'],
        ['the whole year 1 (365 days)', '0001-01-01', '0001-12-31'],
        ['the whole leap year 4 (366 days)', '0004-01-01', '0004-12-31'],
      ])('should accept %s', (_label, from, to) => {
        expect(range(from, to, true)).not.toThrow();
      });

      it.each([
        ['from year 99 to year 2000', '0099-01-01', '2000-01-01'],
        ['from year 1 to year 1000', '0001-01-01', '1000-01-01'],
      ])('should reject a range %s with 400', (_label, from, to) => {
        expectBadRequest(range(from, to, true), TOO_LONG);
      });
    });

    describe('length across DST changes', () => {
      // These only catch a local-time day count when Jest runs in a zone
      // with DST: setting process.env.TZ inside the sandbox has no effect.
      // These start and end on opposite sides of a DST change (US:
      // 2027-03-14, 2027-11-07, 2028-03-12, 2028-11-05; EU: 2027-03-28,
      // 2027-10-31, 2028-03-26, 2028-10-29). A count from local-time Dates is
      // an hour off there, so rounding it down or up lands on the wrong day.
      it.each([
        ['366 days from US winter into summer', '2027-03-14', '2028-03-13'],
        ['366 days from US summer into winter', '2027-11-07', '2028-11-06'],
        ['366 days from EU winter into summer', '2027-03-28', '2028-03-27'],
      ])('should accept %s time', (_label, from, to) => {
        expect(range(from, to, true)).not.toThrow();
      });

      it.each([
        ['367 days from US winter into summer', '2027-03-13', '2028-03-13'],
        ['367 days from US summer into winter', '2027-11-06', '2028-11-06'],
        ['367 days from EU summer into winter', '2027-10-30', '2028-10-30'],
      ])('should reject %s time with 400', (_label, from, to) => {
        expectBadRequest(range(from, to, true), TOO_LONG);
      });
    });
  });
});
