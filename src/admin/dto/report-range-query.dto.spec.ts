import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { validationPipeOptions } from 'src/validation-pipe.options';
import { ReportRangeQueryDto } from './report-range-query.dto';

// Transforms and validates the way the global ValidationPipe does.
const check = async (query: Record<string, unknown>) => {
  const dto = plainToInstance(ReportRangeQueryDto, query);
  const errors = await validate(dto, validationPipeOptions);
  const messages = errors.flatMap((error) =>
    Object.values(error.constraints ?? {}),
  );
  return { dto, messages, properties: errors.map((error) => error.property) };
};

const RANGE = { from: '2027-01-01', to: '2027-01-31' };

describe('ReportRangeQueryDto', () => {
  it('should accept a from/to range without pagination', async () => {
    const { dto, messages } = await check(RANGE);

    expect(messages).toEqual([]);
    expect(dto.from).toBe('2027-01-01');
    expect(dto.to).toBe('2027-01-31');
    expect(dto.page).toBeUndefined();
    expect(dto.limit).toBeUndefined();
  });

  it('should accept a range with page and limit as numbers', async () => {
    const { dto, messages } = await check({
      ...RANGE,
      page: '3',
      limit: '100',
    });

    expect(messages).toEqual([]);
    expect(dto.page).toBe(3);
    expect(dto.limit).toBe(100);
  });

  it('should accept a one-day range ending on the leap day', async () => {
    const { messages } = await check({ from: '2028-02-29', to: '2028-02-29' });

    expect(messages).toEqual([]);
  });

  describe('required fields', () => {
    it('should reject an empty query on both from and to', async () => {
      const { messages } = await check({});

      expect(messages).toEqual(
        expect.arrayContaining([
          'from must be in YYYY-MM-DD format',
          'to must be in YYYY-MM-DD format',
        ]),
      );
    });

    it('should reject a missing to', async () => {
      const { properties } = await check({ from: '2027-01-01' });

      expect(properties).toEqual(['to']);
    });

    it('should reject a missing from', async () => {
      const { properties } = await check({ to: '2027-01-31' });

      expect(properties).toEqual(['from']);
    });
  });

  describe.each(['from', 'to'])('%s', (field) => {
    it.each([
      ['an empty date', ''],
      ['year 0000', '0000-01-01'],
      ['an unpadded date', '2027-1-5'],
      ['a date-time', '2027-01-10T00:00:00Z'],
      ['a compact date', '20270110'],
    ])('should reject %s with the format message', async (_label, value) => {
      const { messages } = await check({ ...RANGE, [field]: value });

      expect(messages).toContain(`${field} must be in YYYY-MM-DD format`);
    });

    it.each([
      ['the impossible date 2030-02-30', '2030-02-30'],
      ['a non-leap 2027-02-29', '2027-02-29'],
    ])('should reject %s as not a strict ISO date', async (_label, value) => {
      const { messages } = await check({ ...RANGE, [field]: value });

      expect(messages).toContain(
        `${field} must be a valid ISO 8601 date string`,
      );
    });

    it('should reject a repeated key', async () => {
      const { messages } = await check({
        ...RANGE,
        [field]: ['2027-01-10', '2027-01-11'],
      });

      expect(messages).toContain(`${field} must be a string`);
    });
  });

  describe('pagination', () => {
    it.each<[string, Record<string, string>, string]>([
      ['page 0', { page: '0' }, 'page must not be less than 1'],
      ['page 10001', { page: '10001' }, 'page must not be greater than 10000'],
      ['limit 0', { limit: '0' }, 'limit must not be less than 1'],
      ['limit 101', { limit: '101' }, 'limit must not be greater than 100'],
      ['a negative page', { page: '-1' }, 'page must be an integer number'],
    ])('should reject %s', async (_label, query, message) => {
      const { messages } = await check({ ...RANGE, ...query });

      expect(messages).toContain(message);
    });
  });

  it.each([
    ['an unknown query key', 'sort'],
    ['a status filter', 'status'],
    ['a showtimeId filter', 'showtimeId'],
    ['a groupBy', 'groupBy'],
  ])('should reject %s', async (_label, key) => {
    const { messages } = await check({ ...RANGE, [key]: '1' });

    expect(messages).toContain(`property ${key} should not exist`);
  });
});
