import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import {
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtStrategy } from './jwt.strategy';
import { UserService } from 'src/user/user.service';
import { spyOnAllLogging } from '../../test/utils/spy-on-logging';

describe('JwtStrategy', () => {
  let strategy: JwtStrategy;
  let logging: ReturnType<typeof spyOnAllLogging>;
  const mockConfigService = {
    getOrThrow: jest.fn(),
  };
  const mockUserService = {
    findById: jest.fn(),
  };

  // Differs from the DB row in email and isAdmin, so a test fails if
  // validate() trusts the token instead of the DB.
  const payload = {
    email: 'stale@x.dev',
    sub: 7,
    isAdmin: true,
    iat: 1,
    exp: 2,
  };
  const dbUser = {
    id: 7,
    email: 'current@x.dev',
    password: 'stored-hash',
    firstname: 'A',
    lastname: 'B',
    isAdmin: false,
  };

  beforeEach(async () => {
    // resetAllMocks (not clearAllMocks) so no implementation leaks between
    // tests; the defaults are re-stubbed below.
    jest.resetAllMocks();
    mockConfigService.getOrThrow.mockReturnValue('test-secret');
    mockUserService.findById.mockImplementation(async (id: number) =>
      id === dbUser.id ? { ...dbUser } : null,
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        JwtStrategy,
        { provide: ConfigService, useValue: mockConfigService },
        { provide: UserService, useValue: mockUserService },
      ],
    }).compile();

    strategy = module.get<JwtStrategy>(JwtStrategy);
    // Spy after compile so only validate() is inside the spy window.
    logging = spyOnAllLogging();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('constructor', () => {
    it('should read JWT_SECRET with getOrThrow', () => {
      expect(mockConfigService.getOrThrow).toHaveBeenCalledWith('JWT_SECRET');
    });
  });

  describe('validate', () => {
    it('should look the user up by the token subject', async () => {
      await strategy.validate(payload);

      expect(mockUserService.findById).toHaveBeenCalledTimes(1);
      expect(mockUserService.findById).toHaveBeenCalledWith(7);
    });

    it('should take email and isAdmin from the DB row, not the token', async () => {
      const user = await strategy.validate(payload);

      expect(user).toStrictEqual({
        id: 7,
        username: 'current@x.dev',
        isAdmin: false,
      });
    });

    it('should grant admin when the DB row is an admin even if the token says otherwise', async () => {
      mockUserService.findById.mockResolvedValue({ ...dbUser, isAdmin: true });

      const nonAdminToken = { ...payload, isAdmin: false };

      const user = await strategy.validate(nonAdminToken);

      expect(user.isAdmin).toBe(true);
    });

    it('should not expose the password hash', async () => {
      const user = await strategy.validate(payload);

      expect(user).not.toHaveProperty('password');
    });

    it('should reject a token whose user no longer exists with 401', async () => {
      await expect(
        strategy.validate({ ...payload, sub: 8 }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it.each([
      ['missing', undefined],
      ['a string', '7'],
      ['a float', 7.5],
      ['null', null],
      ['0', 0],
      ['negative', -1],
      ['above the Postgres integer max', 2147483648],
    ])(
      'should reject a subject that is %s with 401 without a lookup',
      async (_label, sub) => {
        await expect(
          strategy.validate({ ...payload, sub }),
        ).rejects.toBeInstanceOf(UnauthorizedException);
        expect(mockUserService.findById).not.toHaveBeenCalled();
      },
    );

    it('should propagate a lookup failure unchanged', async () => {
      const err = new InternalServerErrorException('Failed to read user');
      mockUserService.findById.mockRejectedValue(err);

      await expect(strategy.validate(payload)).rejects.toBe(err);
    });

    it('should not log the payload on any console or Nest Logger channel', async () => {
      await strategy.validate(payload);

      logging.expectNoLogging();
    });
  });
});
