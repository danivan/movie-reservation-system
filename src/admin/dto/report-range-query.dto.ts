import { IsISO8601, IsString, Matches } from 'class-validator';
import { PaginationQueryDto } from 'src/common/pagination';
import { DATE_PATTERN } from 'src/showtime/dto/find-showtimes-query.dto';

export class ReportRangeQueryDto extends PaginationQueryDto {
  // The regex fixes the format; strict ISO 8601 rejects impossible dates
  // such as 2030-02-30.
  @IsString()
  @Matches(DATE_PATTERN, { message: 'from must be in YYYY-MM-DD format' })
  @IsISO8601({ strict: true })
  from: string;

  @IsString()
  @Matches(DATE_PATTERN, { message: 'to must be in YYYY-MM-DD format' })
  @IsISO8601({ strict: true })
  to: string;
}
