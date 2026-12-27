CREATE TYPE "OrderPhotoSender" AS ENUM ('CUSTOMER', 'STAFF');

ALTER TABLE "Order"
ADD COLUMN "staffResponseNote" TEXT;

ALTER TABLE "OrderPhoto"
ADD COLUMN "sender" "OrderPhotoSender" NOT NULL DEFAULT 'CUSTOMER';
