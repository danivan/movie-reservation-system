import {
  Body,
  ClassSerializerInterceptor,
  Controller,
  Delete,
  Get,
  Patch,
  Post,
  Query,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { ShowtimeService } from './showtime.service';
import { CreateShowtimeDto } from './dto/create-showtime.dto';
import { UpdateShowtimeDto } from './dto/update-showtime.dto';
import { FindShowtimesQueryDto } from './dto/find-showtimes-query.dto';
import { Role } from 'src/types';
import { Roles } from 'src/decorators/role.decorator';
import { Public } from 'src/decorators/public.decorator';
import { IdParam } from 'src/decorators/id-param.decorator';

@Controller('showtime')
@UseInterceptors(ClassSerializerInterceptor)
export class ShowtimeController {
  constructor(private readonly showtimeService: ShowtimeService) {}

  @Post()
  @Roles(Role.ADMIN)
  create(@Body() createShowtimeDto: CreateShowtimeDto) {
    return this.showtimeService.create(createShowtimeDto);
  }

  @Get()
  @Public()
  // Opt-in per route, same limit as GET /movie (per client IP, in-memory).
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 100, ttl: 60_000 } })
  findAll(@Query() query: FindShowtimesQueryDto) {
    return this.showtimeService.findAll(query);
  }

  @Get(':id')
  @Public()
  findOne(@IdParam() id: number) {
    return this.showtimeService.findOne(id);
  }

  @Get(':id/seats')
  @Public()
  // Up to 5000 joined rows per call: same limit as GET /showtime.
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 100, ttl: 60_000 } })
  findSeats(@IdParam() id: number) {
    return this.showtimeService.findSeats(id);
  }

  @Patch(':id')
  @Roles(Role.ADMIN)
  update(@IdParam() id: number, @Body() updateShowtimeDto: UpdateShowtimeDto) {
    return this.showtimeService.update(id, updateShowtimeDto);
  }

  @Delete(':id')
  @Roles(Role.ADMIN)
  remove(@IdParam() id: number) {
    return this.showtimeService.remove(id);
  }
}
