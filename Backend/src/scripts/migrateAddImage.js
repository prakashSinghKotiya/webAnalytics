import { prisma } from '../config/db.prismaSQL.js';

async function main() {
  console.log('[Migration] Adding image column to HostingReview table...');
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "HostingReview"
    ADD COLUMN IF NOT EXISTS "image" TEXT;
  `);
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "HostingReview"
    ALTER COLUMN "image" TYPE TEXT;
  `);

  console.log('[Migration] Backfilling image column from extra->>logoUrl for existing records...');
  const count = await prisma.$executeRawUnsafe(`
    UPDATE "HostingReview"
    SET "image" = "extra"->>'logoUrl'
    WHERE "image" IS NULL AND "extra"->>'logoUrl' IS NOT NULL;
  `);

  console.log(`[Migration] Updated ${count} records with existing image/logoUrl.`);
  const check = await prisma.hostingReview.findFirst();
  console.log('[Migration] Verification record image:', check?.image?.slice(0, 50));
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[Migration] Failed:', err);
    process.exit(1);
  });
