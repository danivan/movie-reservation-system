import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { SeedService } from './seed.service';
import { UserService } from 'src/user/user.service';
import { spyOnAllLogging } from '../../test/utils/spy-on-logging';

describe('SeedService', () => {
  let service: SeedService;
  let logging: ReturnType<typeof spyOnAllLogging>;
  const mockUserService = {
    countAdmins: jest.fn(),
    findOneByEmail: jest.fn(),
    create: jest.fn(),
  };
  const mockConfigService = {
    getOrThrow: jest.fn(),
  };

  const ADMIN_EMAIL = 'root-7c1e@x.dev';
  const ADMIN_PASSWORD = 'pw-secret-4b9d-long';

  // Config values by key; a missing key throws like the real getOrThrow.
  const setConfig = (values: Record<string, string>) => {
    mockConfigService.getOrThrow.mockImplementation((key: string) => {
      if (!(key in values)) {
        throw new TypeError(`Configuration key "${key}" does not exist`);
      }
      return values[key];
    });
  };

  // Everything passed to any console or Nest Logger channel.
  const loggedOutput = () =>
    logging.spies
      .flatMap(({ spy }) => spy.mock.calls)
      .flat()
      .map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg)))
      .join('\n');

  beforeEach(async () => {
    jest.resetAllMocks();
    setConfig({ ADMIN_EMAIL, ADMIN_PASSWORD });
    mockUserService.countAdmins.mockResolvedValue(0);
    mockUserService.findOneByEmail.mockResolvedValue(null);
    mockUserService.create.mockImplementation(async (dto) => ({
      id: 1,
      ...dto,
    }));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SeedService,
        { provide: UserService, useValue: mockUserService },
        { provide: ConfigService, useValue: mockConfigService },
      ],
    }).compile();

    service = module.get(SeedService);
    logging = spyOnAllLogging();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('seedInitialAdmin', () => {
    it('should create an admin from ADMIN_EMAIL and ADMIN_PASSWORD when none exists', async () => {
      await expect(service.seedInitialAdmin()).resolves.toBe('created');

      expect(mockUserService.create).toHaveBeenCalledTimes(1);
      expect(mockUserService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          email: ADMIN_EMAIL,
          // Plaintext: UserService.create is the only place that hashes.
          password: ADMIN_PASSWORD,
          isAdmin: true,
        }),
      );
    });

    it('should trim and lowercase ADMIN_EMAIL like the API does', async () => {
      setConfig({ ADMIN_EMAIL: '  Root@X.DEV ', ADMIN_PASSWORD });

      await service.seedInitialAdmin();

      expect(mockUserService.findOneByEmail).toHaveBeenCalledWith('root@x.dev');
      expect(mockUserService.create).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'root@x.dev' }),
      );
    });

    it.each([1, 3])(
      'should skip without creating when %p admin(s) already exist',
      async (count) => {
        mockUserService.countAdmins.mockResolvedValue(count);

        await expect(service.seedInitialAdmin()).resolves.toBe('skipped');

        expect(mockUserService.create).not.toHaveBeenCalled();
      },
    );

    it('should refuse to promote an existing non-admin with the same email', async () => {
      mockUserService.findOneByEmail.mockResolvedValue({
        id: 9,
        email: ADMIN_EMAIL,
        isAdmin: false,
      });

      await expect(service.seedInitialAdmin()).rejects.toThrow(
        /refusing to promote/,
      );
      expect(mockUserService.create).not.toHaveBeenCalled();
    });

    it.each(['ADMIN_EMAIL', 'ADMIN_PASSWORD'])(
      'should fail without touching the DB when %s is missing',
      async (missing) => {
        const values: Record<string, string> = { ADMIN_EMAIL, ADMIN_PASSWORD };
        delete values[missing];
        setConfig(values);

        await expect(service.seedInitialAdmin()).rejects.toThrow(missing);
        expect(mockUserService.countAdmins).not.toHaveBeenCalled();
        expect(mockUserService.create).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['a malformed email', { ADMIN_EMAIL: 'not-an-email' }, 'email'],
      ['a 7-char password', { ADMIN_PASSWORD: 'x'.repeat(7) }, 'password'],
      ['a 73-char password', { ADMIN_PASSWORD: 'x'.repeat(73) }, 'password'],
      [
        'a NUL in the password',
        { ADMIN_PASSWORD: 'abc\u0000defgh' },
        'password',
      ],
    ])(
      'should reject %s naming only the field, without touching the DB',
      async (_label, override, field) => {
        setConfig({ ADMIN_EMAIL, ADMIN_PASSWORD, ...override });

        const result = service.seedInitialAdmin();

        await expect(result).rejects.toThrow(
          `Invalid admin seed config: ${field}`,
        );
        const message = await result.catch((e: Error) => e.message);
        for (const value of Object.values(override)) {
          expect(message).not.toContain(value);
        }
        expect(mockUserService.countAdmins).not.toHaveBeenCalled();
      },
    );

    it('should never log the admin email or password', async () => {
      await service.seedInitialAdmin();
      mockUserService.countAdmins.mockResolvedValue(1);
      await service.seedInitialAdmin();

      const logged = loggedOutput();
      expect(logged).toContain('Initial admin created');
      expect(logged).toContain('skipping');
      expect(logged).not.toContain(ADMIN_EMAIL);
      expect(logged).not.toContain(ADMIN_PASSWORD);
    });
  });
});
