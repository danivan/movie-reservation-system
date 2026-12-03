import { getMetadataArgsStorage } from 'typeorm';
import { Auditorium } from './auditorium.entity';
import { Seat } from './seat.entity';

// Schema guarantees live in the entities and the migration, and CI runs no
// e2e; these pin the entity side (the migration spec pins the SQL).
describe('Auditorium and Seat schema metadata', () => {
  const storage = getMetadataArgsStorage();

  it('should make auditorium.name unique', () => {
    const name = storage.columns.find(
      (c) => c.target === Auditorium && c.propertyName === 'name',
    );

    expect(name?.options).toMatchObject({ unique: true, length: 100 });
  });

  it('should make (auditoriumId, row, number) unique on seat', () => {
    const uniques = storage.uniques.filter((u) => u.target === Seat);

    expect(uniques.map((u) => u.columns)).toEqual([
      ['auditoriumId', 'row', 'number'],
    ]);
  });

  it('should require an auditorium and cascade deletes from it', () => {
    const relation = storage.relations.find(
      (r) => r.target === Seat && r.propertyName === 'auditorium',
    );

    expect(relation?.relationType).toBe('many-to-one');
    expect(relation?.options).toMatchObject({
      onDelete: 'CASCADE',
      nullable: false,
    });
  });
});
