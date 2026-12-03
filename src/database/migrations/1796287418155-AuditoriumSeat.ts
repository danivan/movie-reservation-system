import { MigrationInterface, QueryRunner } from 'typeorm';

// Auditorium and its seats. Constraint names are TypeORM's defaults, so a
// later migration:generate sees no difference.
export class AuditoriumSeat1796287418155 implements MigrationInterface {
  name = 'AuditoriumSeat1796287418155';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "auditorium" ("id" SERIAL NOT NULL, "name" character varying(100) NOT NULL, "rows" integer NOT NULL, "seatsPerRow" integer NOT NULL, CONSTRAINT "UQ_31f795102ff83d8952e98413160" UNIQUE ("name"), CONSTRAINT "PK_4826d9c88ec3567e6d122a9fff3" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE TABLE "seat" ("id" SERIAL NOT NULL, "auditoriumId" integer NOT NULL, "row" integer NOT NULL, "number" integer NOT NULL, CONSTRAINT "UQ_a192ef565768937daa9eff39c73" UNIQUE ("auditoriumId", "row", "number"), CONSTRAINT "PK_4e72ae40c3fbd7711ccb380ac17" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `ALTER TABLE "seat" ADD CONSTRAINT "FK_04e3b0713f08d53ec93363d6ae1" FOREIGN KEY ("auditoriumId") REFERENCES "auditorium"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "seat" DROP CONSTRAINT "FK_04e3b0713f08d53ec93363d6ae1"`,
    );
    await queryRunner.query(`DROP TABLE "seat"`);
    await queryRunner.query(`DROP TABLE "auditorium"`);
  }
}
