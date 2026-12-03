import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { validationPipeOptions } from 'src/validation-pipe.options';
import { CreateShowtimeDto } from './create-showtime.dto';

describe('CreateShowtimeDto', () => {
  const pipe = new ValidationPipe(validationPipeOptions);
  const transform = (body: unknown) =>
    pipe.transform(body, { type: 'body', metatype: CreateShowtimeDto });

  const valid = {
    movieId: 1,
    auditoriumId: 3,
    startsAt: '2027-01-10T18:00:00Z',
    price: '12.50',
  };

  it('should accept a valid body unchanged, with startsAt and price as strings', async () => {
    await expect(transform(valid)).resolves.toEqual(valid);
  });

  it.each([
    '2027-01-10T18:00:00Z',
    '2027-01-10T18:00:00.000Z',
    '2027-01-10T20:00:00+02:00',
    '2027-01-10T12:30:00-05:30',
  ])('should accept startsAt %p with an explicit offset', async (startsAt) => {
    await expect(transform({ ...valid, startsAt })).resolves.toMatchObject({
      startsAt,
    });
  });

  it.each(['0', '12', '12.5', '12.50', '99999999.99'])(
    'should accept the price %p',
    async (price) => {
      await expect(transform({ ...valid, price })).resolves.toMatchObject({
        price,
      });
    },
  );

  it.each([
    ['movieId', 1],
    ['movieId', 2147483647],
    ['auditoriumId', 1],
    ['auditoriumId', 2147483647],
  ])('should accept %s %p', async (field, value) => {
    await expect(
      transform({ ...valid, [field]: value }),
    ).resolves.toMatchObject({ [field]: value });
  });

  it.each<[string, Record<string, unknown>]>([
    ['a missing movieId', { movieId: undefined }],
    ['movieId 0', { movieId: 0 }],
    ['movieId -1', { movieId: -1 }],
    ['movieId 1.5', { movieId: 1.5 }],
    ['movieId 2147483648', { movieId: 2147483648 }],
    ['movieId as a string', { movieId: '1' }],
    ['movieId null', { movieId: null }],
    ['a missing auditoriumId', { auditoriumId: undefined }],
    ['auditoriumId 0', { auditoriumId: 0 }],
    ['auditoriumId 2147483648', { auditoriumId: 2147483648 }],
    ['auditoriumId as a string', { auditoriumId: '3' }],
    ['auditoriumId null', { auditoriumId: null }],
    ['a missing startsAt', { startsAt: undefined }],
    ['startsAt without an offset', { startsAt: '2027-01-10T18:00:00' }],
    ['startsAt as a bare date', { startsAt: '2027-01-10' }],
    ['startsAt with a +hhmm offset', { startsAt: '2027-01-10T18:00:00+0200' }],
    ['an impossible startsAt date', { startsAt: '2027-02-30T18:00:00Z' }],
    ['a non-date startsAt', { startsAt: 'tomorrow' }],
    ['startsAt as a number', { startsAt: 1799604000000 }],
    ['startsAt null', { startsAt: null }],
    ['a missing price', { price: undefined }],
    ['price as a number', { price: 12.5 }],
    ['price with 3 decimals', { price: '12.505' }],
    ['a negative price', { price: '-1' }],
    ['price in exponent form', { price: '1e3' }],
    ['a 9-digit price', { price: '123456789' }],
    ['price with a trailing dot', { price: '12.' }],
    ['price without an integer part', { price: '.5' }],
    ['an empty price', { price: '' }],
    ['price with surrounding space', { price: ' 12' }],
    ['price null', { price: null }],
    ['a client-supplied endsAt', { endsAt: '2027-01-10T20:00:00Z' }],
    ['an unknown field', { id: 5 }],
  ])('should reject %s with 400', async (_label, override) => {
    await expect(transform({ ...valid, ...override })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});
