-- Add revocation support to certificate_shares (issue #480)
ALTER TABLE "certificate_shares"
  ADD COLUMN "isDisabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "revokedAt"  TIMESTAMPTZ;

CREATE INDEX "certificate_shares_isDisabled_idx" ON "certificate_shares"("isDisabled");
