import { OmitType, PartialType } from '@nestjs/mapped-types';
import { CreateUserDto } from './create-user.dto';

// isAdmin is left out: roles change only through PATCH /user/:id/role,
// which guards the last admin.
export class UpdateUserDto extends PartialType(
  OmitType(CreateUserDto, ['isAdmin'] as const),
  { skipNullProperties: false },
) {}
