import { TransformFnParams } from 'class-transformer';

// Query values arrive as strings. Only plain decimal digits become a
// number; anything else stays as-is and fails @IsInt.
export const toIntIfDigits = ({ value }: TransformFnParams): unknown =>
  typeof value === 'string' && /^\d{1,10}$/.test(value) ? Number(value) : value;
