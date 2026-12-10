# Movie Reservation System

A REST API for booking cinema seats, built with NestJS, TypeORM and PostgreSQL.
Users sign up, browse movies and showtimes, and reserve seats. Admins manage
movies, auditoriums, showtimes and users, and view reservation, occupancy and
revenue reports.

## Features

- **JWT authentication** with `user` and `admin` roles. Every route needs a
  token unless it is marked public, and roles are re-read from the database on
  each request.
- **Auditoriums** with a seat grid (rows × seats per row) generated on creation.
- **Showtimes** whose end time is computed from the movie's duration plus a
  cleanup buffer. The database rejects overlapping showtimes in the same
  auditorium with a `btree_gist` exclusion constraint.
- **Seat reservations** of 1–10 seats. A partial unique index prevents double
  booking, even under concurrent requests.
- **Money stays exact.** Prices are `numeric(10,2)` decimal strings, each booked
  seat stores the price at booking time, and totals are computed in integer
  cents.
- **Cancellation**, which frees the seats again.
- **Admin reports**: a filterable reservation list, per-showtime occupancy, and
  revenue by day or by movie. All aggregates are computed in SQL.
- **Per-route rate limiting** and strict request validation, which rejects
  unknown fields.

## Tech stack

Node.js 24 · NestJS 12 · TypeORM 0.3 · PostgreSQL 14 · Passport (local + JWT) ·
bcrypt · class-validator · @nestjs/throttler · Jest 30 + supertest

## Getting started

### Prerequisites

