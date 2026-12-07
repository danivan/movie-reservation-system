import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ReservationStatus } from 'src/types';
import { validationPipeOptions } from 'src/validation-pipe.options';
import { FindAdminReservationsQueryDto } from './find-admin-reservations-query.dto';

// Transforms and validates the way the global ValidationPipe does.
const check = async (query: Record<string, unknown>) => {
  const dto = plainToInstance(FindAdminReservationsQueryDto, query);
  const errors = await validate(dto, validationPipeOptions);
  const messages = errors.flatMap((error) =>
    Object.values(error.constraints ?? {}),
  );
  return { dto, messages, properties: errors.map((error) => error.property) };
};

describe('FindAdminReservationsQueryDto', () => {
  it('should accept an empty query with every filter unset', async () => {
    const { dto, messages } = await check({});

    expect(messages).toEqual([]);
    // No field initializers: nothing is filled in by the DTO itself.
    expect({ ...dto }).toEqual({});
  });

  it('should accept every filter and convert the numeric ones', async () => {
    const { dto, messages } = await check({
      from: '2027-01-01',
      to: '2027-01-31',
      showtimeId: '7',
      userId: '3',
      status: 'cancelled',
      page: '2',
      limit: '50',
    });

    expect(messages).toEqual([]);
    expect(dto).toMatchObject({
      from: '2027-01-01',
      to: '2027-01-31',
      showtimeId: 7,
      userId: 3,
      status: ReservationStatus.CANCELLED,
      page: 2,
      limit: 50,
    });
  });

  describe.each(['from', 'to'])('%s', (field) => {
    const formatMessage = `${field} must be in YYYY-MM-DD format`;

    it('should be optional on its own', async () => {
      const { messages } = await check({ [field]: '2027-01-10' });

      expect(messages).toEqual([]);
    });

    it('should accept the leap day 2028-02-29', async () => {
      const { messages } = await check({ [field]: '2028-02-29' });

      expect(messages).toEqual([]);
    });

    it.each([
      ['an empty date', ''],
      ['year 0000', '0000-01-01'],
      ['an unpadded date', '2027-1-5'],
      ['a date-time', '2027-01-10T00:00:00Z'],
      ['a compact date', '20270110'],
      ['a non-date', 'today'],
    ])('should reject %s with the format message', async (_label, value) => {
      const { messages } = await check({ [field]: value });

      expect(messages).toContain(formatMessage);
    });

    it.each([
      ['the impossible date 2030-02-30', '2030-02-30'],
      ['a non-leap 2027-02-29', '2027-02-29'],
      ['month 13', '2027-13-01'],
    ])('should reject %s as not a strict ISO date', async (_label, value) => {
      const { messages } = await check({ [field]: value });

      expect(messages).toContain(
        `${field} must be a valid ISO 8601 date string`,
      );
    });

    it('should reject a repeated key', async () => {
      const { messages } = await check({
        [field]: ['2027-01-10', '2027-01-11'],
      });

      expect(messages).toContain(`${field} must be a string`);
    });
  });

  describe.each(['showtimeId', 'userId'])('%s', (field) => {
    it.each<[string, number]>([
      ['1', 1],
      ['05', 5],
      ['2147483647', 2147483647],
    ])('should convert %p to the number %p', async (raw, expected) => {
      const { dto, messages } = await check({ [field]: raw });

      expect(messages).toEqual([]);
      expect(dto).toMatchObject({ [field]: expected });
    });

    it('should reject 0', async () => {
      const { messages } = await check({ [field]: '0' });

      expect(messages).toContain(`${field} must not be less than 1`);
    });

    it('should reject 2147483648, above the Postgres integer range', async () => {
      const { messages } = await check({ [field]: '2147483648' });

      expect(messages).toContain(
        `${field} must not be greater than 2147483647`,
      );
    });

    it.each([
      ['a negative id', '-1'],
      ['a fractional id', '1.5'],
      ['an exponent id', '1e3'],
      ['a hex id', '0x10'],
      ['an empty id', ''],
      ['a non-numeric id', 'abc'],
      ['an 11-digit id', '12345678901'],
    ])('should reject %s', async (_label, value) => {
      const { messages } = await check({ [field]: value });

      expect(messages).toContain(`${field} must be an integer number`);
    });

    it('should reject a repeated key', async () => {
      const { properties } = await check({ [field]: ['1', '2'] });

      expect(properties).toContain(field);
    });
  });

  describe('status', () => {
    it.each(['confirmed', 'cancelled'])(
      'should accept the status %p',
      async (status) => {
        const { dto, messages } = await check({ status });

        expect(messages).toEqual([]);
        expect(dto.status).toBe(status);
      },
    );

    it.each([
      ['an unknown status', 'pending'],
      ['a wrongly-cased status', 'Confirmed'],
      ['an empty status', ''],
    ])('should reject %s', async (_label, status) => {
      const { messages } = await check({ status });

      expect(messages).toContain(
        'status must be one of the following values: confirmed, cancelled',
      );
    });
  });

  describe('pagination', () => {
    it('should reject page 0', async () => {
      const { messages } = await check({ page: '0' });

      expect(messages).toContain('page must not be less than 1');
    });

    it('should reject limit 101', async () => {
      const { messages } = await check({ limit: '101' });

      expect(messages).toContain('limit must not be greater than 100');
    });
  });

  it.each([
    ['an unknown query key', 'sort'],
    ['a groupBy, which only the revenue report takes', 'groupBy'],
  ])('should reject %s', async (_label, key) => {
    const { messages } = await check({ [key]: 'x' });

    expect(messages).toContain(`property ${key} should not exist`);
  });
});
