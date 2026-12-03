import { Transform } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { NO_NUL, NO_NUL_OPTIONS, trim } from 'src/common/string-validation';

// Upper bounds keep one create to at most 5000 seats (a single bulk INSERT).
export const MAX_ROWS = 50;
export const MAX_SEATS_PER_ROW = 100;

export class CreateAuditoriumDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  @Matches(NO_NUL, NO_NUL_OPTIONS)
  name: string;

  @IsInt()
  @Min(1)
  @Max(MAX_ROWS)
  rows: number;

  @IsInt()
  @Min(1)
  @Max(MAX_SEATS_PER_ROW)
  seatsPerRow: number;
}
