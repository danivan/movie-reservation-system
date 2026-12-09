import { BadRequestException } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsInt, Max, Min, ValidateIf } from 'class-validator';
import { toIntIfDigits } from './query-transform';

export const DEFAULT_PAGE = 1;
export const MAX_PAGE = 10_000;
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;

// No initializers: the defaults are applied by resolvePagination.
export class PaginationQueryDto {
  @ValidateIf((_, v) => v !== undefined)
  @Transform(toIntIfDigits)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE)
  page?: number;

  @ValidateIf((_, v) => v !== undefined)
  @Transform(toIntIfDigits)
  @IsInt()
  @Min(1)
  @Max(MAX_LIMIT)
  limit?: number;
}

export interface Paginated<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
}

// Service-level copy of the DTO rules, for callers that skip the pipe.
const resolveInt = (
  field: string,
  value: unknown,
  fallback: number,
  max: number,
): number => {
  if (value === undefined) {
    return fallback;
  }
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > max
  ) {
    throw new BadRequestException(
      `${field} must be an integer from 1 to ${max}`,
    );
  }
  return value;
};

export const resolvePagination = (query: {
  page?: unknown;
  limit?: unknown;
}): { page: number; limit: number; offset: number } => {
  const page = resolveInt('page', query.page, DEFAULT_PAGE, MAX_PAGE);
  const limit = resolveInt('limit', query.limit, DEFAULT_LIMIT, MAX_LIMIT);
  return { page, limit, offset: (page - 1) * limit };
};
