import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { QueryFailedError, Repository } from 'typeorm';
import { NO_NUL } from 'src/common/string-validation';
import {
  CreateAuditoriumDto,
  MAX_ROWS,
  MAX_SEATS_PER_ROW,
} from './dto/create-auditorium.dto';
import { UpdateAuditoriumDto } from './dto/update-auditorium.dto';
import { Auditorium } from './entities/auditorium.entity';
import { Seat } from './entities/seat.entity';

type AuditoriumAction = 'create' | 'read' | 'update' | 'remove';

// Service-level copies of the DTO rules, for callers that skip the pipe.
// The name is expected already trimmed (the DTO trims it).
const assertName = (name: unknown): void => {
  if (typeof name !== 'string' || name.trim() === '' || name.length > 100) {
    throw new BadRequestException('name must be 1-100 characters');
  }
  if (!NO_NUL.test(name)) {
    throw new BadRequestException('name must not contain NUL characters');
  }
};

const assertLayoutSize = (field: string, value: unknown, max: number): void => {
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
};

@Injectable()
export class AuditoriumService {
  private readonly logger = new Logger(AuditoriumService.name);

  constructor(
    @InjectRepository(Auditorium)
    private auditoriumRepository: Repository<Auditorium>,
  ) {}

  // Creates the auditorium and its rows x seatsPerRow seats in one
  // transaction, so an auditorium never exists with a partial layout.
  async create(dto: CreateAuditoriumDto): Promise<Auditorium> {
    const { name, rows, seatsPerRow } = dto;
    // The DTO only guards HTTP callers. Checked before any work: an
    // unbounded layout would build millions of seat objects in memory.
    assertName(name);
    assertLayoutSize('rows', rows, MAX_ROWS);
    assertLayoutSize('seatsPerRow', seatsPerRow, MAX_SEATS_PER_ROW);
    try {
      return await this.auditoriumRepository.manager.transaction(
        async (manager) => {
          const auditoriums = manager.getRepository(Auditorium);
          const auditorium = await auditoriums.save(
            auditoriums.create({ name, rows, seatsPerRow }),
          );

          const seats: Partial<Seat>[] = [];
          for (let row = 1; row <= rows; row++) {
            for (let number = 1; number <= seatsPerRow; number++) {
              seats.push({ auditoriumId: auditorium.id, row, number });
            }
          }
          await manager.getRepository(Seat).insert(seats);

          return auditorium;
        },
      );
    } catch (error) {
      throw this.toHttpError(error, 'create');
    }
  }

  async findAll(): Promise<Auditorium[]> {
    try {
      return await this.auditoriumRepository.find({
        order: { name: 'ASC', id: 'ASC' },
      });
    } catch (error) {
      throw this.toHttpError(error, 'read');
    }
  }

  // With its seats, ordered by row then number.
  async findOne(id: number): Promise<Auditorium> {
    let auditorium: Auditorium | null;
    try {
      auditorium = await this.auditoriumRepository.findOne({
        where: { id },
        relations: { seats: true },
        order: { seats: { row: 'ASC', number: 'ASC' } },
      });
    } catch (error) {
      throw this.toHttpError(error, 'read');
    }
    if (!auditorium) {
      throw new NotFoundException(`Auditorium with ID ${id} not found`);
    }
    return auditorium;
  }

  async update(id: number, dto: UpdateAuditoriumDto): Promise<Auditorium> {
    if (dto.name === undefined) {
      throw new BadRequestException('No fields to update');
    }
    assertName(dto.name);

    await this.findExisting(id);

    try {
      // Allow-list: the layout (rows, seatsPerRow) never changes here.
      await this.auditoriumRepository.update(id, { name: dto.name });
    } catch (error) {
      throw this.toHttpError(error, 'update');
    }

    return this.findOne(id);
  }

  // Deletes the auditorium; its seats go with it (ON DELETE CASCADE). Any
  // showtime, past or future, blocks it (ON DELETE RESTRICT -> 409).
  async remove(id: number): Promise<void> {
    await this.findExisting(id);

    try {
      await this.auditoriumRepository.delete(id);
    } catch (error) {
      throw this.toHttpError(error, 'remove');
    }
  }

  // Existence check without loading the seats.
  private async findExisting(id: number): Promise<void> {
    let exists: boolean;
    try {
      exists = await this.auditoriumRepository.existsBy({ id });
    } catch (error) {
      throw this.toHttpError(error, 'read');
    }
    if (!exists) {
      throw new NotFoundException(`Auditorium with ID ${id} not found`);
    }
  }

  // Maps a DB failure to an HTTP error. Logs only the error's name, message
  // and stack, never TypeORM's query or parameters. `name` is the only
  // unique column (the seat key is generated), so 23505 means a taken name.
  // 23503 on remove means showtimes still reference the auditorium.
  private toHttpError(error: unknown, action: AuditoriumAction): HttpException {
    if (error instanceof HttpException) {
      return error;
    }
    const code =
      error instanceof QueryFailedError
        ? (error.driverError as { code?: string } | undefined)?.code
        : undefined;
    if (code === '23505') {
      return new ConflictException(
        'An auditorium with this name already exists',
      );
    }
    if (code === '23503' && action === 'remove') {
      return new ConflictException(
        'Auditorium has showtimes or reservations and cannot be deleted',
      );
    }

    const e: Pick<Error, 'name' | 'message' | 'stack'> =
      error instanceof Error
        ? error
        : { name: 'Error', message: 'Non-Error thrown' };
    this.logger.error(
      `Failed to ${action} auditorium: ${e.name}: ${e.message}`,
      e.stack,
    );
    return new InternalServerErrorException(`Failed to ${action} auditorium`);
  }
}
