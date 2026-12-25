-- Historical payments have no verified environment. Preserve their existing classification.
ALTER TABLE "payments" ADD COLUMN "isSandbox" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "payments_storeTransactionId_isSandbox_key" ON "payments"("storeTransactionId", "isSandbox");
DROP INDEX "payments_storeTransactionId_key";
