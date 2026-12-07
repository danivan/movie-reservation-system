import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { QueryFailedError } from 'typeorm';
import { ADMIN_LOCK_KEY, UserService } from './user.service';
import { User } from './entities/user.entity';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { spyOnAllLogging } from '../../test/utils/spy-on-logging';

jest.mock('bcrypt');

describe('UserService', () => {
  let service: UserService;
  const mockUserRepository = {
    create: jest.fn(),
    save: jest.fn(),
    find: jest.fn(),
    findOneBy: jest.fn(),
    countBy: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    manager: { transaction: jest.fn() },
  };
  // setRole() and remove() work inside a transaction, through the
  // transaction's own repository. A separate mock, so a read or write on the
  // injected repository (outside the transaction and its lock) fails tests.
  const mockTxRepository = {
    findOneBy: jest.fn(),
    countBy: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  };
  const mockTxManager = {
    getRepository: jest.fn(),
    query: jest.fn(),
  };
  const mockConfigService = {
    get: jest.fn(),
  };

  const makeCreateUserDto = (
    overrides: Partial<CreateUserDto> = {},
  ): CreateUserDto => ({
    firstname: 'John',
    lastname: 'Doe',
    email: 'john@example.com',
    password: 'plain-password',
    ...overrides,
  });

  const makeUser = (overrides: Partial<User> = {}): User => ({
    id: 1,
    email: 'john@example.com',
    password: 'stored-hash',
    firstname: 'John',
    lastname: 'Doe',
    isAdmin: false,
    ...overrides,
  });

  // Makes the config mock return `value` for JWT_SALT_OR_ROUNDS; any other
  // key falls back to the default passed to get(key, default).
  const setSaltRounds = (value: string) => {
    mockConfigService.get.mockImplementation((key: string, def?: unknown) =>
      key === 'JWT_SALT_OR_ROUNDS' ? value : def,
    );
  };

  // Values a real INSERT/UPDATE would carry; they must never reach a client
  // or the log.
  const SECRET_EMAIL = 'secret@x.dev';
  const SECRET_HASH = '$2b$10$secret-hash-value';
  const DB_TEXT = 'connection refused at 10.0.0.5';

  // A TypeORM driver error as Postgres reports it, carrying the SQL
  // parameters (email + hash) like a real failed write.
  const queryFailed = (code: string, message: string) =>
    new QueryFailedError(
      'INSERT INTO "user" ...',
      [SECRET_EMAIL, SECRET_HASH],
      Object.assign(new Error(message), { code }),
    );

  const uniqueViolation = () =>
    queryFailed('23505', 'duplicate key value violates unique constraint');

  // Everything a log argument could expose: plain values, and for errors the
  // message, stack and own enumerable props (query, parameters, ...).
  const stringifyLogArg = (arg: unknown): string => {
    if (arg instanceof Error) {
      return [String(arg), arg.stack, JSON.stringify(arg)].join('\n');
    }
    return typeof arg === 'string' ? arg : String(JSON.stringify(arg));
  };

  let loggerErrorSpy: jest.SpyInstance;

  const buildService = async (): Promise<UserService> => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserService,
        { provide: getRepositoryToken(User), useValue: mockUserRepository },
        { provide: ConfigService, useValue: mockConfigService },
      ],
    }).compile();

    return module.get<UserService>(UserService);
  };

  beforeEach(async () => {
    // resetAllMocks (not clearAllMocks) so no implementation or *Once queue
    // leaks from one test into the next; every default is re-stubbed below.
    jest.resetAllMocks();
    // Output depends on the input, so a double hash or a wrong rounds value
    // produces a different string than the one asserted.
    (bcrypt.hash as jest.Mock).mockImplementation(
      async (plain: string, rounds: number) => `hashed(${plain},${rounds})`,
    );
    // No JWT_SALT_OR_ROUNDS configured by default, so the fallback (10) applies.
    mockConfigService.get.mockImplementation(
      (_key: string, def?: unknown) => def,
    );
    // Pass-through so whatever the service hands to create() reaches save().
    mockUserRepository.create.mockImplementation((data) => ({ ...data }));
    mockUserRepository.save.mockImplementation(async (entity) => ({
      id: 1,
      ...entity,
    }));
    mockUserRepository.findOneBy.mockResolvedValue(makeUser());
    mockUserRepository.update.mockResolvedValue({ affected: 1 });
    mockUserRepository.delete.mockResolvedValue({ affected: 1 });
    // transaction(work) or transaction(isolationLevel, work): the callback
    // is always the last argument.
    mockUserRepository.manager.transaction.mockImplementation(
      async (...args: unknown[]) =>
        (args[args.length - 1] as (m: typeof mockTxManager) => unknown)(
          mockTxManager,
        ),
    );
    mockTxManager.getRepository.mockImplementation((entity) =>
      entity === User ? mockTxRepository : undefined,
    );
    mockTxManager.query.mockResolvedValue([]);
    mockTxRepository.findOneBy.mockResolvedValue(makeUser());
    mockTxRepository.countBy.mockResolvedValue(2);
    mockTxRepository.update.mockResolvedValue({ affected: 1 });
    mockTxRepository.delete.mockResolvedValue({ affected: 1 });
    // Re-applied after resetAllMocks: silences the logger and records calls.
    loggerErrorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    service = await buildService();
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('constructor', () => {
    it.each([
      '9',
      '16',
      '1',
      '0',
      '-1',
      '4.5',
      'abc',
      '1e9',
      'Infinity',
      // Number() reads each of these as 10 or 12; only decimal digits pass.
      '1e1',
      ' 12',
      '12.0',
      '0x0c',
    ])('should fail to build when JWT_SALT_OR_ROUNDS is %p', async (value) => {
      setSaltRounds(value);

      await expect(buildService()).rejects.toThrow(/JWT_SALT_OR_ROUNDS/);
    });

    it.each([
      ['10', 10],
      ['12', 12],
      ['15', 15],
    ])(
      'should build with JWT_SALT_OR_ROUNDS %p and hash with %p rounds on create',
      async (value, rounds) => {
        setSaltRounds(value);
        const configuredService = await buildService();

        await configuredService.create(makeCreateUserDto());

        expect(bcrypt.hash).toHaveBeenCalledWith('plain-password', rounds);
      },
    );

    it('should default to 10 rounds when JWT_SALT_OR_ROUNDS is unset', async () => {
      await service.create(makeCreateUserDto());

      expect(bcrypt.hash).toHaveBeenCalledWith('plain-password', 10);
    });

    it('should default to 10 rounds when JWT_SALT_OR_ROUNDS is empty', async () => {
      setSaltRounds('');
      const configuredService = await buildService();

      await configuredService.create(makeCreateUserDto());

      expect(bcrypt.hash).toHaveBeenCalledWith('plain-password', 10);
    });

    it('should read JWT_SALT_OR_ROUNDS once at construction', async () => {
      setSaltRounds('12');
      const configuredService = await buildService();
      setSaltRounds('14');

      await configuredService.create(makeCreateUserDto());

      expect(bcrypt.hash).toHaveBeenCalledWith('plain-password', 12);
      expect(mockUserRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ password: 'hashed(plain-password,12)' }),
      );
    });
  });

  describe('findOne', () => {
    it('should return the user when found', async () => {
      const user = makeUser({ id: 1, email: 'test@example.com' });
      mockUserRepository.findOneBy.mockResolvedValue(user);

      await expect(service.findOne(1)).resolves.toEqual(user);
      expect(mockUserRepository.findOneBy).toHaveBeenCalledWith({ id: 1 });
    });

    it('should throw NotFoundException when the user does not exist', async () => {
      mockUserRepository.findOneBy.mockResolvedValue(null);

      await expect(service.findOne(99)).rejects.toThrow(NotFoundException);
    });
  });

  describe('findOneByEmail', () => {
    it('should look the user up by the given email and return it', async () => {
      const user = makeUser({ id: 3, email: 'jane@example.com' });
      mockUserRepository.findOneBy.mockResolvedValue(user);

      const result = await service.findOneByEmail('jane@example.com');

      expect(result).toEqual(user);
      expect(mockUserRepository.findOneBy).toHaveBeenCalledWith({
        email: 'jane@example.com',
      });
    });

    it('should return null when the user does not exist', async () => {
      mockUserRepository.findOneBy.mockResolvedValue(null);

      await expect(
        service.findOneByEmail('missing@example.com'),
      ).resolves.toBeNull();
    });
  });

  describe('create', () => {
    it('should return the saved user', async () => {
      const saved = makeUser({ id: 7 });
      mockUserRepository.save.mockResolvedValue(saved);

      await expect(service.create(makeCreateUserDto())).resolves.toEqual(saved);
    });

    it('should hash the password before saving', async () => {
      await service.create(makeCreateUserDto());

      expect(bcrypt.hash).toHaveBeenCalledWith('plain-password', 10);
      expect(mockUserRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          email: 'john@example.com',
          password: 'hashed(plain-password,10)',
        }),
      );
      expect(mockUserRepository.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ password: 'plain-password' }),
      );
    });

    it("should not mutate the caller's DTO", async () => {
      const dto = Object.freeze(makeCreateUserDto());

      await service.create(dto);

      expect(dto.password).toBe('plain-password');
    });

    it('should throw ConflictException when the email already exists', async () => {
      mockUserRepository.save.mockRejectedValue(uniqueViolation());

      const result = service.create(makeCreateUserDto({ email: SECRET_EMAIL }));

      await expect(result).rejects.toBeInstanceOf(ConflictException);
      await expect(result).rejects.toMatchObject({
        message: 'Email already in use',
      });
    });

    it('should throw a generic InternalServerErrorException for other DB errors', async () => {
      mockUserRepository.save.mockRejectedValue(new Error(DB_TEXT));

      const result = service.create(makeCreateUserDto());

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(result).rejects.toMatchObject({
        message: 'Failed to create user',
      });
    });

    // Rejections that are not Error instances, including a raw driver-style
    // object carrying the query and its parameters.
    const NON_ERRORS: unknown[] = [
      undefined,
      'str',
      { query: 'INSERT INTO "user" ...', parameters: [SECRET_EMAIL] },
    ];

    it.each(NON_ERRORS)(
      'should map a non-Error rejection %p to a generic InternalServerErrorException',
      async (thrown) => {
        mockUserRepository.save.mockRejectedValue(thrown);

        const result = service.create(makeCreateUserDto());

        await expect(result).rejects.toBeInstanceOf(
          InternalServerErrorException,
        );
        await expect(result).rejects.toMatchObject({
          message: 'Failed to create user',
        });
      },
    );

    it.each(NON_ERRORS)(
      'should log a non-Error rejection %p as "Non-Error thrown" without its contents',
      async (thrown) => {
        mockUserRepository.save.mockRejectedValue(thrown);

        await expect(
          service.create(makeCreateUserDto({ email: SECRET_EMAIL })),
        ).rejects.toBeInstanceOf(InternalServerErrorException);

        const logged = loggerErrorSpy.mock.calls
          .flat()
          .map(stringifyLogArg)
          .join('\n');
        expect(logged).toContain('Non-Error thrown');
        expect(logged).not.toContain(SECRET_EMAIL);
        expect(logged).not.toContain('INSERT');
      },
    );

    it('should throw a generic InternalServerErrorException when hashing fails', async () => {
      (bcrypt.hash as jest.Mock).mockRejectedValue(new Error(DB_TEXT));

      const result = service.create(makeCreateUserDto());

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(result).rejects.toMatchObject({
        message: 'Failed to create user',
      });
      expect(mockUserRepository.save).not.toHaveBeenCalled();
    });

    it('should log unexpected errors without query parameters', async () => {
      mockUserRepository.save.mockRejectedValue(
        queryFailed('XX000', 'internal error'),
      );

      await expect(
        service.create(makeCreateUserDto({ email: SECRET_EMAIL })),
      ).rejects.toBeInstanceOf(InternalServerErrorException);

      expect(loggerErrorSpy).toHaveBeenCalled();
      const logged = loggerErrorSpy.mock.calls
        .flat()
        .map(stringifyLogArg)
        .join('\n');
      expect(logged).toContain('QueryFailedError');
      expect(logged).toContain('internal error');
      expect(logged).not.toContain('INSERT INTO');
      expect(logged).not.toContain(SECRET_EMAIL);
      expect(logged).not.toContain(SECRET_HASH);
    });

    it('should rethrow HttpExceptions unchanged', async () => {
      const err = new ConflictException('x');
      mockUserRepository.save.mockRejectedValue(err);

      await expect(service.create(makeCreateUserDto())).rejects.toBe(err);
    });

    it.each([
      {
        code: '23505',
        message: 'doublon',
        type: ConflictException,
        expected: 'Email already in use',
      },
      {
        code: '23503',
        message: 'duplicate key value violates unique constraint',
        type: InternalServerErrorException,
        expected: 'Failed to create user',
      },
    ])(
      'should map driver code $code with message $message to $expected',
      async ({ code, message, type, expected }) => {
        mockUserRepository.save.mockRejectedValue(queryFailed(code, message));

        const result = service.create(makeCreateUserDto());

        await expect(result).rejects.toBeInstanceOf(type);
        await expect(result).rejects.toMatchObject({ message: expected });
      },
    );
  });

  describe('update', () => {
    it('should hash the password when present', async () => {
      await service.update(1, { password: 'new-password' });

      expect(bcrypt.hash).toHaveBeenCalledWith('new-password', 10);
      expect(mockUserRepository.update).toHaveBeenCalledWith(1, {
        password: 'hashed(new-password,10)',
      });
    });

    it('should use JWT_SALT_OR_ROUNDS when hashing on update', async () => {
      setSaltRounds('12');
      const configuredService = await buildService();

      await configuredService.update(1, { password: 'new-password' });

      expect(bcrypt.hash).toHaveBeenCalledWith('new-password', 12);
      expect(mockUserRepository.update).toHaveBeenCalledWith(1, {
        password: 'hashed(new-password,12)',
      });
    });

    it('should not hash when the password is absent', async () => {
      await service.update(1, { firstname: 'Jane' });

      expect(bcrypt.hash).not.toHaveBeenCalled();
      expect(mockUserRepository.update).toHaveBeenCalledWith(1, {
        firstname: 'Jane',
      });
    });

    it("should not mutate the caller's DTO", async () => {
      const dto: UpdateUserDto = Object.freeze({ password: 'new-password' });

      await service.update(1, dto);

      expect(dto.password).toBe('new-password');
    });

    it('should throw NotFoundException for an unknown id', async () => {
      mockUserRepository.findOneBy.mockResolvedValue(null);

      await expect(
        service.update(99, { password: 'new-password' }),
      ).rejects.toThrow(NotFoundException);
      expect(mockUserRepository.update).not.toHaveBeenCalled();
      expect(bcrypt.hash).not.toHaveBeenCalled();
    });

    it('should return the reloaded user', async () => {
      const updated = makeUser({ id: 1, firstname: 'Jane' });
      mockUserRepository.findOneBy
        .mockResolvedValueOnce(makeUser({ id: 1 }))
        .mockResolvedValueOnce(updated);

      await expect(service.update(1, { firstname: 'Jane' })).resolves.toEqual(
        updated,
      );
      expect(mockUserRepository.findOneBy).toHaveBeenCalledTimes(2);
      expect(mockUserRepository.findOneBy).toHaveBeenNthCalledWith(2, {
        id: 1,
      });
    });

    it.each<[string, UpdateUserDto]>([
      ['an empty dto', {}],
      ['a dto whose only key is undefined', { firstname: undefined }],
    ])(
      'should throw BadRequestException for %s without touching the DB',
      async (_label, dto) => {
        const result = service.update(1, dto);

        await expect(result).rejects.toBeInstanceOf(BadRequestException);
        await expect(result).rejects.toMatchObject({
          message: 'No fields to update',
        });
        expect(mockUserRepository.findOneBy).not.toHaveBeenCalled();
        expect(mockUserRepository.update).not.toHaveBeenCalled();
        expect(bcrypt.hash).not.toHaveBeenCalled();
      },
    );

    // Non-HTTP callers bypass UpdateUserDto's @MinLength(8), so the service
    // itself must refuse a present-but-empty password.
    it.each<UpdateUserDto>([
      { password: '' },
      { password: null as unknown as string },
      { firstname: 'Jane', password: '' },
      { firstname: 'Jane', password: null as unknown as string },
    ])(
      'should reject %p with BadRequestException before touching the DB',
      async (dto) => {
        const result = service.update(1, dto);

        await expect(result).rejects.toThrow(BadRequestException);
        await expect(result).rejects.toMatchObject({
          message: 'password must not be empty',
        });
        expect(mockUserRepository.findOneBy).not.toHaveBeenCalled();
        expect(bcrypt.hash).not.toHaveBeenCalled();
        expect(mockUserRepository.update).not.toHaveBeenCalled();
      },
    );

    it('should throw ConflictException when the new email is taken', async () => {
      mockUserRepository.update.mockRejectedValue(uniqueViolation());

      const result = service.update(1, { email: SECRET_EMAIL });

      await expect(result).rejects.toBeInstanceOf(ConflictException);
      await expect(result).rejects.toMatchObject({
        message: 'Email already in use',
      });
    });

    it('should throw a generic InternalServerErrorException for other DB errors', async () => {
      mockUserRepository.update.mockRejectedValue(new Error(DB_TEXT));

      const result = service.update(1, { firstname: 'Jane' });

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(result).rejects.toMatchObject({
        message: 'Failed to update user',
      });
    });

    it('should throw a generic InternalServerErrorException for a non-unique QueryFailedError', async () => {
      mockUserRepository.update.mockRejectedValue(
        queryFailed('XX000', 'internal error'),
      );

      const result = service.update(1, { firstname: 'Jane' });

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(result).rejects.toMatchObject({
        message: 'Failed to update user',
      });
    });

    it('should throw a generic InternalServerErrorException when hashing fails', async () => {
      (bcrypt.hash as jest.Mock).mockRejectedValue(new Error(DB_TEXT));

      const result = service.update(1, { password: 'new-password' });

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(result).rejects.toMatchObject({
        message: 'Failed to update user',
      });
      expect(mockUserRepository.update).not.toHaveBeenCalled();
    });

    it('should rethrow HttpExceptions unchanged', async () => {
      const err = new ConflictException('x');
      mockUserRepository.update.mockRejectedValue(err);

      await expect(service.update(1, { firstname: 'Jane' })).rejects.toBe(err);
    });

    it('should accept a dto whose only field is falsy but defined', async () => {
      await expect(service.update(1, { firstname: '' })).resolves.toEqual(
        makeUser(),
      );

      expect(mockUserRepository.update).toHaveBeenCalledWith(1, {
        firstname: '',
      });
    });

    // The DTO type only protects HTTP callers; the service must not let an
    // untyped object change the role or id.
    it('should never write isAdmin or id, even if a caller passes them', async () => {
      const dto = { firstname: 'Jane', isAdmin: false, id: 99 };

      await service.update(1, dto as unknown as UpdateUserDto);

      expect(mockUserRepository.update).toHaveBeenCalledTimes(1);
      const written = mockUserRepository.update.mock.calls[0][1];
      expect(Object.keys(written)).toEqual(['firstname']);
      expect(written).toStrictEqual({ firstname: 'Jane' });
    });

    it.each([{ isAdmin: false }, { isAdmin: true, id: 2 }])(
      'should reject %p with 400 No fields to update, without a DB write',
      async (dto) => {
        const result = service.update(1, dto as unknown as UpdateUserDto);

        await expect(result).rejects.toBeInstanceOf(BadRequestException);
        await expect(result).rejects.toMatchObject({
          message: 'No fields to update',
        });
        expect(mockUserRepository.update).not.toHaveBeenCalled();
      },
    );

    it('should write exactly the given fields, with the password hashed', async () => {
      await service.update(1, {
        lastname: 'Roe',
        email: 'new@x.dev',
        password: 'new-password',
      });

      expect(mockUserRepository.update.mock.calls[0][1]).toStrictEqual({
        lastname: 'Roe',
        email: 'new@x.dev',
        password: 'hashed(new-password,10)',
      });
    });
  });

  // The advisory lock and READ COMMITTED transaction shared by setRole and
  // remove: without them two concurrent requests could remove the last two
  // admins.
  const expectAdminLockTaken = () => {
    expect(mockUserRepository.manager.transaction).toHaveBeenCalledTimes(1);
    expect(mockUserRepository.manager.transaction).toHaveBeenCalledWith(
      'READ COMMITTED',
      expect.any(Function),
    );
    expect(mockTxManager.query).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      [ADMIN_LOCK_KEY],
    );
    // The lock comes before any read that the decision depends on.
    expect(mockTxManager.query.mock.invocationCallOrder[0]).toBeLessThan(
      mockTxRepository.findOneBy.mock.invocationCallOrder[0],
    );
  };

  describe('setRole', () => {
    it('should promote a non-admin inside the admin lock and return the updated entity', async () => {
      const user = makeUser({ id: 4, isAdmin: false });
      mockTxRepository.findOneBy.mockResolvedValue(user);

      const result = await service.setRole(4, true);

      expectAdminLockTaken();
      expect(mockTxRepository.findOneBy).toHaveBeenCalledWith({ id: 4 });
      expect(mockTxRepository.update).toHaveBeenCalledWith(4, {
        isAdmin: true,
      });
      // The entity instance itself, so @Exclude still hides the password.
      expect(result).toBe(user);
      expect(result.isAdmin).toBe(true);
      // Promotion can't remove an admin, so no count is needed.
      expect(mockTxRepository.countBy).not.toHaveBeenCalled();
      expect(mockUserRepository.update).not.toHaveBeenCalled();
    });

    it('should demote an admin when another admin exists', async () => {
      mockTxRepository.findOneBy.mockResolvedValue(
        makeUser({ id: 4, isAdmin: true }),
      );
      mockTxRepository.countBy.mockResolvedValue(2);

      const result = await service.setRole(4, false);

      expectAdminLockTaken();
      expect(mockTxRepository.countBy).toHaveBeenCalledWith({ isAdmin: true });
      expect(mockTxRepository.update).toHaveBeenCalledWith(4, {
        isAdmin: false,
      });
      expect(result.isAdmin).toBe(false);
    });

    it.each([1, 0])(
      'should refuse to demote when the admin count is %p, with 409 and no write',
      async (count) => {
        mockTxRepository.findOneBy.mockResolvedValue(
          makeUser({ id: 4, isAdmin: true }),
        );
        mockTxRepository.countBy.mockResolvedValue(count);

        const result = service.setRole(4, false);

        await expect(result).rejects.toBeInstanceOf(ConflictException);
        await expect(result).rejects.toMatchObject({
          message: 'Cannot demote the last admin',
        });
        expect(mockTxRepository.update).not.toHaveBeenCalled();
      },
    );

    it.each([true, false])(
      'should return the user unchanged without a write when isAdmin is already %p',
      async (isAdmin) => {
        const user = makeUser({ id: 4, isAdmin });
        mockTxRepository.findOneBy.mockResolvedValue(user);
        // Even as the only admin, a no-op "demote" of a non-admin is fine.
        mockTxRepository.countBy.mockResolvedValue(1);

        await expect(service.setRole(4, isAdmin)).resolves.toBe(user);
        expect(mockTxRepository.update).not.toHaveBeenCalled();
        expect(mockTxRepository.countBy).not.toHaveBeenCalled();
      },
    );

    it.each(['true', 'false', 1, 0, null, undefined])(
      'should reject isAdmin %p with 400 before opening a transaction',
      async (isAdmin) => {
        // The only admin: a non-boolean must not slip past the guard.
        mockTxRepository.findOneBy.mockResolvedValue(
          makeUser({ id: 4, isAdmin: true }),
        );
        mockTxRepository.countBy.mockResolvedValue(1);

        const result = service.setRole(4, isAdmin as unknown as boolean);

        await expect(result).rejects.toBeInstanceOf(BadRequestException);
        await expect(result).rejects.toMatchObject({
          message: 'isAdmin must be a boolean',
        });
        expect(mockUserRepository.manager.transaction).not.toHaveBeenCalled();
        expect(mockTxRepository.update).not.toHaveBeenCalled();
      },
    );

    it('should throw NotFoundException for an unknown id without a write', async () => {
      mockTxRepository.findOneBy.mockResolvedValue(null);

      const result = service.setRole(99, true);

      await expect(result).rejects.toBeInstanceOf(NotFoundException);
      await expect(result).rejects.toMatchObject({
        message: 'User with ID 99 not found',
      });
      expect(mockTxRepository.update).not.toHaveBeenCalled();
    });

    it('should map a DB failure to a generic 500 and log no parameters', async () => {
      mockTxRepository.update.mockRejectedValue(
        queryFailed('XX000', 'internal error'),
      );

      const result = service.setRole(1, true);

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(result).rejects.toMatchObject({
        message: 'Failed to update user',
      });
      expect(loggerErrorSpy).toHaveBeenCalledTimes(1);
      const logged = loggerErrorSpy.mock.calls.flat().map(stringifyLogArg);
      expect(logged.join('\n')).toContain('internal error');
      expect(logged.join('\n')).not.toContain(SECRET_EMAIL);
      expect(logged.join('\n')).not.toContain(SECRET_HASH);
    });
  });

  describe('remove', () => {
    it('should delete an existing non-admin inside the admin lock', async () => {
      mockTxRepository.findOneBy.mockResolvedValue(makeUser({ id: 2 }));

      await expect(service.remove(2)).resolves.toBeUndefined();

      expectAdminLockTaken();
      expect(mockTxRepository.findOneBy).toHaveBeenCalledWith({ id: 2 });
      expect(mockTxRepository.delete).toHaveBeenCalledWith(2);
      expect(mockTxRepository.countBy).not.toHaveBeenCalled();
      expect(mockUserRepository.delete).not.toHaveBeenCalled();
    });

    it('should delete an admin when another admin exists', async () => {
      mockTxRepository.findOneBy.mockResolvedValue(
        makeUser({ id: 2, isAdmin: true }),
      );
      mockTxRepository.countBy.mockResolvedValue(2);

      await service.remove(2);

      expect(mockTxRepository.countBy).toHaveBeenCalledWith({ isAdmin: true });
      expect(mockTxRepository.delete).toHaveBeenCalledWith(2);
    });

    it.each([1, 0])(
      'should refuse to delete an admin when the admin count is %p, with 409 and no delete',
      async (count) => {
        mockTxRepository.findOneBy.mockResolvedValue(
          makeUser({ id: 2, isAdmin: true }),
        );
        mockTxRepository.countBy.mockResolvedValue(count);

        const result = service.remove(2);

        await expect(result).rejects.toBeInstanceOf(ConflictException);
        await expect(result).rejects.toMatchObject({
          message: 'Cannot delete the last admin',
        });
        expect(mockTxRepository.delete).not.toHaveBeenCalled();
      },
    );

    it('should throw NotFoundException for an unknown id', async () => {
      mockTxRepository.findOneBy.mockResolvedValue(null);

      await expect(service.remove(99)).rejects.toThrow(NotFoundException);
      expect(mockTxRepository.delete).not.toHaveBeenCalled();
    });

    it("should map a user with reservations (23503) to 409 'User has reservations and cannot be deleted' without logging", async () => {
      const logging = spyOnAllLogging();
      mockTxRepository.delete.mockRejectedValue(
        queryFailed('23503', 'violates foreign key constraint'),
      );

      const result = service.remove(2);

      await expect(result).rejects.toBeInstanceOf(ConflictException);
      await expect(result).rejects.toMatchObject({
        message: 'User has reservations and cannot be deleted',
      });
      logging.expectNoLogging();
    });

    it('should not echo the email, hash or DB text in the 23503 409 body', async () => {
      mockTxRepository.delete.mockRejectedValue(
        queryFailed('23503', 'violates foreign key constraint'),
      );

      const err: unknown = await service.remove(2).catch((e: unknown) => e);

      expect((err as ConflictException).getResponse()).toEqual({
        statusCode: 409,
        message: 'User has reservations and cannot be deleted',
        error: 'Conflict',
      });
    });

    it('should still check the last admin before deleting an admin with reservations', async () => {
      mockTxRepository.findOneBy.mockResolvedValue(
        makeUser({ id: 2, isAdmin: true }),
      );
      mockTxRepository.countBy.mockResolvedValue(1);
      mockTxRepository.delete.mockRejectedValue(
        queryFailed('23503', 'violates foreign key constraint'),
      );

      await expect(service.remove(2)).rejects.toMatchObject({
        message: 'Cannot delete the last admin',
      });
      expect(mockTxRepository.delete).not.toHaveBeenCalled();
    });

    it('should throw a generic InternalServerErrorException when delete fails', async () => {
      mockTxRepository.delete.mockRejectedValue(new Error(DB_TEXT));

      const result = service.remove(2);

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(result).rejects.toMatchObject({
        message: 'Failed to remove user',
      });
      expect(loggerErrorSpy).toHaveBeenCalledTimes(1);
      expect(
        loggerErrorSpy.mock.calls.flat().map(stringifyLogArg).join('\n'),
      ).toContain(DB_TEXT);
    });
  });

  describe('findOneAsRequester', () => {
    it('should let a user read their own account', async () => {
      const user = makeUser({ id: 5 });
      mockUserRepository.findOneBy.mockResolvedValue(user);

      await expect(
        service.findOneAsRequester(5, {
          id: 5,
          username: 'a@x.dev',
          isAdmin: false,
        }),
      ).resolves.toBe(user);
      expect(mockUserRepository.findOneBy).toHaveBeenCalledWith({ id: 5 });
    });

    it("should let an admin read another user's account", async () => {
      const user = makeUser({ id: 6 });
      mockUserRepository.findOneBy.mockResolvedValue(user);

      await expect(
        service.findOneAsRequester(6, {
          id: 5,
          username: 'a@x.dev',
          isAdmin: true,
        }),
      ).resolves.toBe(user);
    });

    it("should refuse a non-admin reading another user's account with 403, before any lookup", async () => {
      const result = service.findOneAsRequester(6, {
        id: 5,
        username: 'a@x.dev',
        isAdmin: false,
      });

      await expect(result).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockUserRepository.findOneBy).not.toHaveBeenCalled();
    });

    it('should give an admin 404 for an unknown id', async () => {
      mockUserRepository.findOneBy.mockResolvedValue(null);

      await expect(
        service.findOneAsRequester(99, {
          id: 5,
          username: 'a@x.dev',
          isAdmin: true,
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('countAdmins', () => {
    it('should count users with isAdmin true', async () => {
      mockUserRepository.countBy.mockResolvedValue(3);

      await expect(service.countAdmins()).resolves.toBe(3);
      expect(mockUserRepository.countBy).toHaveBeenCalledWith({
        isAdmin: true,
      });
    });
  });

  describe('findById', () => {
    it('should return null rather than throw for an unknown id', async () => {
      mockUserRepository.findOneBy.mockResolvedValue(null);

      await expect(service.findById(99)).resolves.toBeNull();
      expect(mockUserRepository.findOneBy).toHaveBeenCalledWith({ id: 99 });
    });
  });

  // G19: an unexpected DB failure on a read must not reach Nest's default
  // handler, which would log the QueryFailedError with its parameters.
  describe('read paths', () => {
    const readFailure = () =>
      queryFailed('XX000', 'connection terminated unexpectedly');

    it.each<[string, () => Promise<unknown>, keyof typeof mockUserRepository]>([
      ['findAll', () => service.findAll(), 'find'],
      ['findById', () => service.findById(1), 'findOneBy'],
      ['findOne', () => service.findOne(1), 'findOneBy'],
      [
        'findOneByEmail',
        () => service.findOneByEmail(SECRET_EMAIL),
        'findOneBy',
      ],
      ['countAdmins', () => service.countAdmins(), 'countBy'],
    ])(
      'should map a %s failure to a generic 500 and log no parameters or DB text in the response',
      async (_name, call, repoMethod) => {
        (mockUserRepository[repoMethod] as jest.Mock).mockRejectedValue(
          readFailure(),
        );

        const result = call();

        await expect(result).rejects.toBeInstanceOf(
          InternalServerErrorException,
        );
        await expect(result).rejects.toMatchObject({
          message: 'Failed to read user',
        });
        expect(loggerErrorSpy).toHaveBeenCalledTimes(1);
        const logged = loggerErrorSpy.mock.calls.flat().map(stringifyLogArg);
        expect(logged.join('\n')).not.toContain(SECRET_EMAIL);
        expect(logged.join('\n')).not.toContain(SECRET_HASH);
      },
    );

    it('should return all users from findAll', async () => {
      const all = [makeUser({ id: 1 }), makeUser({ id: 2 })];
      mockUserRepository.find.mockResolvedValue(all);

      await expect(service.findAll()).resolves.toBe(all);
    });
  });
});
