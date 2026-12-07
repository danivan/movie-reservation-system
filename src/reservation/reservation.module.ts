import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ReservationService } from './reservation.service';
import { ReservationController } from './reservation.controller';
import { Reservation } from './entities/reservation.entity';
import { ReservationSeat } from './entities/reservation-seat.entity';
import { Showtime } from 'src/showtime/entities/showtime.entity';
import { Seat } from 'src/auditorium/entities/seat.entity';

@Module({
  // Showtime and Seat are read inside the booking transaction; importing
  // their modules isn't needed.
  imports: [
    TypeOrmModule.forFeature([Reservation, ReservationSeat, Showtime, Seat]),
  ],
  controllers: [ReservationController],
  providers: [ReservationService],
  exports: [ReservationService],
})
export class ReservationModule {}
