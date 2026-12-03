import { QueryRunner } from 'typeorm';
import { Showtime1796290186517 } from './1796290186517-Showtime';

// No DB in CI, so pin the guarantees the SQL must carry; the e2e suite and
// `npm run migration:check` cover the rest against a real Postgres. The
// constraint names are TypeORM's DefaultNamingStrategy names, so a later
// migration:generate sees no difference.
describe('Showtime1796290186517', () => {
  const statements = async (direction: 'up' | 'down') => {
    const query = jest.fn().mockResolvedValue(undefined);
    await new Showtime1796290186517()[direction]({
      query,
    } as unknown as QueryRunner);
    return query.mock.calls.map(([sql]) => sql as string);
  };
  const run = async (direction: 'up' | 'down') =>
    (await statements(direction)).join('\n');

  it('should carry its class name', () => {
    expect(new Showtime1796290186517().name).toBe('Showtime1796290186517');
  });

  it('should create the btree_gist extension first', async () => {
    const [first] = await statements('up');

    expect(first).toMatch(/^CREATE EXTENSION IF NOT EXISTS "?btree_gist"?/);
  });

  it('should create the showtime table with its primary key', async () => {
    expect(await run('up')).toMatch(
      /CREATE TABLE "showtime" .*CONSTRAINT "PK_46e9942cf953d98b7dc4392a3e8" PRIMARY KEY \("id"\)/,
    );
  });

  it('should make every showtime column NOT NULL with the right type', async () => {
    const sql = await run('up');

    expect(sql).toContain('"movieId" integer NOT NULL');
    expect(sql).toContain('"auditoriumId" integer NOT NULL');
    expect(sql).toMatch(
      /"startsAt" (TIMESTAMP WITH TIME ZONE|timestamptz) NOT NULL/i,
    );
    expect(sql).toMatch(
      /"endsAt" (TIMESTAMP WITH TIME ZONE|timestamptz) NOT NULL/i,
    );
    expect(sql).toContain('"price" numeric(10,2) NOT NULL');
  });

  it('should check that endsAt is after startsAt', async () => {
    expect(await run('up')).toContain(
      'CONSTRAINT "CHK_e59b08aa8b9e08840de8993be4" CHECK ("endsAt" > "startsAt")',
    );
  });

  it('should exclude overlapping showtimes in the same auditorium', async () => {
    expect(await run('up')).toContain(
      'CONSTRAINT "XCL_f542fd670e0b0d4212607c5601" EXCLUDE USING gist ("auditoriumId" WITH =, tstzrange("startsAt", "endsAt") WITH &&)',
    );
  });

  it('should index startsAt', async () => {
    expect(await run('up')).toContain(
      'CREATE INDEX "IDX_93f6219fb39b478b1161b60221" ON "showtime" ("startsAt")',
    );
  });

  it('should index movieId', async () => {
    expect(await run('up')).toContain(
      'CREATE INDEX "IDX_1af27f8171269552599f8e18ff" ON "showtime" ("movieId")',
    );
  });

  it('should drop both indexes before the table on down', async () => {
    const sql = await run('down');
    const dropTable = sql.indexOf('DROP TABLE "showtime"');

    for (const idx of [
      'IDX_1af27f8171269552599f8e18ff',
      'IDX_93f6219fb39b478b1161b60221',
    ]) {
      expect(sql).toMatch(new RegExp(`DROP INDEX ("public"\\.)?"${idx}"`));
      expect(sql.indexOf(idx)).toBeLessThan(dropTable);
    }
  });

  it('should restrict deleting a movie that has showtimes', async () => {
    expect(await run('up')).toContain(
      'CONSTRAINT "FK_1af27f8171269552599f8e18ff1" FOREIGN KEY ("movieId") REFERENCES "movie"("id") ON DELETE RESTRICT',
    );
  });

  it('should restrict deleting an auditorium that has showtimes', async () => {
    expect(await run('up')).toContain(
      'CONSTRAINT "FK_fc3a4f165818327d11f12f9573d" FOREIGN KEY ("auditoriumId") REFERENCES "auditorium"("id") ON DELETE RESTRICT',
    );
  });

  it('should create the extension before the table that needs it', async () => {
    const sql = await run('up');

    expect(sql.search(/CREATE EXTENSION/)).toBeLessThan(
      sql.indexOf('CREATE TABLE "showtime"'),
    );
  });

  it('should drop the showtime table on down', async () => {
    expect(await run('down')).toContain('DROP TABLE "showtime"');
  });

  it('should drop the foreign keys before the table on down', async () => {
    const sql = await run('down');
    const dropTable = sql.indexOf('DROP TABLE "showtime"');

    for (const fk of [
      'FK_1af27f8171269552599f8e18ff1',
      'FK_fc3a4f165818327d11f12f9573d',
    ]) {
      expect(sql.indexOf(`DROP CONSTRAINT "${fk}"`)).toBeGreaterThan(-1);
      expect(sql.indexOf(`DROP CONSTRAINT "${fk}"`)).toBeLessThan(dropTable);
    }
  });

  it('should keep the btree_gist extension on down', async () => {
    expect(await run('down')).not.toMatch(/DROP EXTENSION/i);
  });
});
