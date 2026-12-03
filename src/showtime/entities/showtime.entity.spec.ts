import { getMetadataArgsStorage } from 'typeorm';
import { Showtime } from './showtime.entity';

// Schema guarantees live in the entity and the migration, and CI runs no
// e2e; these pin the entity side (the migration spec pins the SQL).
describe('Showtime schema metadata', () => {
  const storage = getMetadataArgsStorage();

  const column = (propertyName: string) =>
    storage.columns.find(
      (c) => c.target === Showtime && c.propertyName === propertyName,
    );
  const relation = (propertyName: string) =>
    storage.relations.find(
      (r) => r.target === Showtime && r.propertyName === propertyName,
    );

  it('should check that endsAt is after startsAt', () => {
    const checks = storage.checks.filter((c) => c.target === Showtime);

    expect(checks.map((c) => c.expression)).toEqual(['"endsAt" > "startsAt"']);
  });

  it('should exclude overlapping showtimes in the same auditorium', () => {
    const exclusions = storage.exclusions.filter((e) => e.target === Showtime);

    expect(exclusions.map((e) => e.expression)).toEqual([
      'USING gist ("auditoriumId" WITH =, tstzrange("startsAt", "endsAt") WITH &&)',
    ]);
  });

  it('should index startsAt for the date query', () => {
    const indices = storage.indices.filter((i) => i.target === Showtime);

    expect(indices.map((i) => i.columns)).toContainEqual(['startsAt']);
  });

  it('should index movieId for the movie filter and the FK check', () => {
    const indices = storage.indices.filter((i) => i.target === Showtime);

    expect(indices.map((i) => i.columns)).toContainEqual(['movieId']);
  });

  it.each(['startsAt', 'endsAt'])('should store %s as timestamptz', (name) => {
    expect(column(name)?.options.type).toBe('timestamptz');
  });

  it('should store price as numeric(10,2)', () => {
    expect(column('price')?.options).toMatchObject({
      type: 'numeric',
      precision: 10,
      scale: 2,
    });
  });

  it.each(['movieId', 'auditoriumId'])(
    'should map %s as an int column',
    (name) => {
      expect(column(name)?.options.type).toMatch(/^int(eger)?$/);
    },
  );

  it('should require a movie and restrict deleting it while showtimes exist', () => {
    const movie = relation('movie');

    expect(movie?.relationType).toBe('many-to-one');
    expect(movie?.options).toMatchObject({
      onDelete: 'RESTRICT',
      nullable: false,
    });
  });

  it('should restrict deleting an auditorium while showtimes exist', () => {
    const auditorium = relation('auditorium');

    expect(auditorium?.relationType).toBe('many-to-one');
    expect(auditorium?.options).toMatchObject({ onDelete: 'RESTRICT' });
  });
});
