# CLAUDE.md

Guidance for Claude Code when working in this repository.

## Project overview

Movie Reservation System: a REST API backend where users sign up, browse movies and showtimes, and reserve seats. Admins manage movies, showtimes and users, and view reservation reports.

## Commands

```bash
nvm use                     # Node 24 from .nvmrc
npm ci
docker compose up -d        # Postgres; reads DB_* from .env
npm run start:dev           # watch mode, default port 3000 (PORT env)
npm run build               # nest build -> dist/
npm test                    # unit tests (src/**/*.spec.ts); jest via node --experimental-vm-modules
npm test -- user.service    # single test file by name pattern
npm run test:e2e            # e2e (test/*.e2e-spec.ts), needs a running DB
npm run test:cov
npm run lint                # eslint WITH --fix
npm run format              # prettier --write src + test
npm run seed                # create the initial admin from ADMIN_* (idempotent)
npm run migration:generate -- src/database/migrations/<Name>   # diff entities vs DB
npm run migration:check     # fails if entities and migrations disagree
npm run migration:run       # also runs automatically at app startup
npm run migration:revert
```

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs on push/PR to `main` with the Node version from `.nvmrc`: `npm ci` → `npx eslint "{src,apps,libs,test}/**/*.ts"` (no `--fix`) → `npm test` → `npm run build`. Run the same three checks locally before committing.

### Environment variables

Loaded via `ConfigModule.forRoot({ isGlobal: true, cache: true })` from `.env` (git-ignored; never read or commit it).

