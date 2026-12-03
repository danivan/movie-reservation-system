import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UserService } from 'src/user/user.service';
import { CreateUserDto } from 'src/user/dto/create-user.dto';

export type SeedResult = 'created' | 'skipped';

@Injectable()
export class SeedService {
  private readonly logger = new Logger(SeedService.name);

  constructor(
    private readonly userService: UserService,
    private readonly configService: ConfigService,
  ) {}

  // Creates the first admin from ADMIN_EMAIL / ADMIN_PASSWORD. Idempotent:
  // once any admin exists it does nothing, so rerunning is safe and changing
  // the env vars later never adds admins.
  async seedInitialAdmin(): Promise<SeedResult> {
    const dto = plainToInstance(CreateUserDto, {
      firstname: 'Admin',
      lastname: 'User',
      email: this.configService.getOrThrow<string>('ADMIN_EMAIL'),
      password: this.configService.getOrThrow<string>('ADMIN_PASSWORD'),
      isAdmin: true,
    });
    const errors = await validate(dto);
    if (errors.length > 0) {
      // Property names only: the values are the admin's credentials.
      const fields = errors.map((e) => e.property).join(', ');
      throw new Error(`Invalid admin seed config: ${fields}`);
    }

    if ((await this.userService.countAdmins()) > 0) {
      this.logger.log('An admin already exists; skipping');
      return 'skipped';
    }

    // Never promote an existing account: whoever registered it first knows
    // its password, so promoting it would hand them admin.
    if (await this.userService.findOneByEmail(dto.email)) {
      throw new Error(
        'ADMIN_EMAIL belongs to an existing non-admin user; refusing to promote it',
      );
    }

    await this.userService.create(dto);
    this.logger.log('Initial admin created');
    return 'created';
  }
}
