import { TransformationType, TransformFnParams } from 'class-transformer';
import { toIntIfDigits } from './query-transform';

const transform = (value: unknown) =>
  toIntIfDigits({
    value,
    key: 'id',
    obj: { id: value },
    type: TransformationType.PLAIN_TO_CLASS,
    options: {},
  } as TransformFnParams);

describe('toIntIfDigits', () => {
  it.each<[string, number]>([
    ['5', 5],
    ['0', 0],
    ['05', 5],
    ['0000000001', 1],
    ['2147483647', 2147483647],
    ['2147483648', 2147483648],
    ['9999999999', 9999999999],
  ])('should convert %p to the number %p', (raw, expected) => {
    expect(transform(raw)).toBe(expected);
  });

  it.each([
    ['an empty string', ''],
    ['11 digits', '12345678901'],
    ['a negative number', '-1'],
    ['a signed number', '+5'],
    ['a fraction', '1.5'],
    ['an exponent', '1e2'],
    ['a hex literal', '0x10'],
    ['a leading space', ' 5'],
    ['a trailing space', '5 '],
    ['a trailing newline', '5\n'],
    ['non-ASCII digits', '١٢'],
    ['letters', 'abc'],
    ['digits then letters', '12abc'],
  ])('should leave %s (%p) unchanged', (_label, raw) => {
    expect(transform(raw)).toBe(raw);
  });

  it.each<[string, unknown]>([
    ['a number', 5],
    ['undefined', undefined],
    ['null', null],
    ['a boolean', true],
  ])('should leave the non-string %s unchanged', (_label, value) => {
    expect(transform(value)).toBe(value);
  });

  it('should leave an array of digit strings (a repeated key) unchanged', () => {
    const repeated = ['1', '2'];

    expect(transform(repeated)).toBe(repeated);
  });
});
