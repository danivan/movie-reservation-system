import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Reservation } from 'src/reservation/entities/reservation.entity';
import { ReservationModule } from 'src/reservation/reservation.module';
import { Showtime } from 'src/showtime/entities/showtime.entity';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';

@Module({
  // Reports read Reservation and Showtime directly; ReservationModule
  // provides ReservationService for the reservation views.
  imports: [
    TypeOrmModule.forFeature([Reservation, Showtime]),
    ReservationModule,
  ],
  controllers: [AdminController],
  providers: [AdminService],
})
export class AdminModule {}
