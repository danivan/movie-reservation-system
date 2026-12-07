import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import { AuditoriumService } from './auditorium.service';
import { Auditorium } from './entities/auditorium.entity';
import { Seat } from './entities/seat.entity';
import { UpdateAuditoriumDto } from './dto/update-auditorium.dto';
import { spyOnAllLogging } from '../../test/utils/spy-on-logging';

describe('AuditoriumService', () => {
  let service: AuditoriumService;
  let logging: ReturnType<typeof spyOnAllLogging>;

  const mockAuditoriumRepository = {
    find: jest.fn(),
    findOne: jest.fn(),
    existsBy: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    manager: { transaction: jest.fn() },
  };
  // create() works through the transaction's repositories. Separate mocks,
  // so a write on the injected repository (outside the transaction) fails.
  const mockTxAuditoriumRepository = { create: jest.fn(), save: jest.fn() };
  const mockTxSeatRepository = { insert: jest.fn() };
  const mockTxManager = { getRepository: jest.fn() };

  const SECRET_NAME = 'secret-hall-5e1f';
  const queryFailed = (code: string, message: string) =>
    new QueryFailedError(
      'INSERT INTO "auditorium" ...',
      [SECRET_NAME],
      Object.assign(new Error(message), { code }),
    );

  const loggedOutput = () =>
    logging.spies
      .flatMap(({ spy }) => spy.mock.calls)
      .flat()
      .map((arg) =>
        arg instanceof Error
          ? [String(arg), arg.stack, JSON.stringify(arg)].join('\n')
          : typeof arg === 'string'
            ? arg
            : String(JSON.stringify(arg)),
      )
      .join('\n');

  const makeAuditorium = (overrides: Partial<Auditorium> = {}) =>
    Object.assign(new Auditorium(), {
      id: 3,
      name: 'Hall 1',
      rows: 2,
      seatsPerRow: 3,
      ...overrides,
    });

  beforeEach(async () => {
    jest.resetAllMocks();
    mockAuditoriumRepository.manager.transaction.mockImplementation(
      async (...args: unknown[]) =>
        (args[args.length - 1] as (m: typeof mockTxManager) => unknown)(
          mockTxManager,
        ),
    );
    mockTxManager.getRepository.mockImplementation((entity) =>
      entity === Auditorium
        ? mockTxAuditoriumRepository
        : entity === Seat
          ? mockTxSeatRepository
          : undefined,
    );
    mockTxAuditoriumRepository.create.mockImplementation((data) =>
      Object.assign(new Auditorium(), data),
    );
    mockTxAuditoriumRepository.save.mockImplementation(async (entity) =>
      Object.assign(entity, { id: 3 }),
    );
    mockTxSeatRepository.insert.mockResolvedValue({});
    mockAuditoriumRepository.existsBy.mockResolvedValue(true);
    mockAuditoriumRepository.findOne.mockResolvedValue(makeAuditorium());
    mockAuditoriumRepository.update.mockResolvedValue({ affected: 1 });
    mockAuditoriumRepository.delete.mockResolvedValue({ affected: 1 });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuditoriumService,
        {
          provide: getRepositoryToken(Auditorium),
          useValue: mockAuditoriumRepository,
        },
      ],
    }).compile();

    service = module.get(AuditoriumService);
    logging = spyOnAllLogging();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('create', () => {
    const dto = { name: 'Hall 1', rows: 2, seatsPerRow: 3 };

    it('should save the auditorium and insert every seat in one transaction', async () => {
      const result = await service.create(dto);

      expect(
        mockAuditoriumRepository.manager.transaction,
      ).toHaveBeenCalledTimes(1);
      expect(mockTxAuditoriumRepository.create).toHaveBeenCalledWith({
        name: 'Hall 1',
        rows: 2,
        seatsPerRow: 3,
      });
      expect(mockTxSeatRepository.insert).toHaveBeenCalledTimes(1);
      expect(mockTxSeatRepository.insert).toHaveBeenCalledWith([
        { auditoriumId: 3, row: 1, number: 1 },
        { auditoriumId: 3, row: 1, number: 2 },
        { auditoriumId: 3, row: 1, number: 3 },
        { auditoriumId: 3, row: 2, number: 1 },
        { auditoriumId: 3, row: 2, number: 2 },
        { auditoriumId: 3, row: 2, number: 3 },
      ]);
      expect(result).toBeInstanceOf(Auditorium);
      expect(result).toMatchObject({ id: 3, name: 'Hall 1', capacity: 6 });
    });

    it('should save the auditorium before inserting its seats', async () => {
      await service.create(dto);

      expect(
        mockTxAuditoriumRepository.save.mock.invocationCallOrder[0],
      ).toBeLessThan(mockTxSeatRepository.insert.mock.invocationCallOrder[0]);
    });

    it('should generate rows x seatsPerRow unique seats for the largest layout', async () => {
      await service.create({ name: 'Big', rows: 50, seatsPerRow: 100 });

      const seats: Partial<Seat>[] =
        mockTxSeatRepository.insert.mock.calls[0][0];
      expect(seats).toHaveLength(5000);
      expect(new Set(seats.map((s) => `${s.row}:${s.number}`)).size).toBe(5000);
      expect(seats[seats.length - 1]).toEqual({
        auditoriumId: 3,
        row: 50,
        number: 100,
      });
    });

    it('should not copy unexpected dto fields onto the entity', async () => {
      await service.create({ ...dto, id: 99 } as typeof dto);

      expect(mockTxAuditoriumRepository.create).toHaveBeenCalledWith({
        name: 'Hall 1',
        rows: 2,
        seatsPerRow: 3,
      });
    });

    it('should map a duplicate name (23505) to 409', async () => {
      mockTxAuditoriumRepository.save.mockRejectedValue(
        queryFailed('23505', 'duplicate key'),
      );

      const result = service.create(dto);

      await expect(result).rejects.toBeInstanceOf(ConflictException);
      await expect(result).rejects.toMatchObject({
        message: 'An auditorium with this name already exists',
      });
      expect(mockTxSeatRepository.insert).not.toHaveBeenCalled();
      logging.expectNoLogging();
    });

    it('should map a seat insert failure to a generic 500 and log no parameters', async () => {
      mockTxSeatRepository.insert.mockRejectedValue(
        queryFailed('XX000', 'boom'),
      );

      const result = service.create(dto);

      await expect(result).rejects.toBeInstanceOf(InternalServerErrorException);
      await expect(result).rejects.toMatchObject({
        message: 'Failed to create auditorium',
      });
      const logged = loggedOutput();
      expect(logged).toContain('boom');
      expect(logged).not.toContain(SECRET_NAME);
      expect(logged).not.toContain('INSERT INTO');
    });
  });

  describe('findAll', () => {
    it('should list auditorium rows ordered by name then id, without seats', async () => {
      const all = [makeAuditorium()];
      mockAuditoriumRepository.find.mockResolvedValue(all);

      await expect(service.findAll()).resolves.toBe(all);
      expect(mockAuditoriumRepository.find).toHaveBeenCalledWith({
        order: { name: 'ASC', id: 'ASC' },
      });
    });

    it('should map a DB failure to a generic 500 without logging parameters', async () => {
      mockAuditoriumRepository.find.mockRejectedValue(
        queryFailed('XX000', 'boom'),
      );

      await expect(service.findAll()).rejects.toMatchObject({
        message: 'Failed to read auditorium',
      });
      expect(loggedOutput()).not.toContain(SECRET_NAME);
    });
  });

  describe('findOne', () => {
    it('should load the auditorium with its seats ordered by row then number', async () => {
      const found = makeAuditorium();
      mockAuditoriumRepository.findOne.mockResolvedValue(found);

      await expect(service.findOne(3)).resolves.toBe(found);
      expect(mockAuditoriumRepository.findOne).toHaveBeenCalledWith({
        where: { id: 3 },
        relations: { seats: true },
        order: { seats: { row: 'ASC', number: 'ASC' } },
      });
    });

    it('should throw 404 for an unknown id', async () => {
      mockAuditoriumRepository.findOne.mockResolvedValue(null);

      await expect(service.findOne(99)).rejects.toMatchObject({
        message: 'Auditorium with ID 99 not found',
      });
      await expect(service.findOne(99)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('should map a DB failure to a generic 500 without logging parameters', async () => {
      mockAuditoriumRepository.findOne.mockRejectedValue(
        queryFailed('XX000', 'boom'),
      );

      await expect(service.findOne(3)).rejects.toMatchObject({
        message: 'Failed to read auditorium',
      });
      expect(loggedOutput()).not.toContain(SECRET_NAME);
    });
  });

  describe('update', () => {
    it('should rename and return the reloaded auditorium', async () => {
      const renamed = makeAuditorium({ name: 'Hall 2' });
      mockAuditoriumRepository.findOne.mockResolvedValue(renamed);

      await expect(service.update(3, { name: 'Hall 2' })).resolves.toBe(
        renamed,
      );
      expect(mockAuditoriumRepository.existsBy).toHaveBeenCalledWith({ id: 3 });
      expect(mockAuditoriumRepository.update).toHaveBeenCalledWith(3, {
        name: 'Hall 2',
      });
    });

    it('should never write the layout, even if a caller passes it', async () => {
      const dto = { name: 'Hall 2', rows: 1, seatsPerRow: 1 };

      await service.update(3, dto as UpdateAuditoriumDto);

      expect(mockAuditoriumRepository.update).toHaveBeenCalledWith(3, {
        name: 'Hall 2',
      });
    });

    it.each<[string, UpdateAuditoriumDto]>([
      ['an empty dto', {}],
      ['an undefined name', { name: undefined }],
      ['only layout fields', { rows: 1 } as UpdateAuditoriumDto],
    ])(
      'should reject %s with 400 before touching the DB',
      async (_label, dto) => {
        const result = service.update(3, dto);

        await expect(result).rejects.toBeInstanceOf(BadRequestException);
        await expect(result).rejects.toMatchObject({
          message: 'No fields to update',
        });
        expect(mockAuditoriumRepository.existsBy).not.toHaveBeenCalled();
        expect(mockAuditoriumRepository.update).not.toHaveBeenCalled();
      },
    );

    it('should throw 404 for an unknown id without a write', async () => {
      mockAuditoriumRepository.existsBy.mockResolvedValue(false);

      await expect(service.update(99, { name: 'X' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mockAuditoriumRepository.update).not.toHaveBeenCalled();
    });

    it('should map a taken name (23505) to 409', async () => {
      mockAuditoriumRepository.update.mockRejectedValue(
        queryFailed('23505', 'duplicate key'),
      );

      await expect(service.update(3, { name: 'Taken' })).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('should map other DB failures to a generic 500', async () => {
      mockAuditoriumRepository.update.mockRejectedValue(new Error('boom'));

      await expect(service.update(3, { name: 'X' })).rejects.toMatchObject({
        message: 'Failed to update auditorium',
      });
    });
  });

  describe('remove', () => {
    it('should delete an existing auditorium', async () => {
      await expect(service.remove(3)).resolves.toBeUndefined();

      expect(mockAuditoriumRepository.existsBy).toHaveBeenCalledWith({ id: 3 });
      expect(mockAuditoriumRepository.delete).toHaveBeenCalledWith(3);
    });

    it('should throw 404 for an unknown id without a delete', async () => {
      mockAuditoriumRepository.existsBy.mockResolvedValue(false);

      const result = service.remove(99);

      await expect(result).rejects.toBeInstanceOf(NotFoundException);
      await expect(result).rejects.toMatchObject({
        message: 'Auditorium with ID 99 not found',
      });
      expect(mockAuditoriumRepository.delete).not.toHaveBeenCalled();
    });

    it('should map an existence-check failure to a generic 500 read error', async () => {
      mockAuditoriumRepository.existsBy.mockRejectedValue(
        queryFailed('XX000', 'boom'),
      );

      await expect(service.remove(3)).rejects.toMatchObject({
        message: 'Failed to read auditorium',
      });
      expect(mockAuditoriumRepository.delete).not.toHaveBeenCalled();
    });

    // Showtimes and reserved seats reference the auditorium (or its seats)
    // with ON DELETE RESTRICT.
    it("should map a FK violation (23503) to 409 'Auditorium has showtimes or reservations and cannot be deleted' without logging", async () => {
      mockAuditoriumRepository.delete.mockRejectedValue(
        queryFailed('23503', 'violates foreign key constraint'),
      );

      const result = service.remove(3);

      await expect(result).rejects.toBeInstanceOf(ConflictException);
      await expect(result).rejects.toMatchObject({
        message:
          'Auditorium has showtimes or reservations and cannot be deleted',
      });
      logging.expectNoLogging();
    });

    it('should map a delete failure to a generic 500', async () => {
      mockAuditoriumRepository.delete.mockRejectedValue(
        queryFailed('XX000', 'boom'),
      );

      await expect(service.remove(3)).rejects.toMatchObject({
        message: 'Failed to remove auditorium',
      });
      expect(loggedOutput()).not.toContain(SECRET_NAME);
    });
  });

  // The DTO only guards HTTP callers; the service re-checks its inputs
  // before any DB work.
  describe('input guards', () => {
    const valid = { name: 'Hall 1', rows: 2, seatsPerRow: 3 };

    const expectNoDbWork = () => {
      expect(
        mockAuditoriumRepository.manager.transaction,
      ).not.toHaveBeenCalled();
      expect(mockAuditoriumRepository.existsBy).not.toHaveBeenCalled();
      expect(mockAuditoriumRepository.update).not.toHaveBeenCalled();
    };

    it.each<[string, Record<string, unknown>, string]>([
      ['rows 0', { rows: 0 }, 'rows must be an integer from 1 to 50'],
      ['rows -1', { rows: -1 }, 'rows must be an integer from 1 to 50'],
      ['rows 2.5', { rows: 2.5 }, 'rows must be an integer from 1 to 50'],
      ['rows 51', { rows: 51 }, 'rows must be an integer from 1 to 50'],
      ['rows "3"', { rows: '3' }, 'rows must be an integer from 1 to 50'],
      ['rows NaN', { rows: NaN }, 'rows must be an integer from 1 to 50'],
      [
        'seatsPerRow 101',
        { seatsPerRow: 101 },
        'seatsPerRow must be an integer from 1 to 100',
      ],
      [
        'seatsPerRow 1e5',
        { seatsPerRow: 1e5 },
        'seatsPerRow must be an integer from 1 to 100',
      ],
      ['an empty name', { name: '' }, 'name must be 1-100 characters'],
      ['a blank name', { name: '   ' }, 'name must be 1-100 characters'],
      ['a non-string name', { name: 7 }, 'name must be 1-100 characters'],
      [
        'a 101-char name',
        { name: 'x'.repeat(101) },
        'name must be 1-100 characters',
      ],
      [
        'a NUL in the name',
        { name: 'a\u0000' },
        'name must not contain NUL characters',
      ],
    ])(
      'should reject create with %s as 400 before any DB work',
      async (_label, override, message) => {
        const result = service.create({
          ...valid,
          ...override,
        } as typeof valid);

        await expect(result).rejects.toBeInstanceOf(BadRequestException);
        await expect(result).rejects.toMatchObject({ message });
        expectNoDbWork();
      },
    );

    it('should accept the largest valid layout and a 100-char name', async () => {
      await expect(
        service.create({ name: 'x'.repeat(100), rows: 50, seatsPerRow: 100 }),
      ).resolves.toBeInstanceOf(Auditorium);
    });

    it.each(['', '   ', 'a\u0000', null, 7])(
      'should reject update with name %p as 400 before any DB work',
      async (name) => {
        const result = service.update(3, { name } as UpdateAuditoriumDto);

        await expect(result).rejects.toBeInstanceOf(BadRequestException);
        expectNoDbWork();
      },
    );
  });

  describe('error mapping', () => {
    it.each([
      ['a plain Error', new Error('boom')],
      ['a non-Error rejection', 'boom'],
      ['an undefined rejection', undefined],
    ])(
      'should map %s to InternalServerErrorException',
      async (_label, rejection) => {
        mockAuditoriumRepository.find.mockRejectedValue(rejection);

        const result = service.findAll();

        await expect(result).rejects.toBeInstanceOf(
          InternalServerErrorException,
        );
        await expect(result).rejects.toMatchObject({
          message: 'Failed to read auditorium',
        });
      },
    );

    it('should log a non-Error rejection as "Non-Error thrown" without its value', async () => {
      mockAuditoriumRepository.find.mockRejectedValue(SECRET_NAME);

      await expect(service.findAll()).rejects.toBeInstanceOf(
        InternalServerErrorException,
      );

      const logged = loggedOutput();
      expect(logged).toContain('Non-Error thrown');
      expect(logged).not.toContain(SECRET_NAME);
    });
  });
});
