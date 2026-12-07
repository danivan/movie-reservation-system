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
// Internal import: the enum isn't re-exported from the package root.
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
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
import { AuthUser } from 'src/types';
import { ReservationController } from './reservation.controller';
import { ReservationService } from './reservation.service';
import { CreateReservationDto } from './dto/create-reservation.dto';

type RouteArg = {
  index?: number;
  data?: unknown;
  pipes?: unknown[];
  factory?: (data: unknown, ctx: unknown) => unknown;
};

describe('ReservationController', () => {
  let controller: ReservationController;
  const mockService = {
    create: jest.fn(),
    findMine: jest.fn(),
    findOneAsRequester: jest.fn(),
    cancel: jest.fn(),
  };

  const METHODS = ['create', 'findMine', 'findOne', 'cancel'] as const;
  const ID_METHODS = ['findOne', 'cancel'] as const;

  const USER: AuthUser = { id: 7, username: 'a@example.com', isAdmin: false };

  const routeArgs = (method: string): [string, RouteArg][] =>
    Object.entries(
      (Reflect.getMetadata(
        ROUTE_ARGS_METADATA,
        ReservationController,
        method,
      ) ?? {}) as Record<string, RouteArg>,
    );
  const idRouteArg = (method: string) =>
    routeArgs(method).find(([, arg]) => arg.data === 'id');

  // A request whose user and id the param factories can read.
  const REQUEST_USER = { id: 42 };
  const ctx = {
    switchToHttp: () => ({
      getRequest: () => ({ user: REQUEST_USER, params: { id: '0x10' } }),
    }),
  };
  // Custom args whose factory returns req.user, i.e. @CurrentUser().
  const currentUserArgs = (method: string) =>
    routeArgs(method).filter(
      ([, arg]) => arg.factory?.(arg.data, ctx) === REQUEST_USER,
    );

  const guardsOf = (target: object): unknown[] =>
    Reflect.getMetadata(GUARDS_METADATA, target) ?? [];
  const handler = (method: (typeof METHODS)[number]) =>
    ReservationController.prototype[method];

  beforeEach(async () => {
    jest.resetAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [ReservationController],
      providers: [{ provide: ReservationService, useValue: mockService }],
    })
      .overrideGuard(ThrottlerGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get(ReservationController);
  });

  it("should be mounted at 'reservation'", () => {
    expect(Reflect.getMetadata(PATH_METADATA, ReservationController)).toBe(
      'reservation',
    );
  });

  describe('routes', () => {
    it.each<[(typeof METHODS)[number], RequestMethod, string]>([
      ['create', RequestMethod.POST, '/'],
      ['findMine', RequestMethod.GET, 'me'],
      ['findOne', RequestMethod.GET, ':id'],
      ['cancel', RequestMethod.PATCH, ':id/cancel'],
    ])('should route %s as %p %p', (method, verb, path) => {
      expect(Reflect.getMetadata(METHOD_METADATA, handler(method))).toBe(verb);
      expect(Reflect.getMetadata(PATH_METADATA, handler(method))).toBe(path);
    });

    it("should declare GET me before GET :id so 'me' is not parsed as an id", () => {
      const names = Object.getOwnPropertyNames(ReservationController.prototype);

      expect(names.indexOf('findMine')).toBeGreaterThan(-1);
      expect(names.indexOf('findMine')).toBeLessThan(names.indexOf('findOne'));
    });
  });

  describe('access', () => {
    it.each(METHODS)(
      'should require authentication for %s with no role restriction',
      (method) => {
        expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler(method))).toBe(
          undefined,
        );
        expect(Reflect.getMetadata(ROLES_KEY, handler(method))).toBe(undefined);
      },
    );

    it('should not set roles or public at class level', () => {
      expect(
        Reflect.getMetadata(ROLES_KEY, ReservationController),
      ).toBeUndefined();
      expect(
        Reflect.getMetadata(IS_PUBLIC_KEY, ReservationController),
      ).toBeUndefined();
    });

    it.each(METHODS)('should read the caller of %s with @CurrentUser', (m) => {
      expect(currentUserArgs(m)).toHaveLength(1);
    });
  });

  describe('serialization', () => {
    it('should serialize responses with ClassSerializerInterceptor', () => {
      expect(
        Reflect.getMetadata(INTERCEPTORS_METADATA, ReservationController),
      ).toContain(ClassSerializerInterceptor);
    });
  });

  describe('throttle', () => {
    it('should guard create with ThrottlerGuard', () => {
      expect(guardsOf(handler('create'))).toEqual([ThrottlerGuard]);
    });

    it('should limit create to 10 requests per 60000 ms', () => {
      const create = handler('create');

      expect(Reflect.getMetadata(`${THROTTLER_LIMIT}default`, create)).toBe(10);
      expect(Reflect.getMetadata(`${THROTTLER_TTL}default`, create)).toBe(
        60000,
      );
    });
  });

  describe('body', () => {
    // The global ValidationPipe validates against this metatype; a wrong or
    // missing type would let any body through unvalidated.
    it('should type the create body as CreateReservationDto', () => {
      const [, body] =
        routeArgs('create').find(
          ([key]) => key.split(':')[0] === String(RouteParamtypes.BODY),
        ) ?? [];
      const paramTypes: unknown[] =
        Reflect.getMetadata(
          'design:paramtypes',
          ReservationController.prototype,
          'create',
        ) ?? [];

      expect(body?.index).toEqual(expect.any(Number));
      expect(paramTypes[body?.index ?? -1]).toBe(CreateReservationDto);
    });
  });

  describe('id param', () => {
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
        expect(arg?.factory?.('id', ctx)).toBe('0x10');
      },
    );
  });

  describe('delegation', () => {
    it('should pass the dto and caller to create and return the result', async () => {
      const dto: CreateReservationDto = { showtimeId: 10, seatIds: [1, 2] };
      const created = { id: 50 };
      mockService.create.mockResolvedValue(created);

      await expect(controller.create(dto, USER)).resolves.toBe(created);
      expect(mockService.create).toHaveBeenCalledWith(dto, USER);
    });

    it('should pass the caller to findMine and return the split lists', async () => {
      const mine = { upcoming: [{ id: 1 }], past: [] };
      mockService.findMine.mockResolvedValue(mine);

      await expect(controller.findMine(USER)).resolves.toBe(mine);
      expect(mockService.findMine).toHaveBeenCalledWith(USER);
    });

    it('should pass the id and caller to findOneAsRequester', async () => {
      const found = { id: 4 };
      mockService.findOneAsRequester.mockResolvedValue(found);

      await expect(controller.findOne(4, USER)).resolves.toBe(found);
      expect(mockService.findOneAsRequester).toHaveBeenCalledWith(4, USER);
    });

    it('should pass the id and caller to cancel', async () => {
      const cancelled = { id: 4, status: 'cancelled' };
      mockService.cancel.mockResolvedValue(cancelled);

      await expect(controller.cancel(4, USER)).resolves.toBe(cancelled);
      expect(mockService.cancel).toHaveBeenCalledWith(4, USER);
    });
  });
});
