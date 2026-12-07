import { IsIn, IsISO8601, IsString, Matches } from 'class-validator';
import { DATE_PATTERN } from 'src/showtime/dto/find-showtimes-query.dto';

export const REVENUE_GROUP_BY = ['day', 'movie'] as const;
export type RevenueGroupBy = (typeof REVENUE_GROUP_BY)[number];

// Not paginated: page and limit are rejected as unknown fields.
export class RevenueReportQueryDto {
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

  @IsIn(REVENUE_GROUP_BY)
  groupBy: RevenueGroupBy;
}
