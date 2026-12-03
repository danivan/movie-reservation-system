import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { UserModule } from 'src/user/user.module';
import { buildTypeOrmOptions } from './typeorm-options';
import { SeedService } from './seed.service';

// Just enough of the app for seeding: no HTTP, auth or JWT config needed.
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, cache: true }),
    TypeOrmModule.forRootAsync({
      useFactory: (configService: ConfigService) => ({
        ...buildTypeOrmOptions((key) => configService.get<string>(key)),
        // Seeding a fresh database must not depend on the app having run.
        migrationsRun: true,
      }),
      inject: [ConfigService],
    }),
    UserModule,
  ],
  providers: [SeedService],
})
export class SeedModule {}
