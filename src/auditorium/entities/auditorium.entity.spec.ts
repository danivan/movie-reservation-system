import { instanceToPlain } from 'class-transformer';
import { Auditorium } from './auditorium.entity';

describe('Auditorium entity', () => {
  const make = (rows: number, seatsPerRow: number) =>
    Object.assign(new Auditorium(), { id: 1, name: 'Hall', rows, seatsPerRow });

  it('should derive capacity from the layout', () => {
    expect(make(10, 12).capacity).toBe(120);
    expect(make(1, 1).capacity).toBe(1);
  });

  // What ClassSerializerInterceptor does with its default options.
  it('should include capacity when serialized', () => {
    expect(instanceToPlain(make(3, 4))).toEqual({
      id: 1,
      name: 'Hall',
      rows: 3,
      seatsPerRow: 4,
      capacity: 12,
    });
  });
});
