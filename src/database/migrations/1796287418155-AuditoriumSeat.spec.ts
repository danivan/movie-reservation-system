import { QueryRunner } from 'typeorm';
import { AuditoriumSeat1796287418155 } from './1796287418155-AuditoriumSeat';

// No DB in CI, so pin the guarantees the SQL must carry; the e2e suite and
// `npm run migration:check` cover the rest against a real Postgres.
describe('AuditoriumSeat1796287418155', () => {
  const run = async (direction: 'up' | 'down') => {
    const query = jest.fn().mockResolvedValue(undefined);
    await new AuditoriumSeat1796287418155()[direction]({
      query,
    } as unknown as QueryRunner);
    return query.mock.calls.map(([sql]) => sql as string).join('\n');
  };

  it('should create a unique auditorium name', async () => {
    expect(await run('up')).toMatch(
      /CREATE TABLE "auditorium" .*UNIQUE \("name"\)/,
    );
  });

  it('should create the seat unique key on (auditoriumId, row, number)', async () => {
    expect(await run('up')).toContain(
      'UNIQUE ("auditoriumId", "row", "number")',
    );
  });

  it('should cascade seat deletes from auditorium', async () => {
    expect(await run('up')).toMatch(
      /FOREIGN KEY \("auditoriumId"\) REFERENCES "auditorium"\("id"\) ON DELETE CASCADE/,
    );
  });

  it('should make every seat column NOT NULL', async () => {
    const sql = await run('up');

    for (const column of ['auditoriumId', 'row', 'number']) {
      expect(sql).toContain(`"${column}" integer NOT NULL`);
    }
  });

  it('should drop the seat table before the auditorium table on down', async () => {
    const sql = await run('down');

    expect(sql.indexOf('DROP TABLE "seat"')).toBeGreaterThan(-1);
    expect(sql.indexOf('DROP TABLE "seat"')).toBeLessThan(
      sql.indexOf('DROP TABLE "auditorium"'),
    );
  });
});
