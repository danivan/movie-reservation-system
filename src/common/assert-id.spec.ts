import { BadRequestException } from '@nestjs/common';
import { assertId } from './assert-id';

// Matches the whole message, not a substring of it.
const exactly = (message: string) =>
  new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);

const expectBadRequest = (fn: () => unknown, message: string) => {
  expect(fn).toThrow(BadRequestException);
  expect(fn).toThrow(exactly(message));
};

describe('assertId', () => {
  it.each([1, 2147483647])('should accept the id %p', (value) => {
    expect(() => assertId('showtimeId', value)).not.toThrow();
  });

  it.each<[string, unknown]>([
    ['0', 0],
    ['a negative id', -1],
    ['2147483648, above the Postgres integer range', 2147483648],
    ['a fractional id', 1.5],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['a numeric string', '1'],
    ['null', null],
    ['undefined', undefined],
    ['an array', [1]],
  ])('should reject %s with BadRequestException', (_label, value) => {
    expectBadRequest(
      () => assertId('showtimeId', value),
      'showtimeId must be an integer from 1 to 2147483647',
    );
  });

  it('should name the given field in the message', () => {
    expectBadRequest(
      () => assertId('userId', 0),
      'userId must be an integer from 1 to 2147483647',
    );
  });
});
