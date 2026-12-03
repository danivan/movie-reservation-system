import { MigrationInterface, QueryRunner } from 'typeorm';

// Schema as `synchronize: true` created it before migrations existed, with
// TypeORM's default constraint and index names. Every statement is
// idempotent, so a database that synchronize already built adopts this
// baseline without changes, and a fresh one gets the full schema.
export class Baseline1796283363136 implements MigrationInterface {
  name = 'Baseline1796283363136';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DO $$ BEGIN
        CREATE TYPE "public"."movie_genre_enum" AS ENUM('action', 'animation', 'comedy', 'documentary', 'drama', 'horror', 'romance', 'sci-fi', 'thriller');
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$`,
    );
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "movie" ("id" SERIAL NOT NULL, "title" character varying(200) NOT NULL, "description" text NOT NULL, "durationMinutes" integer NOT NULL, "genre" "public"."movie_genre_enum" NOT NULL, "releaseDate" date NOT NULL, "posterUrl" character varying(2048), CONSTRAINT "PK_cb3bb4d61cf764dc035cbedd422" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_87eb83d017619ce9ae5c65ac46" ON "movie" ("title", "releaseDate")`,
    );
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "user" ("id" SERIAL NOT NULL, "firstname" character varying NOT NULL, "lastname" character varying NOT NULL, "email" character varying NOT NULL, "password" character varying NOT NULL, "isAdmin" boolean NOT NULL DEFAULT false, CONSTRAINT "UQ_e12875dfb3b1d92d7d7c5377e22" UNIQUE ("email"), CONSTRAINT "PK_cace4a159ff9f2512dd42373760" PRIMARY KEY ("id"))`,
    );
  }

  // Reverting the baseline would drop every user and movie, including on a
  // database that only adopted it from synchronize. Refuse; reset a dev DB
  // by recreating it instead.
  public async down(): Promise<void> {
    throw new Error(
      'The baseline migration cannot be reverted: it would drop all data',
    );
  }
}
