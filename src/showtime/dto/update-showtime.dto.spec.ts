import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { validationPipeOptions } from 'src/validation-pipe.options';
import { UpdateShowtimeDto } from './update-showtime.dto';

describe('UpdateShowtimeDto', () => {
  const pipe = new ValidationPipe(validationPipeOptions);
  const transform = (body: unknown) =>
    pipe.transform(body, { type: 'body', metatype: UpdateShowtimeDto });

  it('should accept an empty body (the service rejects it)', async () => {
    await expect(transform({})).resolves.toEqual({});
  });

  it.each<[string, Record<string, unknown>]>([
    ['movieId', { movieId: 8 }],
    ['auditoriumId', { auditoriumId: 4 }],
    ['startsAt', { startsAt: '2027-02-01T09:30:00+01:00' }],
    ['price', { price: '15.00' }],
  ])('should accept a body with only %s', async (_label, body) => {
    await expect(transform(body)).resolves.toEqual(body);
  });

  // skipNullProperties: false, so null fails like any other bad value
  // instead of reaching a NOT NULL column.
  it.each<[string, Record<string, unknown>]>([
    ['movieId null', { movieId: null }],
    ['auditoriumId null', { auditoriumId: null }],
    ['startsAt null', { startsAt: null }],
    ['price null', { price: null }],
    ['movieId 0', { movieId: 0 }],
    ['movieId as a string', { movieId: '8' }],
    ['auditoriumId 2147483648', { auditoriumId: 2147483648 }],
    ['startsAt without an offset', { startsAt: '2027-02-01T09:30:00' }],
    ['price as a number', { price: 15 }],
    ['price with 3 decimals', { price: '15.001' }],
    ['a client-supplied endsAt', { endsAt: '2027-02-01T12:00:00Z' }],
    ['an unknown field', { id: 5 }],
  ])('should reject %s with 400', async (_label, body) => {
    await expect(transform(body)).rejects.toBeInstanceOf(BadRequestException);
  });
});
