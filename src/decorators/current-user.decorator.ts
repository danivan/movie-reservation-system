import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { AuthUser } from 'src/types';

// The authenticated caller, as set by JwtStrategy.validate. Only meaningful
// on routes that are not @Public().
export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthUser =>
    ctx.switchToHttp().getRequest().user,
);
