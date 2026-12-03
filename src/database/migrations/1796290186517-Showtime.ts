import { MigrationInterface, QueryRunner } from 'typeorm';

// Showtimes. Hand-written because TypeORM can't create the btree_gist
// extension the EXCLUDE constraint needs. Constraint names are TypeORM's
// defaults, so a later migration:generate sees no difference.
export class Showtime1796290186517 implements MigrationInterface {
  name = 'Showtime1796290186517';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Trusted on PG13+, so the database owner can create it.
    await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS btree_gist`);
    await queryRunner.query(
      `CREATE TABLE "showtime" ("id" SERIAL NOT NULL, "movieId" integer NOT NULL, "auditoriumId" integer NOT NULL, "startsAt" TIMESTAMP WITH TIME ZONE NOT NULL, "endsAt" TIMESTAMP WITH TIME ZONE NOT NULL, "price" numeric(10,2) NOT NULL, CONSTRAINT "CHK_e59b08aa8b9e08840de8993be4" CHECK ("endsAt" > "startsAt"), CONSTRAINT "XCL_f542fd670e0b0d4212607c5601" EXCLUDE USING gist ("auditoriumId" WITH =, tstzrange("startsAt", "endsAt") WITH &&), CONSTRAINT "PK_46e9942cf953d98b7dc4392a3e8" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_93f6219fb39b478b1161b60221" ON "showtime" ("startsAt") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_1af27f8171269552599f8e18ff" ON "showtime" ("movieId") `,
    );
    await queryRunner.query(
      `ALTER TABLE "showtime" ADD CONSTRAINT "FK_1af27f8171269552599f8e18ff1" FOREIGN KEY ("movieId") REFERENCES "movie"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "showtime" ADD CONSTRAINT "FK_fc3a4f165818327d11f12f9573d" FOREIGN KEY ("auditoriumId") REFERENCES "auditorium"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
  }

  // Leaves btree_gist installed: other objects may depend on it.
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "showtime" DROP CONSTRAINT "FK_fc3a4f165818327d11f12f9573d"`,
    );
    await queryRunner.query(
      `ALTER TABLE "showtime" DROP CONSTRAINT "FK_1af27f8171269552599f8e18ff1"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_1af27f8171269552599f8e18ff"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_93f6219fb39b478b1161b60221"`,
    );
    await queryRunner.query(`DROP TABLE "showtime"`);
  }
}
