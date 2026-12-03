import { PartialType, PickType } from '@nestjs/mapped-types';
import { CreateAuditoriumDto } from './create-auditorium.dto';

// Only the name: the seat layout is fixed at creation, because showtimes
// and reservations will reference individual seats.
export class UpdateAuditoriumDto extends PartialType(
  PickType(CreateAuditoriumDto, ['name'] as const),
  { skipNullProperties: false },
) {}
