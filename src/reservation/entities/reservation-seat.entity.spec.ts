import { DefaultNamingStrategy, getMetadataArgsStorage } from 'typeorm';
import { Showtime } from 'src/showtime/entities/showtime.entity';
import { Seat } from 'src/auditorium/entities/seat.entity';
import { Reservation } from './reservation.entity';
import { ReservationSeat } from './reservation-seat.entity';

// Schema guarantees live in the entity and the migration, and CI runs no
// e2e; these pin the entity side (the migration spec pins the SQL).
describe('ReservationSeat schema metadata', () => {
  const storage = getMetadataArgsStorage();
  const naming = new DefaultNamingStrategy();

  // The name the Reservation migration gives the partial unique index.
  const GUARD_INDEX = 'IDX_19fe8a9fc418478c6c7f004c70';

  const column = (propertyName: string) =>
    storage.columns.find(
      (c) => c.target === ReservationSeat && c.propertyName === propertyName,
    );
  const relation = (propertyName: string) =>
    storage.relations.find(
      (r) => r.target === ReservationSeat && r.propertyName === propertyName,
    );
  const relatedType = (propertyName: string) => {
    const type = relation(propertyName)?.type;
    return typeof type === 'function' ? (type as () => unknown)() : type;
  };
  const indices = () =>
    storage.indices.filter((i) => i.target === ReservationSeat);
  const tableName = () => {
    const table = storage.tables.find((t) => t.target === ReservationSeat);
    return naming.tableName('ReservationSeat', table?.name);
  };
  const guardIndex = () =>
    indices().find(
      (i) =>
        Array.isArray(i.columns) &&
        [...i.columns].sort().join(',') === 'seatId,showtimeId',
    );

  it("should map to the 'reservation_seat' table", () => {
    expect(tableName()).toBe('reservation_seat');
  });

  it.each(['reservationId', 'showtimeId', 'seatId'])(
    'should map %s as a NOT NULL int column',
    (name) => {
      expect(column(name)?.options.type).toMatch(/^int(eger)?$/);
      expect(column(name)?.options.nullable).not.toBe(true);
    },
  );

  it('should store price as a NOT NULL numeric(10,2)', () => {
    const options = column('price')?.options;

    expect(options).toMatchObject({
      type: 'numeric',
      precision: 10,
      scale: 2,
    });
    expect(options?.nullable).not.toBe(true);
  });

  it('should store active as a NOT NULL boolean, default true', () => {
    const options = column('active')?.options;

    expect(options).toMatchObject({ type: 'boolean', default: true });
    expect(options?.nullable).not.toBe(true);
  });

  it('should index reservationId', () => {
    expect(indices().map((i) => i.columns)).toContainEqual(['reservationId']);
  });

  it('should make (showtimeId, seatId) unique among active rows only', () => {
    const index = guardIndex();

    expect(index?.columns).toEqual(['showtimeId', 'seatId']);
    expect(index?.unique).toBe(true);
    expect(index?.where).toBe('"active"');
  });

  it(`should give the overbooking guard the name ${GUARD_INDEX}`, () => {
    const index = guardIndex();
    const name =
      index?.name ??
      naming.indexName(
        tableName(),
        (index?.columns ?? []) as string[],
        index?.where,
      );

    expect(name).toBe(GUARD_INDEX);
  });

  // Postgres doesn't index FK columns: these back the RESTRICT checks on
  // showtime and seat deletes. Names match the Reservation migration.
  it.each([
    ['showtimeId', 'IDX_a7aa409a6bcf241c54b597d621'],
    ['seatId', 'IDX_0a95f4e41c4d1935b20d2cb8d4'],
  ])('should index %s alone as %s', (columnName, expected) => {
    const index = indices().find(
      (i) =>
        Array.isArray(i.columns) &&
        i.columns.length === 1 &&
        i.columns[0] === columnName,
    );
    const name =
      index?.name ?? naming.indexName(tableName(), [columnName], index?.where);

    expect(index).toBeDefined();
    expect(index?.unique).not.toBe(true);
    expect(index?.where).toBeUndefined();
    expect(name).toBe(expected);
  });

  it('should cascade deletes from its reservation', () => {
    const reservation = relation('reservation');

    expect(reservation?.relationType).toBe('many-to-one');
    expect(relatedType('reservation')).toBe(Reservation);
    expect(reservation?.options).toMatchObject({ onDelete: 'CASCADE' });
  });

  it('should restrict deleting a showtime that has reserved seats', () => {
    const showtime = relation('showtime');

    expect(showtime?.relationType).toBe('many-to-one');
    expect(relatedType('showtime')).toBe(Showtime);
    expect(showtime?.options).toMatchObject({ onDelete: 'RESTRICT' });
  });

  it('should restrict deleting a seat that has been reserved', () => {
    const seat = relation('seat');

    expect(seat?.relationType).toBe('many-to-one');
    expect(relatedType('seat')).toBe(Seat);
    expect(seat?.options).toMatchObject({ onDelete: 'RESTRICT' });
  });
});
