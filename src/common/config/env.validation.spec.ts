import { validate, Environment, DEV_CDN_SIGNING_SECRET } from './env.validation';

describe('Environment Validation', () => {
  it('parses a valid default development configuration', () => {
    const raw = {
      NODE_ENV: 'development',
      PORT: '3000',
      DATABASE_URL: 'postgresql://localhost:5432/hamplard_db',
    };

    const validated = validate(raw);
    expect(validated.NODE_ENV).toBe(Environment.Development);
    expect(validated.PORT).toBe(3000);
    expect(typeof validated.PORT).toBe('number');
    expect(validated.DATABASE_URL).toBe('postgresql://localhost:5432/hamplard_db');
  });

  it('correctly converts boolean and numeric env strings', () => {
    const raw = {
      PORT: '8080',
      VIRUS_SCAN_ENABLED: 'true',
      BACKUP_ENABLED: '1',
      SWAGGER_ENABLED: 'yes',
      CACHE_TTL_SECONDS: '120',
    };

    const validated = validate(raw);
    expect(validated.PORT).toBe(8080);
    expect(validated.VIRUS_SCAN_ENABLED).toBe(true);
    expect(validated.BACKUP_ENABLED).toBe(true);
    expect(validated.SWAGGER_ENABLED).toBe(true);
    expect(validated.CACHE_TTL_SECONDS).toBe(120);
  });

  it('fails fast when numeric fields contain invalid non-numeric strings', () => {
    const raw = {
      PORT: 'not-a-number',
    };

    expect(() => validate(raw)).toThrow(/PORT/);
  });

  it('fails fast when enum values are invalid', () => {
    const raw = {
      LOG_LEVEL: 'super-verbose',
    };

    expect(() => validate(raw)).toThrow(/LOG_LEVEL/);
  });

  it('validates Stellar network names', () => {
    expect(() => validate({ STELLAR_NETWORK: 'typo' })).toThrow(/STELLAR_NETWORK/);
    expect(validate({ STELLAR_NETWORK: 'standalone' }).STELLAR_NETWORK).toBe('standalone');
  });

  it('fails fast in production if required variables are missing or use default secrets', () => {
    const raw = {
      NODE_ENV: 'production',
      JWT_SECRET: 'dev-super-secret-jwt-key-change-in-production',
    };

    expect(() => validate(raw)).toThrow(/JWT_SECRET: must be set to a secure, non-default value in production/);
  });

  it('fails fast in production when CDN_SIGNING_SECRET is missing, blank, or a placeholder', () => {
    const baseProd = {
      NODE_ENV: 'production',
      JWT_SECRET: 'super-secure-production-secret-1234567890',
      JWT_REFRESH_SECRET: 'super-secure-production-refresh-secret-1234567890',
      CHECKOUT_QUOTE_SECRET: 'dedicated-checkout-quote-secret-1234567890',
      DATABASE_URL: 'postgresql://prod_user:prod_pass@db.hamplard.com:5432/hamplard_prod',
      STELLAR_RPC_URL: 'https://soroban-rpc.mainnet.stellar.org',
      HAMPLARD_CONTRACT_ID: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    };

    expect(() => validate(baseProd)).toThrow(
      /CDN_SIGNING_SECRET: must be set to a secure, non-default value in production/,
    );
    expect(() => validate({ ...baseProd, CDN_SIGNING_SECRET: '   ' })).toThrow(
      /CDN_SIGNING_SECRET: must be set to a secure, non-default value in production/,
    );
    expect(() => validate({ ...baseProd, CDN_SIGNING_SECRET: 'change-me-cdn-signing-secret' })).toThrow(
      /CDN_SIGNING_SECRET: must be set to a secure, non-default value in production/,
    );
    expect(() => validate({ ...baseProd, CDN_SIGNING_SECRET: DEV_CDN_SIGNING_SECRET })).toThrow(
      /CDN_SIGNING_SECRET: must be set to a secure, non-default value in production/,
    );
  });

  it('allows development boot with no CDN_SIGNING_SECRET configured', () => {
    const validated = validate({ NODE_ENV: 'development' });
    expect(validated.NODE_ENV).toBe(Environment.Development);
    expect(validated.CDN_SIGNING_SECRET).toBeUndefined();
  });

  it('requires a dedicated checkout quote secret in production', () => {
    const raw = {
      NODE_ENV: 'production',
      JWT_SECRET: 'super-secure-production-secret-1234567890',
      JWT_REFRESH_SECRET: 'super-secure-production-refresh-secret-1234567890',
      CDN_SIGNING_SECRET: 'super-secure-production-cdn-secret-1234567890',
      DATABASE_URL: 'postgresql://prod_user:prod_pass@db.hamplard.com:5432/hamplard_prod',
      STELLAR_RPC_URL: 'https://soroban-rpc.mainnet.stellar.org',
      HAMPLARD_CONTRACT_ID: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    };

    expect(() => validate(raw)).toThrow(/CHECKOUT_QUOTE_SECRET: must be set to a secure, non-default value in production/);
    expect(() => validate({
      ...raw,
      CHECKOUT_QUOTE_SECRET: raw.JWT_SECRET,
    })).toThrow(/CHECKOUT_QUOTE_SECRET: must be different from JWT_SECRET in production/);
  });

  it('passes in production when all production requirements are satisfied', () => {
    const raw = {
      NODE_ENV: 'production',
      JWT_SECRET: 'super-secure-production-secret-1234567890',
      JWT_REFRESH_SECRET: 'super-secure-production-refresh-secret-1234567890',
      CDN_SIGNING_SECRET: 'super-secure-production-cdn-secret-1234567890',
      CHECKOUT_QUOTE_SECRET: 'dedicated-checkout-quote-secret-1234567890',
      DATABASE_URL: 'postgresql://prod_user:prod_pass@db.hamplard.com:5432/hamplard_prod',
      STELLAR_RPC_URL: 'https://soroban-rpc.mainnet.stellar.org',
      HAMPLARD_CONTRACT_ID: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    };

    const validated = validate(raw);
    expect(validated.NODE_ENV).toBe(Environment.Production);
    expect(validated.JWT_SECRET).toBe('super-secure-production-secret-1234567890');
    expect(validated.CDN_SIGNING_SECRET).toBe('super-secure-production-cdn-secret-1234567890');
    expect(validated.CHECKOUT_QUOTE_SECRET).toBe('dedicated-checkout-quote-secret-1234567890');
  });
});
