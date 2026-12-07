import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { QueryFailedError, Repository } from 'typeorm';
import { User } from './entities/user.entity';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { AuthUser } from 'src/types';

// Advisory lock key that serialises every change which can remove an admin.
export const ADMIN_LOCK_KEY = 'user:admins';

type UserAction = 'create' | 'read' | 'update' | 'remove';

// What update() may write; isAdmin and id are deliberately absent.
const UPDATABLE_FIELDS = [
  'firstname',
  'lastname',
  'email',
  'password',
] as const;

@Injectable()
export class UserService {
  private readonly logger = new Logger(UserService.name);
  private readonly saltRounds: number;

  constructor(
    @InjectRepository(User)
    private userRepository: Repository<User>,
    configService: ConfigService,
  ) {
    const raw = configService.get<string>('JWT_SALT_OR_ROUNDS');
    if (raw === undefined || raw === '') {
      this.saltRounds = 10;
      return;
    }
    const rounds = Number(raw);
    if (!/^\d+$/.test(raw) || rounds < 10 || rounds > 15) {
      throw new Error(
        'JWT_SALT_OR_ROUNDS must be an integer between 10 and 15',
      );
    }
    this.saltRounds = rounds;
  }

  async hashPassword(plain: string): Promise<string> {
    return bcrypt.hash(plain, this.saltRounds);
  }

  async create(createUserDto: CreateUserDto): Promise<User> {
    try {
      const user = this.userRepository.create({
        ...createUserDto,
        password: await this.hashPassword(createUserDto.password),
      });
      return await this.userRepository.save(user);
    } catch (error) {
      throw this.toHttpError(error, 'create');
    }
  }

  async findAll(): Promise<User[]> {
    try {
      return await this.userRepository.find();
    } catch (error) {
      throw this.toHttpError(error, 'read');
    }
  }

  async findById(id: number): Promise<User | null> {
    try {
      return await this.userRepository.findOneBy({ id });
    } catch (error) {
      throw this.toHttpError(error, 'read');
    }
  }

  async findOne(id: number): Promise<User> {
    const user = await this.findById(id);
    if (!user) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }
    return user;
  }

  // Admins may read any account; everyone else only their own. Decided
  // before the lookup, so a non-admin can't probe which ids exist.
  async findOneAsRequester(id: number, requester: AuthUser): Promise<User> {
    if (!requester.isAdmin && requester.id !== id) {
      throw new ForbiddenException('You can only view your own account');
    }
    return this.findOne(id);
  }

  async findOneByEmail(email: string): Promise<User | null> {
    try {
      return await this.userRepository.findOneBy({ email });
    } catch (error) {
      throw this.toHttpError(error, 'read');
    }
  }

  async countAdmins(): Promise<number> {
    try {
      return await this.userRepository.countBy({ isAdmin: true });
    } catch (error) {
      throw this.toHttpError(error, 'read');
    }
  }

  async update(id: number, updateUserDto: UpdateUserDto): Promise<User> {
    // Only allow-listed fields count, so a runtime { isAdmin } alone is a
    // 400 here rather than an empty UPDATE (500).
    if (UPDATABLE_FIELDS.every((key) => updateUserDto[key] === undefined)) {
      throw new BadRequestException('No fields to update');
    }

    const { password } = updateUserDto;
    if (
      password !== undefined &&
      (typeof password !== 'string' || password === '')
    ) {
      throw new BadRequestException('password must not be empty');
    }

    await this.findOne(id);

    try {
      // Allow-list, not a spread: the DTO type only protects HTTP callers,
      // and isAdmin/id must never change here (roles go through setRole).
      const data: Partial<User> = {};
      for (const key of ['firstname', 'lastname', 'email'] as const) {
        if (updateUserDto[key] !== undefined) {
          data[key] = updateUserDto[key];
        }
      }
      if (password !== undefined) {
        data.password = await this.hashPassword(password);
      }
      await this.userRepository.update(id, data);
    } catch (error) {
      throw this.toHttpError(error, 'update');
    }

    return this.findOne(id);
  }

  // Promotes or demotes a user. Demoting the last admin gives 409, so the
  // system always keeps at least one.
  async setRole(id: number, isAdmin: boolean): Promise<User> {
    // The DTO only guards HTTP callers. A truthy non-boolean would skip the
    // last-admin check, and TypeORM would then store it as false.
    if (typeof isAdmin !== 'boolean') {
      throw new BadRequestException('isAdmin must be a boolean');
    }
    try {
      return await this.inAdminLock(async (users) => {
        const user = await users.findOneBy({ id });
        if (!user) {
          throw new NotFoundException(`User with ID ${id} not found`);
        }
        if (user.isAdmin === isAdmin) {
          return user;
        }
        if (!isAdmin) {
          await this.assertNotLastAdmin(users, 'demote');
        }
        await users.update(id, { isAdmin });
        user.isAdmin = isAdmin;
        return user;
      });
    } catch (error) {
      throw this.toHttpError(error, 'update');
    }
  }

  async remove(id: number): Promise<void> {
    try {
      await this.inAdminLock(async (users) => {
        const user = await users.findOneBy({ id });
        if (!user) {
          throw new NotFoundException(`User with ID ${id} not found`);
        }
        if (user.isAdmin) {
          await this.assertNotLastAdmin(users, 'delete');
        }
        await users.delete(id);
      });
    } catch (error) {
      throw this.toHttpError(error, 'remove');
    }
  }

  // Runs `work` in a READ COMMITTED transaction under a transaction-scoped
  // advisory lock, so two concurrent demotions or deletions can't each see
  // the other admin and together remove the last two. READ COMMITTED (not
  // stricter) so the count sees rows committed while waiting on the lock.
  private inAdminLock<T>(
    work: (users: Repository<User>) => Promise<T>,
  ): Promise<T> {
    return this.userRepository.manager.transaction(
      'READ COMMITTED',
      async (manager) => {
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          ADMIN_LOCK_KEY,
        ]);
        return work(manager.getRepository(User));
      },
    );
  }

  // Call only when the target user is an admin: the count includes them.
  private async assertNotLastAdmin(
    users: Repository<User>,
    action: 'demote' | 'delete',
  ): Promise<void> {
    if ((await users.countBy({ isAdmin: true })) <= 1) {
      throw new ConflictException(`Cannot ${action} the last admin`);
    }
  }

  // Maps a DB failure to an HTTP error. Logs only the error's name, message
  // and stack: TypeORM's query/parameters hold the email and hash.
  // A 23503 on remove means reservations reference the user (RESTRICT).
  private toHttpError(error: unknown, action: UserAction): HttpException {
    if (error instanceof HttpException) {
      return error;
    }
    const code =
      error instanceof QueryFailedError
        ? (error.driverError as { code?: string } | undefined)?.code
        : undefined;
    if (code === '23505') {
      return new ConflictException('Email already in use');
    }
    if (code === '23503' && action === 'remove') {
      return new ConflictException(
        'User has reservations and cannot be deleted',
      );
    }

    const e: Pick<Error, 'name' | 'message' | 'stack'> =
      error instanceof Error
        ? error
        : { name: 'Error', message: 'Non-Error thrown' };
    this.logger.error(
      `Failed to ${action} user: ${e.name}: ${e.message}`,
      e.stack,
    );
    return new InternalServerErrorException(`Failed to ${action} user`);
  }
}
