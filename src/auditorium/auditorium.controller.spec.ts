import { Test, TestingModule } from '@nestjs/testing';
import { ClassSerializerInterceptor } from '@nestjs/common';
import {
  CUSTOM_ROUTE_ARGS_METADATA,
  INTERCEPTORS_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
import { ParseIdPipe } from 'src/pipes/parse-id.pipe';
import { ROLES_KEY } from 'src/decorators/role.decorator';
import { IS_PUBLIC_KEY } from 'src/decorators/public.decorator';
import { Role } from 'src/types';
import { AuditoriumController } from './auditorium.controller';
import { AuditoriumService } from './auditorium.service';

type RouteArg = { data?: unknown; pipes?: unknown[] };

describe('AuditoriumController', () => {
  let controller: AuditoriumController;
  const mockService = {
    create: jest.fn(),
    findAll: jest.fn(),
    findOne: jest.fn(),
    update: jest.fn(),
    remove: jest.fn(),
  };

  const idRouteArg = (method: string): [string, RouteArg] | undefined => {
    const args: Record<string, RouteArg> =
      Reflect.getMetadata(ROUTE_ARGS_METADATA, AuditoriumController, method) ??
      {};
    return Object.entries(args).find(([, arg]) => arg.data === 'id');
  };

  beforeEach(async () => {
    jest.resetAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuditoriumController],
      providers: [{ provide: AuditoriumService, useValue: mockService }],
    }).compile();

    controller = module.get(AuditoriumController);
  });

  describe('access', () => {
    it.each(['create', 'update', 'remove'] as const)(
      'should restrict %s to admins',
      (method) => {
        expect(
          Reflect.getMetadata(
            ROLES_KEY,
            AuditoriumController.prototype[method],
          ),
        ).toEqual([Role.ADMIN]);
        expect(
          Reflect.getMetadata(
            IS_PUBLIC_KEY,
            AuditoriumController.prototype[method],
          ),
        ).toBeUndefined();
      },
    );

    it.each(['findAll', 'findOne'] as const)(
      'should make %s public with no role restriction',
      (method) => {
        const handler = AuditoriumController.prototype[method];
        expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBe(true);
        expect(Reflect.getMetadata(ROLES_KEY, handler)).toBeUndefined();
      },
    );

    it('should not set roles or public at class level', () => {
      expect(
        Reflect.getMetadata(ROLES_KEY, AuditoriumController),
      ).toBeUndefined();
      expect(
        Reflect.getMetadata(IS_PUBLIC_KEY, AuditoriumController),
      ).toBeUndefined();
    });
  });

  describe('serialization', () => {
    // capacity exists only via the @Expose() getter, so responses must go
    // through ClassSerializerInterceptor.
    it('should serialize responses with ClassSerializerInterceptor', () => {
      expect(
        Reflect.getMetadata(INTERCEPTORS_METADATA, AuditoriumController),
      ).toContain(ClassSerializerInterceptor);
    });
  });

  describe('id param', () => {
    it.each(['findOne', 'update', 'remove'])(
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
  });

  describe('delegation', () => {
    it('should pass the create dto through and return the result', async () => {
      const dto = { name: 'Hall', rows: 1, seatsPerRow: 2 };
      const created = { id: 1, ...dto };
      mockService.create.mockResolvedValue(created);

      await expect(controller.create(dto)).resolves.toBe(created);
      expect(mockService.create.mock.calls[0][0]).toBe(dto);
    });

    it('should return the list from findAll', async () => {
      mockService.findAll.mockResolvedValue([]);

      await expect(controller.findAll()).resolves.toEqual([]);
    });

    it('should pass the id to findOne', async () => {
      mockService.findOne.mockResolvedValue({ id: 4 });

      await expect(controller.findOne(4)).resolves.toEqual({ id: 4 });
      expect(mockService.findOne).toHaveBeenCalledWith(4);
    });

    it('should pass the id and dto to update', async () => {
      mockService.update.mockResolvedValue({ id: 4, name: 'New' });

      await controller.update(4, { name: 'New' });

      expect(mockService.update).toHaveBeenCalledWith(4, { name: 'New' });
    });

    it('should pass the id to remove', async () => {
      mockService.remove.mockResolvedValue(undefined);

      await controller.remove(4);

      expect(mockService.remove).toHaveBeenCalledWith(4);
    });
  });
});
