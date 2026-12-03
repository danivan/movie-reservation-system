import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { validationPipeOptions } from 'src/validation-pipe.options';
import { CreateAuditoriumDto } from './create-auditorium.dto';

describe('CreateAuditoriumDto', () => {
  const pipe = new ValidationPipe(validationPipeOptions);
  const transform = (metatype: new () => object, body: unknown) =>
    pipe.transform(body, { type: 'body', metatype });

  const valid = { name: 'Hall 1', rows: 10, seatsPerRow: 12 };

  describe('validation', () => {
    it('should accept a valid body', async () => {
      await expect(transform(CreateAuditoriumDto, valid)).resolves.toEqual(
        valid,
      );
    });

    it('should trim the name', async () => {
      await expect(
        transform(CreateAuditoriumDto, { ...valid, name: '  Hall 1 ' }),
      ).resolves.toMatchObject({ name: 'Hall 1' });
    });

    it.each([
      [1, 1],
      [50, 100],
    ])(
      'should accept the layout bounds rows=%p seatsPerRow=%p',
      async (rows, seatsPerRow) => {
        await expect(
          transform(CreateAuditoriumDto, { ...valid, rows, seatsPerRow }),
        ).resolves.toMatchObject({ rows, seatsPerRow });
      },
    );

    it.each<[string, Record<string, unknown>]>([
      ['a missing name', { name: undefined }],
      ['an empty name', { name: '' }],
      ['a whitespace-only name', { name: '   ' }],
      ['a 101-char name', { name: 'x'.repeat(101) }],
      ['a NUL in the name', { name: 'a\u0000b' }],
      ['a non-string name', { name: 7 }],
      ['rows 0', { rows: 0 }],
      ['rows 51', { rows: 51 }],
      ['rows 1.5', { rows: 1.5 }],
      ['rows as a string', { rows: '10' }],
      ['rows null', { rows: null }],
      ['seatsPerRow 0', { seatsPerRow: 0 }],
      ['seatsPerRow 101', { seatsPerRow: 101 }],
      ['seatsPerRow as a string', { seatsPerRow: '12' }],
      ['seatsPerRow null', { seatsPerRow: null }],
      ['a missing seatsPerRow', { seatsPerRow: undefined }],
      ['a null name', { name: null }],
      ['an unknown field', { capacity: 120 }],
    ])('should reject %s with 400', async (_label, override) => {
      await expect(
        transform(CreateAuditoriumDto, { ...valid, ...override }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('should accept a 100-char name', async () => {
      const name = 'x'.repeat(100);

      await expect(
        transform(CreateAuditoriumDto, { ...valid, name }),
      ).resolves.toMatchObject({ name });
    });
  });
});
