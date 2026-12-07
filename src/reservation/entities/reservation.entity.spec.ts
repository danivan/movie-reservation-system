import { instanceToPlain } from 'class-transformer';
import { DefaultNamingStrategy, getMetadataArgsStorage } from 'typeorm';
import { ReservationStatus } from 'src/types';
import { User } from 'src/user/entities/user.entity';
import { Showtime } from 'src/showtime/entities/showtime.entity';
import { Reservation } from './reservation.entity';
import { ReservationSeat } from './reservation-seat.entity';

// Schema guarantees live in the entity and the migration, and CI runs no
// e2e; these pin the entity side (the migration spec pins the SQL).
describe('Reservation schema metadata', () => {
  const storage = getMetadataArgsStorage();
  const naming = new DefaultNamingStrategy();

  const column = (propertyName: string) =>
    storage.columns.find(
      (c) => c.target === Reservation && c.propertyName === propertyName,
    );
  const relation = (propertyName: string) =>
    storage.relations.find(
      (r) => r.target === Reservation && r.propertyName === propertyName,
    );
  const indexColumns = () =>
    storage.indices
      .filter((i) => i.target === Reservation)
      .map((i) => i.columns);
  const tableName = () => {
    const table = storage.tables.find((t) => t.target === Reservation);
    return naming.tableName('Reservation', table?.name);
  };
  const relatedType = (propertyName: string) => {
    const type = relation(propertyName)?.type;
    return typeof type === 'function' ? (type as () => unknown)() : type;
  };

  it("should map to the 'reservation' table", () => {
    expect(tableName()).toBe('reservation');
  });

  it('should have the ReservationStatus values confirmed and cancelled', () => {
    expect(Object.values(ReservationStatus).sort()).toEqual([
      'cancelled',
      'confirmed',
    ]);
  });

  it.each(['userId', 'showtimeId'])(
    'should map %s as a NOT NULL int column',
    (name) => {
      expect(column(name)?.options.type).toMatch(/^int(eger)?$/);
      expect(column(name)?.options.nullable).not.toBe(true);
    },
  );

  it.each(['userId', 'showtimeId'])('should index %s', (name) => {
    expect(indexColumns()).toContainEqual([name]);
  });

  it('should store status as the ReservationStatus enum, default confirmed', () => {
    const options = column('status')?.options;

    expect(options?.type).toBe('enum');
    expect(Object.values(options?.enum ?? {}).sort()).toEqual([
      'cancelled',
      'confirmed',
    ]);
    expect(options?.default).toBe(ReservationStatus.CONFIRMED);
    expect(options?.nullable).not.toBe(true);
  });

  it("should name the Postgres enum type 'reservation_status_enum'", () => {
    const options = column('status')?.options;

    expect(options?.enumName ?? `${tableName()}_status_enum`).toBe(
      'reservation_status_enum',
    );
  });

  it('should store totalPrice as a NOT NULL numeric(10,2)', () => {
    const options = column('totalPrice')?.options;

    expect(options).toMatchObject({
      type: 'numeric',
      precision: 10,
      scale: 2,
    });
    expect(options?.nullable).not.toBe(true);
  });

  it('should set createdAt on insert as timestamptz', () => {
    const createdAt = column('createdAt');

    expect(createdAt?.mode).toBe('createDate');
    expect(createdAt?.options.type).toBe('timestamptz');
  });

  it('should store cancelledAt as a nullable timestamptz', () => {
    expect(column('cancelledAt')?.options).toMatchObject({
      type: 'timestamptz',
      nullable: true,
    });
  });

  it('should restrict deleting a user who has reservations', () => {
    const user = relation('user');

    expect(user?.relationType).toBe('many-to-one');
    expect(relatedType('user')).toBe(User);
    expect(user?.options).toMatchObject({ onDelete: 'RESTRICT' });
  });

  it('should restrict deleting a showtime that has reservations', () => {
    const showtime = relation('showtime');

    expect(showtime?.relationType).toBe('many-to-one');
    expect(relatedType('showtime')).toBe(Showtime);
    expect(showtime?.options).toMatchObject({ onDelete: 'RESTRICT' });
  });

  it('should have many reservation seats', () => {
    expect(relation('seats')?.relationType).toBe('one-to-many');
    expect(relatedType('seats')).toBe(ReservationSeat);
  });

  it('should never serialize the user relation', () => {
    const reservation = Object.assign(new Reservation(), {
      id: 1,
      userId: 7,
      user: Object.assign(new User(), {
        id: 7,
        email: 'owner@example.com',
        password: 'stored-hash',
      }),
    });

    const plain = instanceToPlain(reservation);

    expect(plain).not.toHaveProperty('user');
    expect(JSON.stringify(plain)).not.toContain('owner@example.com');
  });
});
