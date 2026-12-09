import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsISO8601,
  IsInt,
  IsString,
  Matches,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import { PaginationQueryDto } from 'src/common/pagination';
import { toIntIfDigits } from 'src/common/query-transform';
import { MAX_PG_INTEGER } from 'src/showtime/dto/create-showtime.dto';
import { DATE_PATTERN } from 'src/showtime/dto/find-showtimes-query.dto';
import { ReservationStatus } from 'src/types';

export class FindAdminReservationsQueryDto extends PaginationQueryDto {
  // The regex fixes the format; strict ISO 8601 rejects impossible dates
  // such as 2030-02-30.
  @ValidateIf((_, v) => v !== undefined)
  @IsString()
  @Matches(DATE_PATTERN, { message: 'from must be in YYYY-MM-DD format' })
  @IsISO8601({ strict: true })
  from?: string;

  @ValidateIf((_, v) => v !== undefined)
  @IsString()
  @Matches(DATE_PATTERN, { message: 'to must be in YYYY-MM-DD format' })
  @IsISO8601({ strict: true })
  to?: string;

  @ValidateIf((_, v) => v !== undefined)
  @Transform(toIntIfDigits)
  @IsInt()
  @Min(1)
  @Max(MAX_PG_INTEGER)
  showtimeId?: number;

  @ValidateIf((_, v) => v !== undefined)
  @Transform(toIntIfDigits)
  @IsInt()
  @Min(1)
  @Max(MAX_PG_INTEGER)
  userId?: number;

  @ValidateIf((_, v) => v !== undefined)
  @IsEnum(ReservationStatus)
  status?: ReservationStatus;
}
