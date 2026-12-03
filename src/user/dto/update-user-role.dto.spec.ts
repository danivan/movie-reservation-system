import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { validationPipeOptions } from 'src/validation-pipe.options';
import { UpdateUserRoleDto } from './update-user-role.dto';

describe('UpdateUserRoleDto', () => {
  const pipe = new ValidationPipe(validationPipeOptions);
  const transform = (body: unknown) =>
    pipe.transform(body, { type: 'body', metatype: UpdateUserRoleDto });

  it.each([true, false])('should accept isAdmin %p', async (isAdmin) => {
    await expect(transform({ isAdmin })).resolves.toEqual({ isAdmin });
  });

  // No implicit conversion: "false" must not become a truthy promotion.
  it.each([
    ['missing', {}],
    ['null', { isAdmin: null }],
    ['the string "false"', { isAdmin: 'false' }],
    ['the string "true"', { isAdmin: 'true' }],
    ['1', { isAdmin: 1 }],
    ['0', { isAdmin: 0 }],
  ])('should reject isAdmin %s', async (_label, body) => {
    await expect(transform(body)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('should reject unknown fields', async () => {
    await expect(
      transform({ isAdmin: true, email: 'x@y.dev' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
