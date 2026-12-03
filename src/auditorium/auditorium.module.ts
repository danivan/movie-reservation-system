import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuditoriumService } from './auditorium.service';
import { AuditoriumController } from './auditorium.controller';
import { Auditorium } from './entities/auditorium.entity';
import { Seat } from './entities/seat.entity';

@Module({
  imports: [TypeOrmModule.forFeature([Auditorium, Seat])],
  controllers: [AuditoriumController],
  providers: [AuditoriumService],
  exports: [AuditoriumService],
})
export class AuditoriumModule {}