| Variable                                                      | Used by                                                                                                            |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `DB_HOST`, `DB_PORT`, `DB_USERNAME`, `DB_PASSWORD`, `DB_NAME` | TypeORM ([src/app.module.ts](src/app.module.ts)) and docker-compose                                                |
| `JWT_SECRET`, `JWT_EXPIRATION`                                | `JwtModule` / `JwtStrategy`; **required** (read with `getOrThrow`, so the app fails at startup if they're missing) |
| `JWT_SALT_OR_ROUNDS`                                          | bcrypt salt rounds in `UserService`; integer 10–15 (default 10), validated once, else the app fails at startup     |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD`                               | `npm run seed` only; required there, validated with `CreateUserDto` rules, never logged                            |
| `APP_TIMEZONE`                                                | Day bounds for `GET /showtime?date=`; `UTC` or an IANA `Area/Location` name (default `UTC`), validated at startup  |
| `CLEANUP_BUFFER_MIN`                                          | Minutes added to a movie's duration for a showtime's `endsAt`; integer 0–120 (default 15), validated at startup    |
| `PORT`                                                        | HTTP port (default 3000)                                                                                           |

## Architecture

```
src/
  main.ts                  bootstrap
  app.module.ts            global guards (APP_GUARD), ValidationPipe (APP_PIPE); TypeORM via database/typeorm-options
  database/                typeorm-options.ts (ENTITIES, MIGRATIONS), data-source.ts (CLI), migrations/, seed.*
  validation-pipe.options.ts  shared ValidationPipe options (whitelist, forbidNonWhitelisted, transform)
  app.controller.ts        POST /auth/login, POST /auth/register
  auth/                    AuthService, Passport local + JWT strategies, guards, dto/register.dto.ts
  user/                    UserModule: controller, service, dto/, entities/
  movie/                   MovieModule: public reads, admin writes; controller, service, dto/, entities/
  auditorium/              AuditoriumModule: Auditorium + Seat entities; public reads, admin writes
  showtime/                ShowtimeModule: public date/id/seat-map reads, admin writes; overlap exclusion, delete rules
  reservation/             ReservationModule: Reservation + ReservationSeat; book, list mine, view, cancel (authenticated)
  admin/                   AdminModule: admin-only reservation list and reports (SQL aggregates); no entities of its own
  common/                  shared helpers: string-validation.ts (trim, NO_NUL), time-zone.ts (APP_TIMEZONE, dates, ranges),
                           pagination.ts (PaginationQueryDto, Paginated<T>), query-transform.ts (toIntIfDigits), assert-id.ts
  pipes/                   ParseIdPipe (numeric ids within the Postgres integer range)
  decorators/              @Public(), @Roles(...), @IdParam(), @CurrentUser()
  types/index.ts           shared enums (Role, Genre, ReservationStatus) and AuthUser (req.user)
test/                      e2e tests + jest-e2e.json; utils/ holds shared test helpers
```

- **Auth is global.** `JwtAuthGuard` and `RolesGuard` are registered as `APP_GUARD`, so every route requires a Bearer JWT unless marked `@Public()`. Restrict to admins with `@Roles(Role.ADMIN)`. Catalogue resources follow `MovieController`: `@Public()` on the `GET` routes and `@Roles(Role.ADMIN)` on every write.
- **Auditoriums and seats:** `POST /auditorium` `{ name, rows ≤ 50, seatsPerRow ≤ 100 }` creates the auditorium and all its seats (1-based `row`, `number`) in one transaction. The layout is fixed after that: `UpdateAuditoriumDto` accepts only `name`, because showtimes and reservations reference individual seat ids. `capacity` is a serialized getter (`rows * seatsPerRow`). `GET /auditorium/:id` includes the ordered seats; the list doesn't. Deleting an auditorium cascades to its seats; any showtime (past or future), or a reservation referencing its seats, blocks the delete with 409.
- **User access:** `GET /user` is admin-only. `GET /user/:id` is for admins or the account owner (`UserService.findOneAsRequester`, 403 before any lookup). `GET /user/me` returns the caller. Read the caller with `@CurrentUser() user: AuthUser`.
- **Showtimes:** a showtime links a movie and an auditorium from `startsAt` to `endsAt`.
  - `endsAt` is computed: `startsAt` + the movie's `durationMinutes` + `CLEANUP_BUFFER_MIN`. It is fixed at create/reschedule, so a later change to the movie's duration doesn't move existing showtimes.
  - Overlaps are rejected by a `btree_gist` exclusion constraint on (`auditoriumId`, `tstzrange(startsAt, endsAt)`). Ranges are `[)`, so back-to-back slots are fine. Don't add an app-level overlap check: the constraint is atomic, a check-then-insert isn't.
  - `price` is `numeric(10,2)` and stays a decimal string end to end.
  - `startsAt` must carry an explicit offset and be in the future. A showtime that has started (`startsAt <= now`) can't be changed or deleted (409), because it is history for reports.
  - `GET /showtime?date=YYYY-MM-DD[&movieId=n]` (public, 100 per 60 s) computes the day bounds in SQL with `AT TIME ZONE` in `APP_TIMEZONE`. It returns `[{ movie, showtimes }]`, with each showtime's auditorium trimmed to `{ id, name }`. Abbreviations like `CET` are rejected at startup, because Postgres reads them as fixed offsets.
  - **Delete rules:** both FKs are `ON DELETE RESTRICT`. `MovieService.remove` deletes the movie's future showtimes and the movie in one transaction (through `manager.delete(Showtime, …)`, so MovieModule doesn't depend on ShowtimeModule). A showtime that has started, or one with reservations, blocks it with 409.
  - **With reservations:** a PATCH that changes `startsAt`, `auditoriumId` or `movieId` gets 409 when **any** reservation exists (cancelled ones too, since they are history and their seat rows point at this auditorium). The check runs inside a transaction that locks the showtime `FOR UPDATE`. A price-only PATCH is allowed, because reservations store a price snapshot. Any reservation blocks `DELETE` (FK RESTRICT → 409).
  - `GET /showtime/:id/seats` (public, 100 per 60 s) lists the auditorium's seats with `available`, computed by a LEFT JOIN on active `reservation_seat` rows.
- **Reservations:** every route needs a JWT. Users book for themselves; admins can view and cancel anyone's.
  - `POST /reservation` `{ showtimeId, seatIds: 1–10 unique ids }` (10 per 60 s). In one `READ COMMITTED` transaction it locks the showtime `FOR SHARE`, rejects a started showtime (400) and any seat outside its auditorium (400), then inserts the `Reservation` and one `ReservationSeat` per seat.
  - **Overbooking guard:** a partial unique index on `reservation_seat (showtimeId, seatId) WHERE active`, so a double booking fails with `23505` → 409 `Seat(s) already taken` even under concurrency. Seat rows are inserted sorted by `seatId`, so overlapping bookings wait for each other instead of deadlocking (a `40P01` is also mapped to the same 409). Don't add an app-level availability check before the insert: the index is the guard.
  - **Money:** each seat row stores the showtime's `price` at booking time, and `totalPrice` is computed in integer cents, never as a JS float. Totals above `99999999.99` get 400. Views always show the stored snapshots.
  - `GET /reservation/me` returns `{ upcoming, past }`, cancelled ones included. `GET /reservation/:id` and `PATCH /reservation/:id/cancel` give 404, not 403, for someone else's reservation (the owner filter is in the `WHERE`), so ids don't leak.
  - **Cancel:** locks the reservation row alone `FOR UPDATE` (no joins: Postgres rejects `FOR UPDATE` on an outer join), refuses a second cancel (409) or a started showtime (400), then sets `status = cancelled`, `cancelledAt`, and `active = false` on its seat rows, which frees the seats.
  - FKs: `reservation.userId` and `showtimeId`, `reservation_seat.showtimeId` and `seatId` are `RESTRICT`; `reservation_seat.reservationId` cascades. A user with reservations can't be deleted (409).
- **Admin reports** (`AdminController`, class-level `@Roles(Role.ADMIN)`, not throttled). Every `from`/`to` is a `YYYY-MM-DD` **local date of the showtime's `startsAt`** in `APP_TIMEZONE`, with the same SQL day bounds as `GET /showtime?date=`. `assertDateRange` (`src/common/time-zone.ts`) rejects `from > to` and spans over 366 days (400).
  - `GET /admin/reservations?from&to&showtimeId&userId&status&page&limit` → `{ items: ReservationView[], total, page, limit }`, newest first. All filters are optional; `page` is 1–10000 (default 1) and `limit` 1–100 (default 20), with defaults applied in `resolvePagination`, not as DTO initializers. Two steps: an id-only page query (`offset`/`limit`, **not** `skip`/`take`, which wraps a join in a DISTINCT that Postgres rejects), then `ReservationService.findViews(ids)`. The steps aren't one snapshot, which is acceptable for an admin list.
  - `GET /admin/reports/showtimes?from&to&page&limit` → per showtime: `capacity`, `seatsSold` (active seat rows), `occupancyPercent` and `revenue` (confirmed reservations). Showtimes with no sales are included with zeros.
  - `GET /admin/reports/revenue?from&to&groupBy=day|movie` → `totalRevenue`, `reservations` and `seatsSold`, plus rows per local day or per movie (revenue DESC). Only confirmed reservations count, and totals come from their own ungrouped query.
  - Aggregates are computed in SQL, never summed in JS. Per-row counts use correlated subqueries, so joins can't fan out. Money is `SUM(...)::text` with no precision cap (a `numeric(p,2)` cast could overflow on valid prices), and percentages are `numeric(5,2)::text`, so both stay decimal strings. `'confirmed'` and the zone are bound parameters.
- **Rate limiting** is opt-in per route. `ThrottlerModule.forRoot` is registered in `app.module.ts`, but `ThrottlerGuard` is not an `APP_GUARD`. A route opts in with `@UseGuards(ThrottlerGuard)` + `@Throttle(...)`. Today that is `GET /movie`, `GET /showtime` and `GET /showtime/:id/seats` (100 per 60 s each), `POST /reservation` (10 per 60 s) and `POST /auth/login` (10 per 60 s, with `ThrottlerGuard` listed before `LocalAuthGuard` so a blocked attempt never reaches bcrypt), per client IP. Counts are in-memory per app instance and keyed on `req.ip`, so behind a proxy `trust proxy` must be set. In controller unit tests, stub the guard with `overrideGuard(ThrottlerGuard)`. In e2e suites, `resetThrottle(app)` from `test/utils/reset-throttle.ts` empties the counters.
- **Validation is global and strict.** `APP_PIPE` applies `validationPipeOptions`, so request bodies must match their DTO's class-validator rules and unknown fields get a 400. Register with `RegisterDto` (no `isAdmin`); `signUp` also forces `isAdmin: false`. Login (passport-local) runs before pipes, so `AuthService.validateUser` type-checks its own inputs and rejects NUL bytes. Names reject NUL bytes too, because Postgres text columns can't store U+0000.
- **Query params:** they arrive as strings. Numeric ones use `@Transform(toIntIfDigits)` (`src/common/query-transform.ts`), so only plain decimal digits become numbers, and `0x10` or `1e3` fail `@IsInt`. Services re-check ids with the shared `assertId` (`src/common/assert-id.ts`) for callers that skip the pipe.
- **Params:** with `transform: true`, the global pipe coerces `@Param`/`@Query` values typed `number` with `+value`, so `0x10` becomes 16 before any param pipe sees it. Use `@IdParam()` from `src/decorators/id-param.decorator.ts` for `:id`. It is a custom decorator, so the global pipe skips it and `ParseIdPipe` receives the raw string: decimal digits only, in the range 1–2147483647.
- **Passwords** are hashed only in `UserService` (`create`, `update`, and the public `hashPassword`). Never hash elsewhere, and never store a plaintext password.
- **Login** trims and lowercases the email, and returns the same 401 for unknown emails and wrong passwords. An unknown email is compared against a dummy hash (warmed in `onModuleInit`), so the two cases take comparable time.
- **Roles** are derived from `User.isAdmin` (boolean), mapped to the `Role` enum (`user` | `admin`) in `RolesGuard`. The JWT payload is `{ email, sub: id, isAdmin }`, but `JwtStrategy.validate` reloads the user by `sub` on every request and builds `req.user = { id, username, isAdmin }` from the DB row. So a role change or deletion applies to the next request, and a deleted user's token gets 401. Never trust the token's `isAdmin`.
- **Role changes** go only through `PATCH /user/:id/role` `{ isAdmin }` (admin-only). `UpdateUserDto` omits `isAdmin`, so the generic PATCH gives 400 for it. `UserService.setRole` and `remove` refuse (409) to demote or delete the last admin. Both run under `pg_advisory_xact_lock(hashtext('user:admins'))` in `READ COMMITTED` (same reasoning as the movie duplicate check), so two concurrent requests can't remove the last two admins.
- **Initial admin:** `npm run seed` creates it from `ADMIN_EMAIL`/`ADMIN_PASSWORD` (through `UserService.create`, so hashing stays there). It is a no-op once any admin exists, and it refuses (exit 1) to promote an existing non-admin with that email, because whoever registered it knows its password.
- **Persistence:** TypeORM repositories injected with `@InjectRepository(Entity)`. Each entity must be registered both in the feature module (`TypeOrmModule.forFeature([...])`) and in `ENTITIES` in `src/database/typeorm-options.ts`, which both the app and the CLI data source use.
- **Migrations:** `synchronize` is off in every environment. The app runs pending migrations at startup (`migrationsRun: true`, also in e2e). After changing an entity, run `npm run migration:generate -- src/database/migrations/<Name>`, review the SQL, and add the class to `MIGRATIONS` in `typeorm-options.ts` (explicit list, no glob). Then `npm run migration:check` should report no changes. Things TypeORM can't diff (extensions such as `btree_gist`, exclusion constraints, backfills) are hand-written in a migration. The baseline migration is idempotent, so databases that `synchronize` built adopt it unchanged. That also means it can't reveal a mismatch on such a database, so verify schema changes against a fresh, empty database too. Its `down()` throws, because reverting it would drop all data. TypeORM takes no lock around startup migrations, so with more than one instance, run `migration:run` as a single deploy step before scaling out. `seed`/`migration:*` need dev dependencies (ts-node); in a production image use `npm run seed:prod` after `npm run build`.
- **Serialization:** sensitive columns use `@Exclude()` (e.g. `User.password`). Controllers that return entities need `@UseInterceptors(ClassSerializerInterceptor)`.

## Code formatting & conventions

### Tooling (enforced)

- **Prettier** ([.prettierrc](.prettierrc)): `singleQuote: true`, `trailingComma: "all"`; otherwise defaults (2-space indent, semicolons, 80-col print width, double quotes never used in TS).
- **ESLint** ([.eslintrc.js](.eslintrc.js)): `@typescript-eslint/recommended` + `plugin:prettier/recommended` (Prettier violations are lint errors). Off: `explicit-function-return-type`, `explicit-module-boundary-types`, `no-explicit-any`, `interface-name-prefix`. `no-unused-vars` is an error, but `ignoreRestSiblings: true` allows `const { password, ...rest } = user`.
- **TypeScript** ([tsconfig.json](tsconfig.json)): `strictNullChecks`, `noImplicitAny`, decorators + metadata enabled, target ES2021, CommonJS.

### Patterns to follow

- **Module layout:** one feature folder per domain (`src/<feature>/`) with `<feature>.module.ts`, `<feature>.controller.ts`, `<feature>.service.ts`, `dto/create-<feature>.dto.ts`, `dto/update-<feature>.dto.ts`, `entities/<feature>.entity.ts`, and co-located `*.spec.ts`. Generate with `npx nest g resource <name>`.
- **Naming:** kebab-case files with Nest suffixes (`.module`, `.controller`, `.service`, `.guard`, `.strategy`, `.decorator`, `.pipe`, `.dto`, `.entity`); PascalCase classes (`UserService`, `CreateUserDto`); singular entity names (`User`) and singular route prefixes (`@Controller('user')`). Enums are PascalCase with UPPER_CASE members (`Role.ADMIN = 'admin'`) in `src/types`.
- **Imports:** both `src/...` absolute paths (mapped in Jest via `moduleNameMapper`) and relative paths are used; prefer relative within a feature and `src/...` across features. Use `import * as bcrypt from 'bcrypt'` for CommonJS libs.
- **DI:** constructor injection with `private readonly`; repositories via `@InjectRepository(Entity) private <name>Repository: Repository<Entity>`.
- **DTOs:**
  - `Update*Dto extends PartialType(Create*Dto, { skipNullProperties: false })` from `@nestjs/mapped-types`. The option makes explicit `null` fail validation (400) instead of reaching a NOT NULL column (500).
  - For optional fields on the create DTO, use `@ValidateIf((_, v) => v !== undefined)` rather than `@IsOptional()`, which also lets `null` through.
  - Use `OmitType` for narrower request DTOs, e.g. `RegisterDto`.
  - Don't give DTO fields initializers: `PartialType` copies them, so a default would silently be written on every PATCH.
- **Controllers stay thin:** delegate to services; no business logic or repository access in controllers.
- **Errors:**
  - Throw Nest HTTP exceptions from services, e.g. `NotFoundException` with messages like `User with ID ${id} not found`.
  - Map DB errors by SQLSTATE code, not message text: `23505` → `ConflictException` (for tables with a unique column; `movie` has none, so there it is a 500). `23P01` (exclusion violation) → 409 overlap. `23503` (FK) → 404 on showtime writes, chosen by constraint name; 409 on movie/auditorium/showtime/user delete; 401 on a booking whose user was deleted mid-request. `23514` (CHECK) → 409. `40P01` (deadlock) on booking → 409. Anything else gets a generic `InternalServerErrorException` (`Failed to <action> user`) with no DB text (see `UserService.toHttpError`).
  - Duplicates that a unique index can't catch (e.g. `movie`'s title + `text` description + release date): check inside a `READ COMMITTED` transaction under `pg_advisory_xact_lock(hashtext($1))` keyed on the natural key, then throw `ConflictException` (see `MovieService.create`). A plain check-then-insert lets two concurrent requests both through, and a stricter isolation level would hide the row committed while waiting on the lock.
  - Do not throw bare `Error` in request paths; it becomes a 500 with no useful message. Startup config validation is the one exception.
- **Logging:**
  - Never log request bodies, JWT payloads, `req.user`, emails or password hashes. No `console.*` in production code.
  - Wrap reads as well as writes: every repository call goes through `try/catch` → `toHttpError(error, 'read' | ...)`. An unwrapped DB failure reaches Nest's default exception handler, which logs the whole `QueryFailedError`, including its parameters (G19).
  - Use Nest `Logger`, logging only an error's name, message and stack, never TypeORM's `query` or `parameters`.
  - Names and other free text reject NUL bytes via `NO_NUL` from `src/common/string-validation.ts`; don't redefine it per DTO.
- **Library type mismatches:** when a config string must satisfy a narrower library type, cast at the call site with that library's own type (e.g. `as JwtSignOptions['expiresIn']` in [src/auth/auth.module.ts](src/auth/auth.module.ts)) rather than `any`.
- **Async:** `async/await` everywhere; annotate service return types (`Promise<User>`).
- **Config:** read config via `ConfigService`, never `process.env` outside the non-Nest entry points (`main.ts`, `src/database/data-source.ts`). Use `configService.getOrThrow<string>('KEY')` for required values (NestJS 12's `@nestjs/jwt` and `passport-jwt` types reject `string | undefined`), and `get<T>()` only when there's a fallback (e.g. `JWT_SALT_OR_ROUNDS`). Use `forRootAsync`/`registerAsync` + `useFactory` for config-driven modules.
- **Metadata decorators:** export a key constant plus a `SetMetadata` wrapper (see [src/decorators/](src/decorators/)).

### Testing

- Unit tests are co-located as `*.spec.ts` and run by Jest with `rootDir: src`.
- For DI providers (services, strategies, guards) and controllers, build the module with `Test.createTestingModule` and provide mocks with `{ provide: X, useValue: mockX }`; repositories use `getRepositoryToken(Entity)`.
- DTO, pipe and options specs (e.g. `*.dto.spec.ts`, `parse-id.pipe.spec.ts`, `validation-pipe.options.spec.ts`) construct their classes directly (`plainToInstance` + `validate`, `new ParseIdPipe()`, `new ValidationPipe(validationPipeOptions)`), with no testing module.
- Mocks are plain objects of `jest.fn()`. Call `jest.resetAllMocks()` at the top of `beforeEach`, then re-stub defaults, so `*Once` stubs can't leak between tests.
- Make stubs input-dependent where a constant would hide bugs, e.g. `bcrypt.hash` → `hashed(${plain},${rounds})` catches double hashing.
- To assert nothing sensitive is logged, use `spyOnAllLogging()` from `test/utils/spy-on-logging.ts`, which covers every `console` and Nest `Logger` channel.
- Group by method with `describe('<method>')`; name tests `it('should ...')`.
- Cover error paths (e.g. `rejects.toThrow(NotFoundException)`) and assert the calls passed to collaborators, not just return values.

## Git

- Conventional Commits: `<type>(<scope>): <subject>`. Types: feat, fix, chore, docs, refactor, test.
- Branch names: `feature/short-description`.
- PRs must include: Summary, Test Plan, linked issue.

## IMPORTANT

- **Sanitize External Inputs:** Always perform strict parsing, typing, and validation boundaries prior to shell execution or system calls before processing data from external web requests, third-party APIs, file uploads, and database queries.
- **Protect Confidential Credentials:** Redact and mask all environment variables, API keys, certificates, and `.env` contents from logs, git diffs, terminal outputs, and generated files at all times.
- **Obtain Explicit Authorization:** Confirm destructive operations (such as recursive deletions, force pushes, database drops, or remote script executions) with the user before executing.