- Node.js 24 (the version in [.nvmrc](.nvmrc); use [nvm](https://github.com/nvm-sh/nvm))
- Docker, for the local PostgreSQL database

### 1. Install dependencies

```bash
nvm use
npm ci
```

### 2. Configure the environment

Create a `.env` file in the project root. It is git-ignored, so never commit
it. Replace the placeholder values in `.env.example`.


| Variable                                                      | Required  | Default | Description                                                                                                  |
| ------------------------------------------------------------- | --------- | ------- | ------------------------------------------------------------------------------------------------------------ |
| `DB_HOST`, `DB_PORT`, `DB_USERNAME`, `DB_PASSWORD`, `DB_NAME` | yes       |         | PostgreSQL connection, also used by `docker-compose.yml`                                                     |
| `JWT_SECRET`                                                  | yes       |         | Secret for signing access tokens                                                                             |
| `JWT_EXPIRATION`                                              | yes       |         | Token lifetime, e.g. `1h` or `3600`                                                                          |
| `JWT_SALT_OR_ROUNDS`                                          | no        | `10`    | bcrypt cost, an integer from 10 to 15                                                                        |
| `APP_TIMEZONE`                                                | no        | `UTC`   | Time zone for date filters and reports: `UTC` or an IANA name such as `Europe/Berlin` (no abbreviations like `CET`) |
| `CLEANUP_BUFFER_MIN`                                          | no        | `15`    | Minutes added after each movie before the auditorium is free again (0–120)                                   |
| `PORT`                                                        | no        | `3000`  | HTTP port                                                                                                    |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD`                               | seed only |         | Credentials for the first admin account                                                                      |

The app validates its configuration at startup and refuses to start if a
required value is missing or a value is invalid.

### 3. Start the database and the app

```bash
docker compose up -d     # PostgreSQL 14
npm run start:dev        # watch mode on http://localhost:3000
```

Pending database migrations run automatically when the app starts.

### 4. Create the first admin

```bash
npm run seed
```

This creates an admin from `ADMIN_EMAIL` and `ADMIN_PASSWORD`. It does nothing
if an admin already exists, and it refuses to promote an existing non-admin
account with that email. After that, admins can promote other users with
`PATCH /user/:id/role`.

## Quick start

```bash
# Register and log in
curl -X POST localhost:3000/auth/register -H 'Content-Type: application/json' \
  -d '{"firstname":"Ada","lastname":"Lovelace","email":"ada@example.com","password":"s3cret-pass"}'

curl -X POST localhost:3000/auth/login -H 'Content-Type: application/json' \
  -d '{"username":"ada@example.com","password":"s3cret-pass"}'
# → { "access_token": "<JWT>" }
```

On a fresh database there is nothing to browse or book yet, so log in as the
seeded admin and create a movie, an auditorium and a showtime first:

```bash
# Log in as the admin created by `npm run seed`
curl -X POST localhost:3000/auth/login -H 'Content-Type: application/json' \
  -d '{"username":"<ADMIN_EMAIL>","password":"<ADMIN_PASSWORD>"}'
# → { "access_token": "<ADMIN_JWT>" }

# Create a movie (genre: action, animation, comedy, documentary, drama,
# horror, romance, sci-fi or thriller)
curl -X POST localhost:3000/movie -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <ADMIN_JWT>' \
  -d '{"title":"The Analytical Engine","description":"A period drama.","durationMinutes":120,"genre":"drama","releaseDate":"2026-06-01"}'
# → { "id": 1, ... }

# Create an auditorium; its seats (10 rows x 12 seats) are created with it
curl -X POST localhost:3000/auditorium -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <ADMIN_JWT>' \
  -d '{"name":"Hall 1","rows":10,"seatsPerRow":12}'
# → { "id": 1, ... }

# Schedule a showtime. startsAt must be in the future and carry an offset;
# price is a decimal string
curl -X POST localhost:3000/showtime -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <ADMIN_JWT>' \
  -d '{"movieId":1,"auditoriumId":1,"startsAt":"2027-01-15T19:00:00Z","price":"12.50"}'
# → { "id": 1, ... }
```

Then, as Ada, browse and book:

```bash
# Browse a day's showtimes, then a showtime's seat map
curl 'localhost:3000/showtime?date=2027-01-15'
curl localhost:3000/showtime/1/seats
# → [{ "id": 54, "row": 5, "number": 6, "available": true }, ...]

# Book two seats, using seat ids from the seat map
curl -X POST localhost:3000/reservation -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <JWT>' \
  -d '{"showtimeId":1,"seatIds":[54,55]}'
```

The ids above assume a fresh database; use the ids each response returns.

## API reference

**Access:** _Public_ means no token is needed. _User_ means any valid token.
_Admin_ means an admin's token. Rate limits are per client IP.

### Auth

| Method | Path             | Access | Notes                                                       |
| ------ | ---------------- | ------ | ----------------------------------------------------------- |
| POST   | `/auth/register` | Public | `{ firstname, lastname, email, password (8–72 chars) }`     |
| POST   | `/auth/login`    | Public | `{ username, password }` → `{ access_token }`. 10 requests/min |

### Users

| Method | Path             | Access         | Notes                                                    |
| ------ | ---------------- | -------------- | -------------------------------------------------------- |
| GET    | `/user/me`       | User           | The current user                                         |
| GET    | `/user/:id`      | Admin or owner |                                                          |
| GET    | `/user`          | Admin          |                                                          |
| POST   | `/user`          | Admin          | Same fields as register, plus optional `isAdmin`         |
| PATCH  | `/user/:id`      | Admin          | Profile fields only; roles change through the route below |
| PATCH  | `/user/:id/role` | Admin          | `{ isAdmin }`. The last admin can't be demoted           |
| DELETE | `/user/:id`      | Admin          | The last admin, or a user with reservations, can't be deleted |

### Movies

| Method | Path         | Access | Notes                                                                                     |
| ------ | ------------ | ------ | ----------------------------------------------------------------------------------------- |
| GET    | `/movie`     | Public | Optional `?genre=`. 100 requests/min                                                      |
| GET    | `/movie/:id` | Public |                                                                                           |
| POST   | `/movie`     | Admin  | `{ title, description, durationMinutes (1–600), genre, releaseDate (YYYY-MM-DD), posterUrl? (https) }` |
| PATCH  | `/movie/:id` | Admin  | Any subset of the create fields                                                           |
| DELETE | `/movie/:id` | Admin  | Also deletes its future showtimes. Blocked if a showtime has started or has reservations  |

Genres: `action`, `animation`, `comedy`, `documentary`, `drama`, `horror`,
`romance`, `sci-fi`, `thriller`.

### Auditoriums

| Method | Path              | Access | Notes                                                              |
| ------ | ----------------- | ------ | ------------------------------------------------------------------ |
| GET    | `/auditorium`     | Public |                                                                    |
| GET    | `/auditorium/:id` | Public | Includes the ordered seats                                         |
| POST   | `/auditorium`     | Admin  | `{ name, rows (≤ 50), seatsPerRow (≤ 100) }` creates all the seats |
| PATCH  | `/auditorium/:id` | Admin  | `{ name }` only; the seat layout is fixed after creation           |
| DELETE | `/auditorium/:id` | Admin  | Blocked if it has any showtime                                     |

### Showtimes

| Method | Path                  | Access | Notes                                                                                     |
| ------ | --------------------- | ------ | ----------------------------------------------------------------------------------------- |
| GET    | `/showtime`           | Public | `?date=YYYY-MM-DD[&movieId=n]`, grouped by movie. 100 requests/min                        |
| GET    | `/showtime/:id`       | Public |                                                                                           |
| GET    | `/showtime/:id/seats` | Public | Every seat with an `available` flag. 100 requests/min                                     |
| POST   | `/showtime`           | Admin  | `{ movieId, auditoriumId, startsAt, price }`; see the rules below                         |
| PATCH  | `/showtime/:id`       | Admin  | Once a showtime has reservations, only `price` can change                                 |
| DELETE | `/showtime/:id`       | Admin  | Blocked once it has started or has any reservation                                        |

### Reservations

| Method | Path                      | Access | Notes                                                               |
| ------ | ------------------------- | ------ | ------------------------------------------------------------------- |
| POST   | `/reservation`            | User   | `{ showtimeId, seatIds: [1–10 unique ids] }`. 10 requests/min       |
| GET    | `/reservation/me`         | User   | `{ upcoming, past }`, cancelled reservations included               |
| GET    | `/reservation/:id`        | User   | Your own reservations; admins can view any                          |
| PATCH  | `/reservation/:id/cancel` | User   | Your own reservations; admins can cancel any. Only before the showtime starts |

### Admin reports

`from` and `to` are local dates (`YYYY-MM-DD`) of the showtime's start in
`APP_TIMEZONE`. A range may span at most 366 days. Paginated routes take
`page` (default 1) and `limit` (1–100, default 20) and return
`{ items, total, page, limit }`.

| Method | Path                       | Access | Notes                                                                                      |
| ------ | -------------------------- | ------ | ------------------------------------------------------------------------------------------ |
| GET    | `/admin/reservations`      | Admin  | Optional filters `from`, `to`, `showtimeId`, `userId`, `status` (`confirmed`/`cancelled`). Paginated, newest first |
| GET    | `/admin/reports/showtimes` | Admin  | Required `from`, `to`. Capacity, seats sold, occupancy % and revenue per showtime. Paginated |
| GET    | `/admin/reports/revenue`   | Admin  | Required `from`, `to`, `groupBy=day\|movie`. Totals plus one row per day or movie. Not paginated |

## Business rules

- **Showtimes**
  - `startsAt` must be in the future and carry an explicit UTC offset, e.g.
    `2027-01-15T19:30:00+01:00`.
  - `endsAt` is `startsAt` + the movie's duration + `CLEANUP_BUFFER_MIN`. It is
    fixed when the showtime is created or rescheduled, so a later change to
    the movie's duration doesn't move it.
  - Back-to-back showtimes in the same auditorium are allowed; overlapping
    ones are rejected with 409.
  - A showtime that has started can't be changed or deleted, because it is
    history for the reports.
- **Prices and totals** are decimal strings such as `"12.50"`, never floats.
- **Bookings** need a showtime that hasn't started, and every seat must belong
  to the showtime's auditorium. A seat that is already taken returns 409.
- **Privacy:** another user's reservation returns 404, not 403, so its id
  doesn't leak.

Error status codes:

| Status | Meaning                                                                    |
| ------ | -------------------------------------------------------------------------- |
| 400    | Validation failed, unknown field, or a booking/cancel rule was broken      |
| 401    | Missing, invalid or expired token, or wrong login credentials              |
| 403    | Authenticated, but not allowed (e.g. a non-admin on an admin route)        |
| 404    | Resource not found, or not yours                                           |
| 409    | Conflict: overlap, seat taken, started showtime, last admin, in-use record |
| 429    | Rate limit exceeded                                                        |

## Database and migrations

`synchronize` is off, so the schema is managed only through migrations in
[src/database/migrations/](src/database/migrations/).

```bash
npm run migration:generate -- src/database/migrations/<Name>  # diff entities against the DB
npm run migration:check     # fails if entities and migrations disagree
npm run migration:run       # also runs automatically at startup
npm run migration:revert
npm run migration:show
```

After generating a migration, review the SQL and add the class to `MIGRATIONS`
in [src/database/typeorm-options.ts](src/database/typeorm-options.ts).

## Testing and code quality

```bash
npm test               # unit tests (src/**/*.spec.ts)
npm test -- <pattern>  # a single test file by name
npm run test:e2e       # end-to-end tests (test/*.e2e-spec.ts); needs a running database
npm run test:cov       # coverage report
npm run lint           # ESLint with --fix
npm run format         # Prettier
```

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs on every push
and pull request to `main`: lint (without `--fix`), unit tests, then build.

## Production

```bash
npm ci
npm run build
npm run start:prod   # node dist/main; runs pending migrations at startup
npm run seed:prod    # create the first admin from the compiled seed script
```

- With more than one instance, run `npm run migration:run` as a single deploy
  step before scaling out, because startup migrations take no lock.
- Rate-limit counters are kept in memory per instance and keyed on the client
  IP. Behind a reverse proxy, configure Express `trust proxy` so the real
  client IP is used.

## Project structure

```
src/
  main.ts            bootstrap
  app.module.ts      global auth/role guards and validation pipe; TypeORM setup
  app.controller.ts  /auth/login and /auth/register
  auth/              Passport local + JWT strategies, guards
  user/              users and roles
  movie/             movie catalogue
  auditorium/        auditoriums and seats
  showtime/          showtimes, day listing, seat map
  reservation/       booking, viewing and cancelling reservations
  admin/             admin reservation list and reports
  database/          TypeORM options, CLI data source, migrations, seed
  common/            shared validation, time-zone and pagination helpers
  decorators/        @Public, @Roles, @IdParam, @CurrentUser
  pipes/             ParseIdPipe
  types/             shared enums and types
test/                end-to-end tests and test utilities
```

## Contributing

- Branch from `main` as `feature/short-description`.
- Use [Conventional Commits](https://www.conventionalcommits.org/):
  `<type>(<scope>): <subject>`, with type `feat`, `fix`, `chore`, `docs`,
  `refactor` or `test`.
- Run `npx eslint "{src,apps,libs,test}/**/*.ts"`, `npm test` and
  `npm run build` before you push.
- Pull requests include a Summary, a Test Plan and a linked issue.

See [CLAUDE.md](CLAUDE.md) for architecture details and code conventions.

## License

UNLICENSED: private project, all rights reserved.
