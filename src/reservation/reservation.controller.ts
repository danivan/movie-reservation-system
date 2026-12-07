import {
  Body,
  ClassSerializerInterceptor,
  Controller,
  Get,
  Patch,
  Post,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { ReservationService } from './reservation.service';
import { CreateReservationDto } from './dto/create-reservation.dto';
import { AuthUser } from 'src/types';
import { IdParam } from 'src/decorators/id-param.decorator';
import { CurrentUser } from 'src/decorators/current-user.decorator';

// Every route needs a JWT (none is @Public). Ownership is checked in the
// service: another user's reservation is a 404.
@Controller('reservation')
@UseInterceptors(ClassSerializerInterceptor)
export class ReservationController {
  constructor(private readonly reservationService: ReservationService) {}

  @Post()
  // Opt-in per route (per client IP, in-memory, per app instance).
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  create(
    @Body() createReservationDto: CreateReservationDto,
    @CurrentUser() requester: AuthUser,
  ) {
    return this.reservationService.create(createReservationDto, requester);
  }

  // Declared before ':id' so 'me' is not matched as an id.
  @Get('me')
  findMine(@CurrentUser() requester: AuthUser) {
    return this.reservationService.findMine(requester);
  }

  @Get(':id')
  findOne(@IdParam() id: number, @CurrentUser() requester: AuthUser) {
    return this.reservationService.findOneAsRequester(id, requester);
  }

  @Patch(':id/cancel')
  cancel(@IdParam() id: number, @CurrentUser() requester: AuthUser) {
    return this.reservationService.cancel(id, requester);
  }
}
