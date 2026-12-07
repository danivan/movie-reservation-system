import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsInt,
  Max,
  Min,
} from 'class-validator';
import { MAX_PG_INTEGER } from 'src/showtime/dto/create-showtime.dto';

export const MAX_SEATS_PER_RESERVATION = 10;

export class CreateReservationDto {
  @IsInt()
  @Min(1)
  @Max(MAX_PG_INTEGER)
  showtimeId: number;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_SEATS_PER_RESERVATION)
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(MAX_PG_INTEGER, { each: true })
  seatIds: number[];
}
