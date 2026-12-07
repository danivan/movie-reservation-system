import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { validationPipeOptions } from 'src/validation-pipe.options';
import {
  CreateReservationDto,
  MAX_SEATS_PER_RESERVATION,
} from './create-reservation.dto';

describe('CreateReservationDto', () => {
  const pipe = new ValidationPipe(validationPipeOptions);
  const transform = (body: unknown) =>
    pipe.transform(body, { type: 'body', metatype: CreateReservationDto });

  const valid = { showtimeId: 10, seatIds: [101, 102] };

  it('should export MAX_SEATS_PER_RESERVATION as 10', () => {
    expect(MAX_SEATS_PER_RESERVATION).toBe(10);
  });

  it('should accept a valid body unchanged', async () => {
    await expect(transform(valid)).resolves.toEqual(valid);
  });

  it('should return an instance of CreateReservationDto', async () => {
    await expect(transform(valid)).resolves.toBeInstanceOf(
      CreateReservationDto,
    );
  });

  it.each([1, 2147483647])('should accept showtimeId %p', async (id) => {
    const result = await transform({ ...valid, showtimeId: id });

    expect(result).toMatchObject({ showtimeId: id });
  });

  it.each<[string, number[]]>([
    ['a single seat', [5]],
    ['10 seats (the maximum)', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]],
    ['seat id 1', [1]],
    ['seat id 2147483647', [2147483647]],
    ['seat ids in any order', [30, 4, 17]],
  ])('should accept %s', async (_label, seatIds) => {
    await expect(transform({ ...valid, seatIds })).resolves.toMatchObject({
      seatIds,
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ['a missing showtimeId', { showtimeId: undefined }],
    ['showtimeId 0', { showtimeId: 0 }],
    ['showtimeId -1', { showtimeId: -1 }],
    ['showtimeId 1.5', { showtimeId: 1.5 }],
    ['showtimeId 2147483648', { showtimeId: 2147483648 }],
    ['showtimeId as a string', { showtimeId: '10' }],
    ['showtimeId null', { showtimeId: null }],
    ['showtimeId NaN', { showtimeId: NaN }],
    ['a missing seatIds', { seatIds: undefined }],
    ['seatIds null', { seatIds: null }],
    ['an empty seatIds', { seatIds: [] }],
    ['11 seats', { seatIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] }],
    ['a duplicate seat id', { seatIds: [101, 102, 101] }],
    ['seatIds as a number', { seatIds: 101 }],
    ['seatIds as a string', { seatIds: '101,102' }],
    ['seatIds as an object', { seatIds: { 0: 101 } }],
    ['seat id 0', { seatIds: [101, 0] }],
    ['a negative seat id', { seatIds: [-1] }],
    ['a fractional seat id', { seatIds: [1.5] }],
    ['seat id 2147483648', { seatIds: [2147483648] }],
    ['a seat id as a string', { seatIds: ['101'] }],
    ['a null seat id', { seatIds: [null] }],
    ['a nested array seat id', { seatIds: [[101]] }],
    ['an unknown field', { userId: 5 }],
    ['a client-supplied totalPrice', { totalPrice: '0.01' }],
    ['a client-supplied status', { status: 'cancelled' }],
  ])('should reject %s with 400', async (_label, override) => {
    await expect(transform({ ...valid, ...override })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});
