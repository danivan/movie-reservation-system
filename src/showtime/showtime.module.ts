import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ShowtimeService } from './showtime.service';
import { ShowtimeController } from './showtime.controller';
import { Showtime } from './entities/showtime.entity';
import { Movie } from 'src/movie/entities/movie.entity';
import { Auditorium } from 'src/auditorium/entities/auditorium.entity';

@Module({
  // Movie and Auditorium repositories for the existence checks; importing
  // their modules isn't needed.
  imports: [TypeOrmModule.forFeature([Showtime, Movie, Auditorium])],
  controllers: [ShowtimeController],
  providers: [ShowtimeService],
})
export class ShowtimeModule {}
