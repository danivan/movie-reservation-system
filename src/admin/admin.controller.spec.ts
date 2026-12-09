import { Test, TestingModule } from '@nestjs/testing';
import { ClassSerializerInterceptor, RequestMethod } from '@nestjs/common';
import {
  GUARDS_METADATA,
  INTERCEPTORS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
// Internal import: the enum isn't re-exported from the package root.
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { ThrottlerGuard } from '@nestjs/throttler';
import { ROLES_KEY } from 'src/decorators/role.decorator';
import { IS_PUBLIC_KEY } from 'src/decorators/public.decorator';
import { ReservationStatus, Role } from 'src/types';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { FindAdminReservationsQueryDto } from './dto/find-admin-reservations-query.dto';
import { ReportRangeQueryDto } from './dto/report-range-query.dto';
import { RevenueReportQueryDto } from './dto/revenue-report-query.dto';

type RouteArg = { index?: number; data?: unknown };

describe('AdminController', () => {
  let controller: AdminController;
  const mockService = {
    findReservations: jest.fn(),
    showtimeReport: jest.fn(),
    revenueReport: jest.fn(),
  };

  const METHODS = [
    'findReservations',
    'showtimeReport',
    'revenueReport',
  ] as const;
  type Method = (typeof METHODS)[number];

  const handler = (method: Method) => AdminController.prototype[method];

  // The metatype the global ValidationPipe validates @Query() against.
  const queryType = (method: Method): unknown => {
    const meta: Record<string, RouteArg> =
      Reflect.getMetadata(ROUTE_ARGS_METADATA, AdminController, method) ?? {};
    const [, query] =
      Object.entries(meta).find(
        ([key]) => key.split(':')[0] === String(RouteParamtypes.QUERY),
      ) ?? [];
    const paramTypes: unknown[] =
      Reflect.getMetadata(
        'design:paramtypes',
        AdminController.prototype,
        method,
      ) ?? [];
    expect(query?.index).toEqual(expect.any(Number));
    // The whole query object, not a single key.
    expect(query?.data).toBeUndefined();
    return paramTypes[query?.index ?? -1];
  };

  beforeEach(async () => {
    jest.resetAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AdminController],
      providers: [{ provide: AdminService, useValue: mockService }],
    }).compile();

    controller = module.get(AdminController);
  });

  it("should be mounted at 'admin'", () => {
    expect(Reflect.getMetadata(PATH_METADATA, AdminController)).toBe('admin');
  });

  describe('routes', () => {
    it.each<[Method, string]>([
      ['findReservations', 'reservations'],
      ['showtimeReport', 'reports/showtimes'],
      ['revenueReport', 'reports/revenue'],
    ])('should route %s as GET %p', (method, path) => {
      expect(Reflect.getMetadata(METHOD_METADATA, handler(method))).toBe(
        RequestMethod.GET,
      );
      expect(Reflect.getMetadata(PATH_METADATA, handler(method))).toBe(path);
    });

    it.each<[Method, unknown]>([
      ['findReservations', FindAdminReservationsQueryDto],
      ['showtimeReport', ReportRangeQueryDto],
      ['revenueReport', RevenueReportQueryDto],
    ])(
      'should type the %s query as %p so the global pipe validates it',
      (method, dto) => {
        expect(queryType(method)).toBe(dto);
      },
    );
  });

  describe('access', () => {
    it('should restrict the whole controller to admins', () => {
      expect(Reflect.getMetadata(ROLES_KEY, AdminController)).toEqual([
        Role.ADMIN,
      ]);
    });

    it('should not mark the controller public', () => {
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, AdminController)).toBe(
        undefined,
      );
    });

    it.each(METHODS)('should not mark %s public', (method) => {
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler(method))).toBe(
        undefined,
      );
    });

    it.each(METHODS)(
      'should not widen the roles of %s beyond admin',
      (method) => {
        const roles: unknown = Reflect.getMetadata(ROLES_KEY, handler(method));
        expect([undefined, [Role.ADMIN]]).toContainEqual(roles);
      },
    );
  });

  describe('serialization and throttling', () => {
    it('should serialize responses with ClassSerializerInterceptor', () => {
      expect(
        Reflect.getMetadata(INTERCEPTORS_METADATA, AdminController),
      ).toContain(ClassSerializerInterceptor);
    });

    it.each(METHODS)('should not throttle %s', (method) => {
      const guards: unknown[] = [
        ...(Reflect.getMetadata(GUARDS_METADATA, AdminController) ?? []),
        ...(Reflect.getMetadata(GUARDS_METADATA, handler(method)) ?? []),
      ];
      expect(guards).not.toContain(ThrottlerGuard);
    });
  });

  describe('delegation', () => {
    it('should pass the query to findReservations and return the page', async () => {
      const query: FindAdminReservationsQueryDto = {
        from: '2027-01-01',
        to: '2027-01-31',
        showtimeId: 7,
        userId: 9,
        status: ReservationStatus.CANCELLED,
        page: 2,
        limit: 5,
      };
      const page = { items: [{ id: 3 }], total: 6, page: 2, limit: 5 };
      mockService.findReservations.mockResolvedValue(page);

      await expect(controller.findReservations(query)).resolves.toBe(page);
      expect(mockService.findReservations).toHaveBeenCalledWith(query);
    });

    it('should pass the query to showtimeReport and return the page', async () => {
      const query: ReportRangeQueryDto = {
        from: '2027-01-01',
        to: '2027-01-31',
        page: 1,
        limit: 20,
      };
      const page = { items: [{ showtimeId: 10 }], total: 1, page: 1 };
      mockService.showtimeReport.mockResolvedValue(page);

      await expect(controller.showtimeReport(query)).resolves.toBe(page);
      expect(mockService.showtimeReport).toHaveBeenCalledWith(query);
    });

    it('should pass the query to revenueReport and return the report', async () => {
      const query: RevenueReportQueryDto = {
        from: '2027-01-01',
        to: '2027-01-31',
        groupBy: 'movie',
      };
      const report = { totalRevenue: '30.00', rows: [] };
      mockService.revenueReport.mockResolvedValue(report);

      await expect(controller.revenueReport(query)).resolves.toBe(report);
      expect(mockService.revenueReport).toHaveBeenCalledWith(query);
    });
  });
});
