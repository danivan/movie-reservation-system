import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { validationPipeOptions } from 'src/validation-pipe.options';
import {
  DEFAULT_LIMIT,
  DEFAULT_PAGE,
  MAX_LIMIT,
  MAX_PAGE,
  PaginationQueryDto,
  resolvePagination,
} from './pagination';

const PAGE_MESSAGE = 'page must be an integer from 1 to 10000';
const LIMIT_MESSAGE = 'limit must be an integer from 1 to 100';

// Matches the whole message, not a substring of it.
const exactly = (message: string) =>
  new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);

const expectBadRequest = (fn: () => unknown, message: string) => {
  expect(fn).toThrow(BadRequestException);
  expect(fn).toThrow(exactly(message));
};

// Transforms and validates the way the global ValidationPipe does.
const check = async (query: Record<string, unknown>) => {
  const dto = plainToInstance(PaginationQueryDto, query);
  const errors = await validate(dto, validationPipeOptions);
  const messages = errors.flatMap((error) =>
    Object.values(error.constraints ?? {}),
  );
  return { dto, messages };
};

describe('pagination', () => {
  describe('constants', () => {
    it('should define the page and limit defaults and caps', () => {
      expect({ DEFAULT_PAGE, MAX_PAGE, DEFAULT_LIMIT, MAX_LIMIT }).toEqual({
        DEFAULT_PAGE: 1,
        MAX_PAGE: 10000,
        DEFAULT_LIMIT: 20,
        MAX_LIMIT: 100,
      });
    });
  });

  describe('resolvePagination', () => {
    it('should default to page 1, limit 20 and offset 0', () => {
      expect(resolvePagination({})).toEqual({ page: 1, limit: 20, offset: 0 });
    });

    it('should default the limit to 20 when only page is given', () => {
      expect(resolvePagination({ page: 3 })).toEqual({
        page: 3,
        limit: 20,
        offset: 40,
      });
    });

    it('should default the page to 1 when only limit is given', () => {
      expect(resolvePagination({ limit: 50 })).toEqual({
        page: 1,
        limit: 50,
        offset: 0,
      });
    });

    it.each([
      [1, 1, 0],
      [2, 1, 1],
      [2, 100, 100],
      [5, 7, 28],
      [10000, 1, 9999],
      [10000, 100, 999900],
    ])(
      'should resolve page %p and limit %p to offset %p',
      (page, limit, offset) => {
        expect(resolvePagination({ page, limit })).toEqual({
          page,
          limit,
          offset,
        });
      },
    );

    it.each<[string, unknown]>([
      ['page 0', 0],
      ['a negative page', -1],
      ['page 10001', 10001],
      ['a fractional page', 1.5],
      ['a numeric-string page', '2'],
      ['an empty-string page', ''],
      ['NaN', NaN],
      ['Infinity', Infinity],
      ['an array', [1]],
    ])('should reject %s with 400', (_label, page) => {
      expectBadRequest(() => resolvePagination({ page }), PAGE_MESSAGE);
    });

    it.each<[string, unknown]>([
      ['limit 0', 0],
      ['a negative limit', -5],
      ['limit 101', 101],
      ['a fractional limit', 20.5],
      ['a numeric-string limit', '20'],
      ['an empty-string limit', ''],
      ['NaN', NaN],
      ['Infinity', Infinity],
    ])('should reject %s with 400', (_label, limit) => {
      expectBadRequest(() => resolvePagination({ limit }), LIMIT_MESSAGE);
    });
  });

  describe('PaginationQueryDto', () => {
    it('should accept an empty query and leave both fields unset', async () => {
      const { dto, messages } = await check({});

      expect(messages).toEqual([]);
      expect(dto.page).toBeUndefined();
      expect(dto.limit).toBeUndefined();
    });

    it.each<[string, Record<string, unknown>, Record<string, number>]>([
      [
        'the smallest page and limit',
        { page: '1', limit: '1' },
        { page: 1, limit: 1 },
      ],
      [
        'the largest page and limit',
        { page: '10000', limit: '100' },
        { page: 10000, limit: 100 },
      ],
      [
        'zero-padded digits',
        { page: '05', limit: '020' },
        { page: 5, limit: 20 },
      ],
    ])('should accept %s as numbers', async (_label, query, expected) => {
      const { dto, messages } = await check(query);

      expect(messages).toEqual([]);
      expect(dto).toMatchObject(expected);
    });

    it.each<[string, string, string]>([
      ['page 0', '0', 'page must not be less than 1'],
      ['page 10001', '10001', 'page must not be greater than 10000'],
      ['an exponent page', '1e2', 'page must be an integer number'],
      ['a negative page', '-1', 'page must be an integer number'],
      ['an empty page', '', 'page must be an integer number'],
      ['a fractional page', '1.5', 'page must be an integer number'],
      ['a hex page', '0x10', 'page must be an integer number'],
    ])('should reject %s', async (_label, page, message) => {
      const { messages } = await check({ page });

      expect(messages).toContain(message);
    });

    it.each<[string, string, string]>([
      ['limit 0', '0', 'limit must not be less than 1'],
      ['limit 101', '101', 'limit must not be greater than 100'],
      ['an exponent limit', '1e2', 'limit must be an integer number'],
      ['a negative limit', '-1', 'limit must be an integer number'],
      ['an empty limit', '', 'limit must be an integer number'],
    ])('should reject %s', async (_label, limit, message) => {
      const { messages } = await check({ limit });

      expect(messages).toContain(message);
    });

    it("should keep '1e2' as a string instead of converting it", async () => {
      const { dto } = await check({ page: '1e2' });

      expect(dto.page).toBe('1e2');
    });

    it('should reject a repeated page key', async () => {
      const { messages } = await check({ page: ['1', '2'] });

      expect(messages).toContain('page must be an integer number');
    });

    it('should reject an unknown query key', async () => {
      const { messages } = await check({ page: '1', sort: 'asc' });

      expect(messages).toContain('property sort should not exist');
    });
  });
});
