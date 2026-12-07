import { MigrationInterface, QueryRunner } from 'typeorm';

// Reservations and their seats. Hand-written in the style of the Showtime
// migration. Constraint and index names are TypeORM's defaults, so a later
// migration:generate sees no difference. The partial unique index on
// reservation_seat is the overbooking guard: one active booking per seat
// and showtime.
export class Reservation1796615108319 implements MigrationInterface {
  name = 'Reservation1796615108319';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."reservation_status_enum" AS ENUM('confirmed', 'cancelled')`,
    );
    await queryRunner.query(
      `CREATE TABLE "reservation" ("id" SERIAL NOT NULL, "userId" integer NOT NULL, "showtimeId" integer NOT NULL, "status" "public"."reservation_status_enum" NOT NULL DEFAULT 'confirmed', "totalPrice" numeric(10,2) NOT NULL, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "cancelledAt" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_48b1f9922368359ab88e8bfa525" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_529dceb01ef681127fef04d755" ON "reservation" ("userId") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_fe93285f49f8296c2e11c897d1" ON "reservation" ("showtimeId") `,
    );
    await queryRunner.query(
      `CREATE TABLE "reservation_seat" ("id" SERIAL NOT NULL, "reservationId" integer NOT NULL, "showtimeId" integer NOT NULL, "seatId" integer NOT NULL, "price" numeric(10,2) NOT NULL, "active" boolean NOT NULL DEFAULT true, CONSTRAINT "PK_3452adeda140eb195008f44d3c0" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_f728a3cc2a4cc47664f6fc36af" ON "reservation_seat" ("reservationId") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_a7aa409a6bcf241c54b597d621" ON "reservation_seat" ("showtimeId") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_0a95f4e41c4d1935b20d2cb8d4" ON "reservation_seat" ("seatId") `,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_19fe8a9fc418478c6c7f004c70" ON "reservation_seat" ("showtimeId", "seatId") WHERE "active"`,
    );
    await queryRunner.query(
      `ALTER TABLE "reservation" ADD CONSTRAINT "FK_529dceb01ef681127fef04d755d" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "reservation" ADD CONSTRAINT "FK_fe93285f49f8296c2e11c897d1f" FOREIGN KEY ("showtimeId") REFERENCES "showtime"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "reservation_seat" ADD CONSTRAINT "FK_f728a3cc2a4cc47664f6fc36af6" FOREIGN KEY ("reservationId") REFERENCES "reservation"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "reservation_seat" ADD CONSTRAINT "FK_a7aa409a6bcf241c54b597d6213" FOREIGN KEY ("showtimeId") REFERENCES "showtime"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "reservation_seat" ADD CONSTRAINT "FK_0a95f4e41c4d1935b20d2cb8d49" FOREIGN KEY ("seatId") REFERENCES "seat"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "reservation_seat" DROP CONSTRAINT "FK_0a95f4e41c4d1935b20d2cb8d49"`,
    );
    await queryRunner.query(
      `ALTER TABLE "reservation_seat" DROP CONSTRAINT "FK_a7aa409a6bcf241c54b597d6213"`,
    );
    await queryRunner.query(
      `ALTER TABLE "reservation_seat" DROP CONSTRAINT "FK_f728a3cc2a4cc47664f6fc36af6"`,
    );
    await queryRunner.query(
      `ALTER TABLE "reservation" DROP CONSTRAINT "FK_fe93285f49f8296c2e11c897d1f"`,
    );
    await queryRunner.query(
      `ALTER TABLE "reservation" DROP CONSTRAINT "FK_529dceb01ef681127fef04d755d"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_19fe8a9fc418478c6c7f004c70"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_0a95f4e41c4d1935b20d2cb8d4"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_a7aa409a6bcf241c54b597d621"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_f728a3cc2a4cc47664f6fc36af"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_fe93285f49f8296c2e11c897d1"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_529dceb01ef681127fef04d755"`,
    );
    await queryRunner.query(`DROP TABLE "reservation_seat"`);
    await queryRunner.query(`DROP TABLE "reservation"`);
    await queryRunner.query(`DROP TYPE "public"."reservation_status_enum"`);
  }
}
