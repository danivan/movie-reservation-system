import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { validationPipeOptions } from 'src/validation-pipe.options';
import {
  REVENUE_GROUP_BY,
  RevenueReportQueryDto,
} from './revenue-report-query.dto';

// Transforms and validates the way the global ValidationPipe does.
const check = async (query: Record<string, unknown>) => {
  const dto = plainToInstance(RevenueReportQueryDto, query);
  const errors = await validate(dto, validationPipeOptions);
  const messages = errors.flatMap((error) =>
    Object.values(error.constraints ?? {}),
  );
  return { dto, messages, properties: errors.map((error) => error.property) };
};

const GROUP_BY_MESSAGE =
  'groupBy must be one of the following values: day, movie';
const VALID = { from: '2027-01-01', to: '2027-01-31', groupBy: 'day' };

describe('RevenueReportQueryDto', () => {
  it("should allow grouping by 'day' and 'movie' only", () => {
    expect(REVENUE_GROUP_BY).toEqual(['day', 'movie']);
  });

  it.each(['day', 'movie'])('should accept groupBy %p', async (groupBy) => {
    const { dto, messages } = await check({ ...VALID, groupBy });

    expect(messages).toEqual([]);
    expect({ ...dto }).toEqual({
      from: '2027-01-01',
      to: '2027-01-31',
      groupBy,
    });
  });

  describe('required fields', () => {
    it('should reject an empty query on from, to and groupBy', async () => {
      const { properties } = await check({});

      expect([...properties].sort()).toEqual(['from', 'groupBy', 'to']);
    });

    it.each(['from', 'to', 'groupBy'])(
      'should reject a missing %s',
      async (field) => {
        const query: Record<string, unknown> = { ...VALID };
        delete query[field];

        const { properties } = await check(query);

        expect(properties).toEqual([field]);
      },
    );

    it('should reject a missing groupBy with the allowed values', async () => {
      const { messages } = await check({
        from: '2027-01-01',
        to: '2027-01-31',
      });

      expect(messages).toContain(GROUP_BY_MESSAGE);
    });
  });

  describe('groupBy', () => {
    it.each<[string, unknown]>([
      ['an unknown grouping', 'week'],
      ['a wrongly-cased grouping', 'Day'],
      ['an empty grouping', ''],
      ['a repeated key', ['day', 'movie']],
    ])('should reject %s', async (_label, groupBy) => {
      const { messages } = await check({ ...VALID, groupBy });

      expect(messages).toContain(GROUP_BY_MESSAGE);
    });
  });

  describe.each(['from', 'to'])('%s', (field) => {
    it.each([
      ['an empty date', ''],
      ['year 0000', '0000-01-01'],
      ['an unpadded date', '2027-1-5'],
      ['a date-time', '2027-01-10T00:00:00Z'],
    ])('should reject %s with the format message', async (_label, value) => {
      const { messages } = await check({ ...VALID, [field]: value });

      expect(messages).toContain(`${field} must be in YYYY-MM-DD format`);
    });

    it.each([
      ['the impossible date 2030-02-30', '2030-02-30'],
      ['a non-leap 2027-02-29', '2027-02-29'],
    ])('should reject %s as not a strict ISO date', async (_label, value) => {
      const { messages } = await check({ ...VALID, [field]: value });

      expect(messages).toContain(
        `${field} must be a valid ISO 8601 date string`,
      );
    });
  });

  describe('unknown fields', () => {
    // The revenue report is one aggregate, so it isn't paginated.
    it.each(['page', 'limit'])(
      'should reject %s because the report is not paginated',
      async (key) => {
        const { messages } = await check({ ...VALID, [key]: '1' });

        expect(messages).toContain(`property ${key} should not exist`);
      },
    );

    it.each(['sort', 'status', 'movieId'])(
      'should reject the unknown key %p',
      async (key) => {
        const { messages } = await check({ ...VALID, [key]: '1' });

        expect(messages).toContain(`property ${key} should not exist`);
      },
    );
  });
});
