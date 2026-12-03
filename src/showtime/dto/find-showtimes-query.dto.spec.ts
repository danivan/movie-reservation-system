import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { validationPipeOptions } from 'src/validation-pipe.options';
import { FindShowtimesQueryDto } from './find-showtimes-query.dto';

describe('FindShowtimesQueryDto', () => {
  const pipe = new ValidationPipe(validationPipeOptions);
  // Query strings arrive as strings (or arrays for repeated keys).
  const transformQuery = (query: Record<string, unknown>) =>
    pipe.transform(query, { type: 'query', metatype: FindShowtimesQueryDto });

  describe('date', () => {
    it('should accept ?date=2027-01-10 without a movieId', async () => {
      const result = await transformQuery({ date: '2027-01-10' });

      expect(result.date).toBe('2027-01-10');
      expect(result.movieId).toBeUndefined();
    });

    it('should accept the leap day 2028-02-29', async () => {
      await expect(
        transformQuery({ date: '2028-02-29' }),
      ).resolves.toMatchObject({ date: '2028-02-29' });
    });

    it.each<[string, Record<string, unknown>]>([
      ['a missing date', {}],
      ['an empty date', { date: '' }],
      ['a non-leap 2027-02-29', { date: '2027-02-29' }],
      ['month 13', { date: '2027-13-01' }],
      ['day 32', { date: '2027-01-32' }],
      ['an unpadded date', { date: '2027-1-5' }],
      ['a date-time', { date: '2027-01-10T00:00:00Z' }],
      ['a compact date', { date: '20270110' }],
      ['a non-date', { date: 'today' }],
      ['a repeated date', { date: ['2027-01-10', '2027-01-11'] }],
    ])('should reject %s with 400', async (_label, query) => {
      await expect(transformQuery(query)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe('movieId', () => {
    it('should convert ?movieId=5 to the number 5', async () => {
      const result = await transformQuery({ date: '2027-01-10', movieId: '5' });

      expect(result.movieId).toBe(5);
    });

    it('should accept the largest Postgres integer, 2147483647', async () => {
      const result = await transformQuery({
        date: '2027-01-10',
        movieId: '2147483647',
      });

      expect(result.movieId).toBe(2147483647);
    });

    it.each([
      ['a non-numeric movieId', 'abc'],
      ['a fractional movieId', '1.5'],
      ['a repeated movieId', ['1', '2']],
      ['a hex movieId', '0x10'],
      ['an exponent movieId', '1e3'],
      ['a movieId with a leading space', ' 5'],
      ['a signed movieId', '+5'],
      ['movieId 0', '0'],
      ['a negative movieId', '-1'],
      ['a movieId above the Postgres integer range', '2147483648'],
      ['an empty movieId', ''],
    ])('should reject %s with 400', async (_label, movieId) => {
      await expect(
        transformQuery({ date: '2027-01-10', movieId }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  it('should reject an unknown query key with 400', async () => {
    await expect(
      transformQuery({ date: '2027-01-10', genre: 'drama' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
