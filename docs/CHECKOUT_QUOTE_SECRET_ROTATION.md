# Checkout Quote Signing Key Rotation

`CHECKOUT_QUOTE_SECRET` is a dedicated HMAC key used to sign and verify checkout quotes. It must not be reused for `JWT_SECRET` or any other purpose. Production startup validation rejects a missing, placeholder, or JWT-reused checkout quote key.

## Rotation procedure

1. Generate a new cryptographically random secret with at least 32 bytes of entropy and store it in the production secret manager. Do not put it in source control, logs, or chat.
2. Coordinate the deployment so every application instance uses the same new `CHECKOUT_QUOTE_SECRET`. The application has no old-key verification window, so a rolling deployment with different keys can cause quote verification failures.
3. Restart or deploy the application with the new value. The new key signs and verifies all quotes after deployment.
4. Existing unconsumed quotes signed with the old key will no longer verify. Have affected clients request a fresh checkout quote; the quote TTL does not preserve old-key validity.
5. Confirm checkout quote creation and enrollment verification work, then remove the old value from the secret manager and any deployment configuration.

If retaining old quotes during rotation is required, add an explicit key-ring/overlap design before rotating; the current single-key implementation does not support one.
