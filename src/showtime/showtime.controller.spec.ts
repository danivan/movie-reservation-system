import { Test, TestingModule } from '@nestjs/testing';
import { ClassSerializerInterceptor, RequestMethod } from '@nestjs/common';
import {
  CUSTOM_ROUTE_ARGS_METADATA,
  GUARDS_METADATA,
  INTERCEPTORS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
import { ThrottlerGuard } from '@nestjs/throttler';
// Deliberate internal import, as in movie.controller.spec.ts: these keys
// aren't re-exported from the package root.
import {
  THROTTLER_LIMIT,
  THROTTLER_TTL,
} from '@nestjs/throttler/dist/throttler.constants';
import { ParseIdPipe } from 'src/pipes/parse-id.pipe';
import { ROLES_KEY } from 'src/decorators/role.decorator';
import { IS_PUBLIC_KEY } from 'src/decorators/public.decorator';
import { Role } from 'src/types';
import { ShowtimeController } from './showtime.controller';
import { ShowtimeService } from './showtime.service';
import { CreateShowtimeDto } from './dto/create-showtime.dto';

type RouteArg = {
  data?: unknown;
  pipes?: unknown[];
  factory?: (data: unknown, ctx: unknown) => unknown;
};

describe('ShowtimeController', () => {
  let controller: ShowtimeController;
  const mockService = {
    create: jest.fn(),
    findAll: jest.fn(),
    findOne: jest.fn(),
    update: jest.fn(),
    remove: jest.fn(),
    findSeats: jest.fn(),
  };

  const WRITE_METHODS = ['create', 'update', 'remove'] as const;
  const READ_METHODS = ['findAll', 'findOne', 'findSeats'] as const;

  const idRouteArg = (method: string): [string, RouteArg] | undefined => {
    const args: Record<string, RouteArg> =
      Reflect.getMetadata(ROUTE_ARGS_METADATA, ShowtimeController, method) ??
      {};
    return Object.entries(args).find(([, arg]) => arg.data === 'id');
  };

  const guardsOf = (target: object): unknown[] =>
    Reflect.getMetadata(GUARDS_METADATA, target) ?? [];

  beforeEach(async () => {
    jest.resetAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [ShowtimeController],
      providers: [{ provide: ShowtimeService, useValue: mockService }],
    })
      // The rate limit itself is exercised end to end; here the guard only
      // needs to resolve without ThrottlerModule.
      .overrideGuard(ThrottlerGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get(ShowtimeController);
  });

  it("should be mounted at 'showtime'", () => {
    expect(Reflect.getMetadata(PATH_METADATA, ShowtimeController)).toBe(
      'showtime',
    );
  });

  describe('access', () => {
    it.each(WRITE_METHODS)('should restrict %s to admins', (method) => {
      const handler = ShowtimeController.prototype[method];

      expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([Role.ADMIN]);
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
    });

    it.each(READ_METHODS)(
      'should make %s public with no role restriction',
      (method) => {
        const handler = ShowtimeController.prototype[method];

        expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBe(true);
        expect(Reflect.getMetadata(ROLES_KEY, handler)).toBeUndefined();
      },
    );

    it('should not set roles or public at class level', () => {
      expect(
        Reflect.getMetadata(ROLES_KEY, ShowtimeController),
      ).toBeUndefined();
      expect(
        Reflect.getMetadata(IS_PUBLIC_KEY, ShowtimeController),
      ).toBeUndefined();
    });
  });

  describe('serialization', () => {
    it('should serialize responses with ClassSerializerInterceptor', () => {
      expect(
        Reflect.getMetadata(INTERCEPTORS_METADATA, ShowtimeController),
      ).toContain(ClassSerializerInterceptor);
    });
  });

  describe('throttle', () => {
    const THROTTLED = ['findAll', 'findSeats'] as const;

    it.each(THROTTLED)('should guard %s with ThrottlerGuard', (m) => {
      expect(guardsOf(ShowtimeController.prototype[m])).toEqual([
        ThrottlerGuard,
      ]);
    });

    it.each(THROTTLED)('should limit %s to 100 requests per 60000 ms', (m) => {
      const handler = ShowtimeController.prototype[m];

      expect(Reflect.getMetadata(`${THROTTLER_LIMIT}default`, handler)).toBe(
        100,
      );
      expect(Reflect.getMetadata(`${THROTTLER_TTL}default`, handler)).toBe(
        60000,
      );
    });

    it.each(['findOne', ...WRITE_METHODS] as const)(
      'should not throttle %s',
      (method) => {
        const handler = ShowtimeController.prototype[method];

        expect(guardsOf(handler)).toEqual([]);
        expect(
          Reflect.getMetadata(`${THROTTLER_LIMIT}default`, handler),
        ).toBeUndefined();
      },
    );
  });

  describe('id param', () => {
    const ID_METHODS = ['findOne', 'update', 'remove', 'findSeats'];

    it.each(ID_METHODS)(
      'should parse the id of %s with @IdParam (ParseIdPipe on the raw string)',
      (method) => {
        const [key, arg] = idRouteArg(method) ?? [];

        expect(key).toEqual(
          expect.stringContaining(CUSTOM_ROUTE_ARGS_METADATA),
        );
        expect(
          (arg?.pipes ?? []).some(
            (p) => p === ParseIdPipe || p instanceof ParseIdPipe,
          ),
        ).toBe(true);
      },
    );

    it.each(ID_METHODS)(
      'should extract the raw id string of %s from the request params',
      (method) => {
        const arg = idRouteArg(method)?.[1];
        const request = { params: { id: '0x10' } };
        const ctx = { switchToHttp: () => ({ getRequest: () => request }) };

        expect(arg?.factory?.('id', ctx)).toBe('0x10');
      },
    );
  });

  describe('delegation', () => {
    it('should pass the create dto through and return the result', async () => {
      const dto: CreateShowtimeDto = {
        movieId: 1,
        auditoriumId: 3,
        startsAt: '2027-01-10T18:00:00Z',
        price: '12.50',
      };
      const created = { id: 20, ...dto };
      mockService.create.mockResolvedValue(created);

      await expect(controller.create(dto)).resolves.toBe(created);
      expect(mockService.create.mock.calls[0][0]).toBe(dto);
    });

    it('should pass the date query to findAll and return the groups', async () => {
      const groups = [{ movie: { id: 1 }, showtimes: [{ id: 20 }] }];
      mockService.findAll.mockResolvedValue(groups);

      await expect(
        controller.findAll({ date: '2027-01-10', movieId: 1 }),
      ).resolves.toBe(groups);
      expect(mockService.findAll).toHaveBeenCalledWith({
        date: '2027-01-10',
        movieId: 1,
      });
    });

    it('should pass the id to findOne and return its showtime', async () => {
      mockService.findOne.mockResolvedValue({ id: 4 });

      await expect(controller.findOne(4)).resolves.toEqual({ id: 4 });
      expect(mockService.findOne).toHaveBeenCalledWith(4);
    });

    it('should pass the id and dto to update and return the result', async () => {
      const updated = { id: 4, price: '15.00' };
      mockService.update.mockResolvedValue(updated);

      await expect(controller.update(4, { price: '15.00' })).resolves.toBe(
        updated,
      );
      expect(mockService.update).toHaveBeenCalledWith(4, { price: '15.00' });
    });

    it('should route findSeats as GET :id/seats', () => {
      const findSeats = ShowtimeController.prototype.findSeats;

      expect(Reflect.getMetadata(METHOD_METADATA, findSeats)).toBe(
        RequestMethod.GET,
      );
      expect(Reflect.getMetadata(PATH_METADATA, findSeats)).toBe(':id/seats');
    });

    it('should pass the id to findSeats and return the seat map', async () => {
      const seats = [{ id: 1, row: 1, number: 1, available: true }];
      mockService.findSeats.mockResolvedValue(seats);

      await expect(controller.findSeats(4)).resolves.toBe(seats);
      expect(mockService.findSeats).toHaveBeenCalledWith(4);
    });

    it('should pass the id to remove', async () => {
      mockService.remove.mockResolvedValue(undefined);

      await expect(controller.remove(4)).resolves.toBeUndefined();
      expect(mockService.remove).toHaveBeenCalledWith(4);
    });
  });
});
