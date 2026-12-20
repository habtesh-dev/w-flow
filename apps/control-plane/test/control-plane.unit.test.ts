import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import { InvariantViolationError } from '../../../packages/core/src/index.js';
import {
  DEFAULT_ROLE_SCOPES,
  decodeKeysetCursor,
  resolveEffectiveScopes,
} from '../../../packages/db/src/index.js';
import {
  ApiForbiddenError,
  type AuthenticatedPrincipal,
  ControlPlaneRateLimiter,
  ForbiddenControlPlaneEnvError,
  assertNoSigningKeysInControlPlaneEnv,
  deriveApiKeyHash,
  generateApiKey,
  loadControlPlaneConfig,
  parseBearerApiKey,
  requireScope,
  verifyApiKeyHashConstantTime,
} from '../src/index.js';

const VALID_PEPPER = 'a'.repeat(32) + '9f3c2b1e';
const BASE_ENV: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgres://wflow:dev_pass@127.0.0.1:5432/wflow_dev',
  CONTROL_PLANE_API_KEY_PEPPER: VALID_PEPPER,
  CONTROL_PLANE_NETWORK_PASSPHRASE: Networks.TESTNET,
};

describe('apps/control-plane unit tests (Phase 3F)', () => {
  describe('configuration & zero-signing-key boundary', () => {
    it('loads valid self_hosted defaults without signing keys', () => {
      const cfg = loadControlPlaneConfig(BASE_ENV, { loadDotEnv: false });
      assert.equal(cfg.deploymentMode, 'self_hosted');
      assert.equal(cfg.host, '127.0.0.1');
      assert.equal(cfg.port, 3000);
      assert.equal(cfg.networkPassphrase, Networks.TESTNET);
      assert.equal(cfg.maxBodyBytes, 65_536);
      assert.equal(cfg.rateLimitMax, 120);
      assert.equal(cfg.maxIndexerLagLedgers, 10n);
    });

    it('refuses Mainnet (Networks.PUBLIC) passphrase fail-closed', () => {
      assert.throws(() =>
        loadControlPlaneConfig(
          { ...BASE_ENV, CONTROL_PLANE_NETWORK_PASSPHRASE: Networks.PUBLIC },
          { loadDotEnv: false },
        ),
      );
    });

    it('refuses missing, short, or placeholder CONTROL_PLANE_API_KEY_PEPPER', () => {
      for (const badPepper of [
        '',
        'too-short-pepper',
        'replace_with_32_plus_char_random_secret_before_starting_api',
        'changeme_'.repeat(5),
        'placeholder_'.repeat(4),
      ]) {
        assert.throws(() =>
          loadControlPlaneConfig(
            { ...BASE_ENV, CONTROL_PLANE_API_KEY_PEPPER: badPepper },
            { loadDotEnv: false },
          ),
        );
      }
    });

    it('refuses startup if any signing key env var or Stellar secret seed is present', () => {
      const disposableSecret = Keypair.random().secret();
      assert.throws(
        () => assertNoSigningKeysInControlPlaneEnv({ SWEEPER_SECRET_KEY: disposableSecret }),
        ForbiddenControlPlaneEnvError,
      );
      assert.throws(
        () => assertNoSigningKeysInControlPlaneEnv({ ADMIN_PRIVATE_KEY: 'anything' }),
        ForbiddenControlPlaneEnvError,
      );
      assert.throws(
        () => assertNoSigningKeysInControlPlaneEnv({ PAUSER_SEED: 'anything' }),
        ForbiddenControlPlaneEnvError,
      );
      assert.throws(
        () => assertNoSigningKeysInControlPlaneEnv({ UNRELATED_VAR: disposableSecret }),
        ForbiddenControlPlaneEnvError,
      );
    });

    it('requires CONTROL_PLANE_TRUST_TLS_PROXY=true when binding non-loopback in hosted mode', () => {
      assert.throws(() =>
        loadControlPlaneConfig(
          {
            ...BASE_ENV,
            CONTROL_PLANE_DEPLOYMENT_MODE: 'hosted',
            CONTROL_PLANE_HOST: '0.0.0.0',
            CONTROL_PLANE_TRUST_TLS_PROXY: 'false',
          },
          { loadDotEnv: false },
        ),
      );

      const hostedCfg = loadControlPlaneConfig(
        {
          ...BASE_ENV,
          CONTROL_PLANE_DEPLOYMENT_MODE: 'hosted',
          CONTROL_PLANE_HOST: '0.0.0.0',
          CONTROL_PLANE_TRUST_TLS_PROXY: 'true',
        },
        { loadDotEnv: false },
      );
      assert.equal(hostedCfg.deploymentMode, 'hosted');
      assert.equal(hostedCfg.trustTlsProxy, true);
    });
  });

  describe('API key generation, HMAC hashing, constant-time verification & scopes', () => {
    it('generates prefixed keys with peppered HMAC-SHA256 hashes and parses Bearer headers', () => {
      const k1 = generateApiKey(VALID_PEPPER);
      const k2 = generateApiKey(VALID_PEPPER);

      assert.notEqual(k1.plaintextKey, k2.plaintextKey);
      assert.notEqual(k1.keyPrefix, k2.keyPrefix);
      assert.equal(k1.keyPrefix.length, 12);
      assert.ok(k1.plaintextKey.startsWith(`wflow_k_${k1.keyPrefix}_`));

      const parsed = parseBearerApiKey(`Bearer ${k1.plaintextKey}`);
      assert.deepEqual(parsed, {
        plaintextKey: k1.plaintextKey,
        keyPrefix: k1.keyPrefix,
      });

      const parsedLower = parseBearerApiKey(`bearer ${k1.plaintextKey}`);
      assert.equal(parsedLower?.keyPrefix, k1.keyPrefix);

      assert.equal(
        verifyApiKeyHashConstantTime(k1.keyHash, deriveApiKeyHash(k1.plaintextKey, VALID_PEPPER)),
        true,
      );
      // Different pepper must not match
      const otherPepper = 'b'.repeat(40);
      assert.equal(
        verifyApiKeyHashConstantTime(k1.keyHash, deriveApiKeyHash(k1.plaintextKey, otherPepper)),
        false,
      );
      // Single-character flip must not match
      const flipped =
        (k1.keyHash[0] === '0' ? '1' : '0') + k1.keyHash.slice(1);
      assert.equal(verifyApiKeyHashConstantTime(k1.keyHash, flipped), false);
    });

    it('rejects malformed Authorization headers and bad token formats', () => {
      for (const bad of [
        undefined,
        '',
        'Basic dXNlcjpwYXNz',
        'Bearer',
        'Bearer ',
        'Bearer not_a_valid_key',
        'Bearer wflow_k_short_secret',
        'Bearer wflow_k_0123456789ab_secret extra_token',
      ]) {
        assert.equal(parseBearerApiKey(bad), null);
      }
      assert.equal(verifyApiKeyHashConstantTime('abcd', 'abcd'), false);
    });

    it('enforces role default scopes and least-privilege requireScope checks', () => {
      assert.deepEqual(resolveEffectiveScopes('reader', []), DEFAULT_ROLE_SCOPES.reader);
      assert.equal(resolveEffectiveScopes('reader', []).includes('customers:write'), false);
      assert.equal(resolveEffectiveScopes('provisioner', []).includes('api_keys:manage'), false);
      assert.equal(resolveEffectiveScopes('operator', []).includes('api_keys:manage'), true);

      const readerPrincipal: AuthenticatedPrincipal = {
        keyId: '00000000-0000-4000-8000-000000000010',
        tenantId: '00000000-0000-4000-8000-000000000001',
        keyPrefix: '0123456789ab',
        role: 'reader',
        scopes: DEFAULT_ROLE_SCOPES.reader,
      };
      assert.doesNotThrow(() => requireScope(readerPrincipal, 'deposits:read'));
      assert.throws(() => requireScope(readerPrincipal, 'customers:write'), ApiForbiddenError);
      assert.throws(() => requireScope(readerPrincipal, 'api_keys:manage'), ApiForbiddenError);
    });
  });

  describe('rate limiter & pagination cursor validation', () => {
    it('enforces bounded window limits, resets after window, and bounds bucket memory', () => {
      const limiter = new ControlPlaneRateLimiter({
        maxRequests: 2,
        windowMs: 10_000,
        maxBuckets: 3,
      });

      const r1 = limiter.check('k1', 1_000);
      assert.equal(r1.allowed, true);
      assert.equal(r1.remaining, 1);

      const r2 = limiter.check('k1', 2_000);
      assert.equal(r2.allowed, true);
      assert.equal(r2.remaining, 0);

      const r3 = limiter.check('k1', 3_000);
      assert.equal(r3.allowed, false);
      assert.ok(r3.retryAfterSeconds >= 1);

      // After window elapses, requests resume cleanly
      const r4 = limiter.check('k1', 11_001);
      assert.equal(r4.allowed, true);
      assert.equal(r4.remaining, 1);

      // Spraying more distinct buckets than maxBuckets never throws or leaks
      for (let i = 0; i < 20; i += 1) {
        assert.equal(limiter.check(`spray-${i}`, 20_000).allowed, true);
      }
    });

    it('rejects malformed keyset pagination cursors', () => {
      assert.throws(() => decodeKeysetCursor('not-valid-json'), InvariantViolationError);
      const arrCursor = Buffer.from('[]', 'utf8').toString('base64url');
      assert.throws(() => decodeKeysetCursor(arrCursor), InvariantViolationError);
      const numCursor = Buffer.from('{"ledger":123}', 'utf8').toString('base64url');
      assert.throws(() => decodeKeysetCursor(numCursor), InvariantViolationError);
    });
  });
});
