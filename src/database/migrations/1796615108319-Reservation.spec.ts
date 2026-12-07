import { QueryRunner } from 'typeorm';
import { Reservation1796615108319 } from './1796615108319-Reservation';

// No DB in CI, so pin the guarantees the SQL must carry; the e2e suite and
// `npm run migration:check` cover the rest against a real Postgres. The
// constraint names are TypeORM's DefaultNamingStrategy names, so a later
// migration:generate sees no difference.
describe('Reservation1796615108319', () => {
  // Each statement, whitespace-normalised so the hand-written SQL's line
  // breaks can't matter.
  const statements = async (direction: 'up' | 'down') => {
    const query = jest.fn().mockResolvedValue(undefined);
    await new Reservation1796615108319()[direction]({
      query,
    } as unknown as QueryRunner);
    return query.mock.calls.map(([sql]) => String(sql).replace(/\s+/g, ' '));
  };
  const run = async (direction: 'up' | 'down') =>
    (await statements(direction)).join('\n');

  // The CREATE TABLE statement for one table.
  const createTable = async (table: string) => {
    const prefix = `CREATE TABLE "${table}" `;
    const sqls = await statements('up');
    return sqls.find((sql) => sql.startsWith(prefix)) ?? '';
  };

  // Index of the first statement that matches `needle`.
  const positionOf = (sqls: string[], needle: string | RegExp) =>
    sqls.findIndex((sql) =>
      typeof needle === 'string' ? sql.includes(needle) : needle.test(sql),
    );

  const TIMESTAMPTZ = '(TIMESTAMP WITH TIME ZONE|timestamptz)';
  const ENUM_TYPE = '("public"\\.)?"reservation_status_enum"';

  // [table, constraint, column, referenced table, ON DELETE]
  const FOREIGN_KEYS: [string, string, string, string, string][] = [
    [
      'reservation',
      'FK_529dceb01ef681127fef04d755d',
      'userId',
      'user',
      'RESTRICT',
    ],
    [
      'reservation',
      'FK_fe93285f49f8296c2e11c897d1f',
      'showtimeId',
      'showtime',
      'RESTRICT',
    ],
    [
      'reservation_seat',
      'FK_f728a3cc2a4cc47664f6fc36af6',
      'reservationId',
      'reservation',
      'CASCADE',
    ],
    [
      'reservation_seat',
      'FK_a7aa409a6bcf241c54b597d6213',
      'showtimeId',
      'showtime',
      'RESTRICT',
    ],
    [
      'reservation_seat',
      'FK_0a95f4e41c4d1935b20d2cb8d49',
      'seatId',
      'seat',
      'RESTRICT',
    ],
  ];

  // [index, table, column]
  const INDEXES: [string, string, string][] = [
    ['IDX_529dceb01ef681127fef04d755', 'reservation', 'userId'],
    ['IDX_fe93285f49f8296c2e11c897d1', 'reservation', 'showtimeId'],
    ['IDX_f728a3cc2a4cc47664f6fc36af', 'reservation_seat', 'reservationId'],
    ['IDX_a7aa409a6bcf241c54b597d621', 'reservation_seat', 'showtimeId'],
    ['IDX_0a95f4e41c4d1935b20d2cb8d4', 'reservation_seat', 'seatId'],
  ];
  const GUARD_INDEX = 'IDX_19fe8a9fc418478c6c7f004c70';
  const ALL_INDEXES = [...INDEXES.map(([name]) => name), GUARD_INDEX];

  const dropIndex = (name: string) =>
    new RegExp(`DROP INDEX ("public"\\.)?"${name}"`);
  const DROP_RESERVATION = /DROP TABLE "reservation"(?!_)/;
  const DROP_ENUM = new RegExp(`DROP TYPE ${ENUM_TYPE}`);

  it('should carry its class name', () => {
    const name = 'Reservation1796615108319';

    expect(new Reservation1796615108319().name).toBe(name);
  });

  describe('up', () => {
    it("should create the status enum with 'confirmed' and 'cancelled'", async () => {
      const pattern = new RegExp(
        `CREATE TYPE ${ENUM_TYPE} AS ENUM ?\\('confirmed', ?'cancelled'\\)`,
      );

      expect(await run('up')).toMatch(pattern);
    });

    it('should create the enum type before the reservation table', async () => {
      const sqls = await statements('up');
      const createType = positionOf(sqls, /CREATE TYPE/);
      const table = positionOf(sqls, 'CREATE TABLE "reservation" ');

      expect(createType).toBeGreaterThan(-1);
      expect(createType).toBeLessThan(table);
    });

    it('should create the reservation table with its primary key', async () => {
      expect(await createTable('reservation')).toContain(
        'CONSTRAINT "PK_48b1f9922368359ab88e8bfa525" PRIMARY KEY ("id")',
      );
    });

    it('should create the reservation_seat table with its primary key', async () => {
      expect(await createTable('reservation_seat')).toContain(
        'CONSTRAINT "PK_3452adeda140eb195008f44d3c0" PRIMARY KEY ("id")',
      );
    });

    it('should give reservation its NOT NULL columns with the right types', async () => {
      const sql = await createTable('reservation');
      const createdAt = new RegExp(
        `"createdAt" ${TIMESTAMPTZ} NOT NULL DEFAULT now\\(\\)`,
        'i',
      );

      expect(sql).toContain('"userId" integer NOT NULL');
      expect(sql).toContain('"showtimeId" integer NOT NULL');
      expect(sql).toContain('"totalPrice" numeric(10,2) NOT NULL');
      expect(sql).toMatch(createdAt);
    });

    it("should make status the enum type, NOT NULL, default 'confirmed'", async () => {
      const status = new RegExp(
        `"status" ${ENUM_TYPE} NOT NULL DEFAULT 'confirmed'`,
      );

      expect(await createTable('reservation')).toMatch(status);
    });

    it('should make cancelledAt a nullable timestamptz', async () => {
      const sql = await createTable('reservation');
      const cancelledAt = new RegExp(`"cancelledAt" ${TIMESTAMPTZ}`, 'i');

      expect(sql).toMatch(cancelledAt);
      expect(sql).not.toMatch(/"cancelledAt" [^,]*NOT NULL/);
    });

    it('should give reservation_seat its NOT NULL columns with the right types', async () => {
      const sql = await createTable('reservation_seat');

      expect(sql).toContain('"reservationId" integer NOT NULL');
      expect(sql).toContain('"showtimeId" integer NOT NULL');
      expect(sql).toContain('"seatId" integer NOT NULL');
      expect(sql).toContain('"price" numeric(10,2) NOT NULL');
      expect(sql).toContain('"active" boolean NOT NULL DEFAULT true');
    });

    it.each(INDEXES)(
      'should create the index %s on %s (%s)',
      async (name, table, column) => {
        const sql = `CREATE INDEX "${name}" ON "${table}" ("${column}")`;

        expect(await run('up')).toContain(sql);
      },
    );

    it('should guard against double booking with a unique index on active rows only', async () => {
      expect(await run('up')).toContain(
        `CREATE UNIQUE INDEX "${GUARD_INDEX}" ON "reservation_seat" ("showtimeId", "seatId") WHERE "active"`,
      );
    });

    it.each(FOREIGN_KEYS)(
      'should add the %s foreign key %s on %s to %s ON DELETE %s',
      async (table, name, column, ref, onDelete) => {
        expect(await run('up')).toContain(
          `ALTER TABLE "${table}" ADD CONSTRAINT "${name}" FOREIGN KEY ("${column}") REFERENCES "${ref}"("id") ON DELETE ${onDelete}`,
        );
      },
    );

    it('should add the foreign keys after both tables exist', async () => {
      const sqls = await statements('up');
      const lastTable = Math.max(
        positionOf(sqls, 'CREATE TABLE "reservation" '),
        positionOf(sqls, 'CREATE TABLE "reservation_seat" '),
      );

      for (const [, name] of FOREIGN_KEYS) {
        const fk = positionOf(sqls, `ADD CONSTRAINT "${name}"`);

        expect(fk).toBeGreaterThan(lastTable);
      }
    });
  });

  describe('down', () => {
    it.each(FOREIGN_KEYS)(
      'should drop the %s foreign key %s',
      async (table, name) => {
        expect(await run('down')).toContain(
          `ALTER TABLE "${table}" DROP CONSTRAINT "${name}"`,
        );
      },
    );

    it.each(ALL_INDEXES)('should drop the index %s', async (name) => {
      expect(await run('down')).toMatch(dropIndex(name));
    });

    it('should drop both tables and the enum type', async () => {
      const sql = await run('down');

      expect(sql).toContain('DROP TABLE "reservation_seat"');
      expect(sql).toMatch(DROP_RESERVATION);
      expect(sql).toMatch(DROP_ENUM);
    });

    it('should drop the foreign keys, then the indexes, then the tables, then the enum type', async () => {
      const sqls = await statements('down');
      const fks = FOREIGN_KEYS.map(([, name]) =>
        positionOf(sqls, `DROP CONSTRAINT "${name}"`),
      );
      const indexes = ALL_INDEXES.map((name) =>
        positionOf(sqls, dropIndex(name)),
      );
      const tables = [
        positionOf(sqls, 'DROP TABLE "reservation_seat"'),
        positionOf(sqls, DROP_RESERVATION),
      ];
      const enumType = positionOf(sqls, DROP_ENUM);

      for (const position of [...fks, ...indexes, ...tables, enumType]) {
        expect(position).toBeGreaterThan(-1);
      }
      expect(Math.max(...fks)).toBeLessThan(Math.min(...indexes));
      expect(Math.max(...indexes)).toBeLessThan(Math.min(...tables));
      expect(Math.max(...tables)).toBeLessThan(enumType);
    });

    it('should not drop the tables of earlier migrations', async () => {
      expect(await run('down')).not.toMatch(
        /DROP TABLE "(showtime|seat|user|movie|auditorium)"/,
      );
    });
  });
});
