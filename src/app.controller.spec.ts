import { Test, TestingModule } from '@nestjs/testing';
import { AppController } from './app.controller';
import { AuthService } from './auth/auth.service';
import { RegisterDto } from './auth/dto/register.dto';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ThrottlerGuard } from '@nestjs/throttler';
import {
  THROTTLER_LIMIT,
  THROTTLER_TTL,
} from '@nestjs/throttler/dist/throttler.constants';
import { LocalAuthGuard } from './auth/local-auth.guard';

describe('AppController', () => {
  let appController: AppController;
  const mockAuthService = {
    login: jest.fn(),
    signUp: jest.fn(),
  };

  beforeEach(async () => {
    // resetAllMocks so no implementation or *Once queue leaks between tests;
    // each test stubs the service calls it relies on.
    jest.resetAllMocks();

    const app: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [{ provide: AuthService, useValue: mockAuthService }],
    })
      .overrideGuard(ThrottlerGuard)
      .useValue({ canActivate: () => true })
      .compile();

    appController = app.get<AppController>(AppController);
  });

  describe('login', () => {
    it('should return an access token for the authenticated user', async () => {
      const user = { id: 1, email: 'test@example.com' };
      const token = { access_token: 'token' };
      mockAuthService.login.mockResolvedValue(token);

      const result = await appController.login({ user });

      expect(mockAuthService.login).toHaveBeenCalledWith(user);
      expect(result).toEqual(token);
    });
  });

  describe('login rate limit', () => {
    // The e2e suite covers the guard itself; this pins the wiring.
    it('should run ThrottlerGuard before LocalAuthGuard, so a blocked attempt never reaches bcrypt', () => {
      const guards = Reflect.getMetadata(
        GUARDS_METADATA,
        AppController.prototype.login,
      );

      expect(guards).toEqual([ThrottlerGuard, LocalAuthGuard]);
    });

    it('should limit login to 10 attempts per 60 s', () => {
      const handler = AppController.prototype.login;

      expect(Reflect.getMetadata(`${THROTTLER_LIMIT}default`, handler)).toBe(
        10,
      );
      expect(Reflect.getMetadata(`${THROTTLER_TTL}default`, handler)).toBe(
        60_000,
      );
    });

    it('should not rate-limit register', () => {
      expect(
        Reflect.getMetadata(GUARDS_METADATA, AppController.prototype.register),
      ).toBeUndefined();
    });
  });

  describe('register', () => {
    it('should pass the register DTO itself to signUp', async () => {
      const dto = {
        firstname: 'John',
        lastname: 'Doe',
        email: 'john@example.com',
        password: 'password123',
      };
      const created = { id: 1, ...dto, isAdmin: false };
      mockAuthService.signUp.mockResolvedValue(created);

      const result = await appController.register(dto);

      expect(mockAuthService.signUp.mock.calls[0][0]).toBe(dto);
      expect(result).toEqual(created);
    });

    it('should type the register body parameter as RegisterDto', () => {
      const paramTypes = Reflect.getMetadata(
        'design:paramtypes',
        AppController.prototype,
        'register',
      );

      expect(paramTypes[0]).toBe(RegisterDto);
    });
  });
});
