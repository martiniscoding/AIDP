-- AlterTable
ALTER TABLE "organisation" ADD COLUMN     "brandLogo" BYTEA,
ADD COLUMN     "brandLogoMime" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "brandLogoUpdatedAt" TIMESTAMP(3),
ADD COLUMN     "brandName" TEXT NOT NULL DEFAULT '';
