import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { validationPipeOptions } from 'src/validation-pipe.options';
import { UpdateAuditoriumDto } from './update-auditorium.dto';

describe('UpdateAuditoriumDto', () => {
  const pipe = new ValidationPipe(validationPipeOptions);
  const transform = (body: unknown) =>
    pipe.transform(body, { type: 'body', metatype: UpdateAuditoriumDto });

  it('should accept and trim a new name', async () => {
    await expect(transform({ name: ' Hall 2 ' })).resolves.toEqual({
      name: 'Hall 2',
    });
  });

  it('should accept a 100-char name', async () => {
    const name = 'x'.repeat(100);

    await expect(transform({ name })).resolves.toEqual({ name });
  });

  it('should accept an empty body (the service rejects it)', async () => {
    await expect(transform({})).resolves.toEqual({});
  });

  // The layout is fixed at creation; rows/seatsPerRow are unknown fields.
  it.each<[string, Record<string, unknown>]>([
    ['rows', { rows: 5 }],
    ['seatsPerRow', { seatsPerRow: 5 }],
    ['a null name', { name: null }],
    ['an empty name', { name: '' }],
    ['a whitespace-only name', { name: '   ' }],
    ['a 101-char name', { name: 'x'.repeat(101) }],
    ['a NUL in the name', { name: 'a\u0000b' }],
    ['a non-string name', { name: 7 }],
  ])('should reject %s with 400', async (_label, body) => {
    await expect(transform(body)).rejects.toBeInstanceOf(BadRequestException);
  });
});
