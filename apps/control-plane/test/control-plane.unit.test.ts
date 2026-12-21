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
  type ClientIpTrustOptions,
  ControlPlaneRateLimiter,
  ForbiddenControlPlaneEnvError,
  InFlightAuthLimiter,
  assertNoSigningKeysInControlPlaneEnv,
  deriveApiKeyHash,
  generateApiKey,
  loadControlPlaneConfig,
  normalizeIpAddress,
  parseBearerApiKey,
  requireScope,
  resolveClientIp,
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
      assert.equal(cfg.ipRateLimitMax, 600);
      assert.equal(cfg.unauthRateLimitMax, 120);
      assert.equal(cfg.trustTlsProxy, false);
      assert.equal(cfg.trustedProxyHops, 0);
      assert.deepEqual(cfg.trustedProxyIps, []);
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

    it('requires CONTROL_PLANE_TRUST_TLS_PROXY=true and CONTROL_PLANE_TRUSTED_PROXY_IPS when binding non-loopback in hosted mode', () => {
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

      // Hosted non-loopback with trustTlsProxy=true but missing allowlist MUST fail closed
      assert.throws(() =>
        loadControlPlaneConfig(
          {
            ...BASE_ENV,
            CONTROL_PLANE_DEPLOYMENT_MODE: 'hosted',
            CONTROL_PLANE_HOST: '0.0.0.0',
            CONTROL_PLANE_TRUST_TLS_PROXY: 'true',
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
          CONTROL_PLANE_TRUSTED_PROXY_IPS: '10.0.0.5',
        },
        { loadDotEnv: false },
      );
      assert.equal(hostedCfg.deploymentMode, 'hosted');
      assert.equal(hostedCfg.trustTlsProxy, true);
      assert.equal(hostedCfg.trustedProxyHops, 1);
      assert.deepEqual(hostedCfg.trustedProxyIps, ['10.0.0.5']);
    });

    it('validates trusted proxy hops, mandatory proxy IP allowlist, and isolated rate-limit ceilings (Phase 4B.2)', () => {
      // Custom multi-hop proxy + IPv4/IPv6/IPv4-mapped allowlist
      const cfg = loadControlPlaneConfig(
        {
          ...BASE_ENV,
          CONTROL_PLANE_TRUST_TLS_PROXY: 'true',
          CONTROL_PLANE_TRUSTED_PROXY_HOPS: '2',
          CONTROL_PLANE_TRUSTED_PROXY_IPS: '::ffff:10.0.0.5, 2001:DB8::1 , 127.0.0.1',
          CONTROL_PLANE_RATE_LIMIT_MAX: '50',
          CONTROL_PLANE_IP_RATE_LIMIT_MAX: '300',
          CONTROL_PLANE_UNAUTH_RATE_LIMIT_MAX: '25',
        },
        { loadDotEnv: false },
      );
      assert.equal(cfg.trustedProxyHops, 2);
      assert.deepEqual(cfg.trustedProxyIps, ['10.0.0.5', '2001:db8::1', '127.0.0.1']);
      assert.equal(cfg.rateLimitMax, 50);
      assert.equal(cfg.ipRateLimitMax, 300);
      assert.equal(cfg.unauthRateLimitMax, 25);

      // Fail-closed when proxy trust is enabled without a non-empty allowlist
      for (const missingAllowlist of [undefined, '', '   ']) {
        assert.throws(() =>
          loadControlPlaneConfig(
            {
              ...BASE_ENV,
              CONTROL_PLANE_TRUST_TLS_PROXY: 'true',
              ...(missingAllowlist !== undefined
                ? { CONTROL_PLANE_TRUSTED_PROXY_IPS: missingAllowlist }
                : {}),
            },
            { loadDotEnv: false },
          ),
        );
      }

      // Fail-closed when proxy trust is disabled but a proxy IP allowlist is configured
      assert.throws(() =>
        loadControlPlaneConfig(
          {
            ...BASE_ENV,
            CONTROL_PLANE_TRUST_TLS_PROXY: 'false',
            CONTROL_PLANE_TRUSTED_PROXY_IPS: '127.0.0.1',
          },
          { loadDotEnv: false },
        ),
      );

      // Fail-closed on contradictory hop configurations
      assert.throws(() =>
        loadControlPlaneConfig(
          {
            ...BASE_ENV,
            CONTROL_PLANE_TRUST_TLS_PROXY: 'true',
            CONTROL_PLANE_TRUSTED_PROXY_HOPS: '0',
            CONTROL_PLANE_TRUSTED_PROXY_IPS: '10.0.0.5',
          },
          { loadDotEnv: false },
        ),
      );
      assert.throws(() =>
        loadControlPlaneConfig(
          {
            ...BASE_ENV,
            CONTROL_PLANE_TRUST_TLS_PROXY: 'false',
            CONTROL_PLANE_TRUSTED_PROXY_HOPS: '1',
          },
          { loadDotEnv: false },
        ),
      );

      // Fail-closed on invalid proxy allowlist entries (CIDR, hostname, garbage)
      for (const badList of ['not-an-ip', '10.0.0.0/24', '127.0.0.1,999.999.999.999']) {
        assert.throws(() =>
          loadControlPlaneConfig(
            {
              ...BASE_ENV,
              CONTROL_PLANE_TRUST_TLS_PROXY: 'true',
              CONTROL_PLANE_TRUSTED_PROXY_IPS: badList,
            },
            { loadDotEnv: false },
          ),
        );
      }

      // Fail-closed when shared-NAT IP ceiling is below per-key ceiling
      assert.throws(() =>
        loadControlPlaneConfig(
          {
            ...BASE_ENV,
            CONTROL_PLANE_RATE_LIMIT_MAX: '100',
            CONTROL_PLANE_IP_RATE_LIMIT_MAX: '50',
          },
          { loadDotEnv: false },
        ),
      );
    });
  });

  describe('trusted proxy client IP resolution (Phase 4B.2 B-01)', () => {
    const fakeReq = (remoteAddress: string | undefined, xff?: string | string[]) => ({
      headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
      socket: { remoteAddress } as never,
    });

    it('normalizes IPv4-mapped IPv6 and IPv6 casing and ignores X-Forwarded-For when trustTlsProxy=false', () => {
      assert.equal(normalizeIpAddress('::ffff:127.0.0.1'), '127.0.0.1');
      assert.equal(normalizeIpAddress('::FFFF:10.0.0.5'), '10.0.0.5');
      assert.equal(normalizeIpAddress('  2001:DB8::A  '), '2001:db8::a');

      const opts: ClientIpTrustOptions = {
        trustTlsProxy: false,
        trustedProxyHops: 0,
        trustedProxyIps: [],
      };
      assert.equal(
        resolveClientIp(fakeReq('::ffff:127.0.0.1', '1.2.3.4, 203.0.113.9'), opts),
        '127.0.0.1',
      );
    });

    it('fails closed to direct peer IP when trustTlsProxy=true but trustedProxyIps is empty', () => {
      const emptyAllowlist: ClientIpTrustOptions = {
        trustTlsProxy: true,
        trustedProxyHops: 1,
        trustedProxyIps: [],
      };
      assert.equal(
        resolveClientIp(fakeReq('::ffff:198.51.100.77', '203.0.113.9'), emptyAllowlist),
        '198.51.100.77',
      );
    });

    it('uses right-indexed hop math for listed proxies to defeat leftmost X-Forwarded-For spoofing', () => {
      const singleHop: ClientIpTrustOptions = {
        trustTlsProxy: true,
        trustedProxyHops: 1,
        trustedProxyIps: ['::ffff:10.0.0.2'],
      };
      // Attacker supplies "1.2.3.4", listed reverse proxy 10.0.0.2 appends real client "203.0.113.9"
      assert.equal(
        resolveClientIp(fakeReq('10.0.0.2', '1.2.3.4, 203.0.113.9'), singleHop),
        '203.0.113.9',
      );
      // Duplicate X-Forwarded-For headers joined in order before right-indexing
      assert.equal(
        resolveClientIp(fakeReq('::ffff:10.0.0.2', ['1.2.3.4', '::ffff:203.0.113.9']), singleHop),
        '203.0.113.9',
      );

      // Two trusted proxy hops (e.g., CDN -> ALB -> app) with IPv6 peer normalization
      const twoHops: ClientIpTrustOptions = {
        trustTlsProxy: true,
        trustedProxyHops: 2,
        trustedProxyIps: ['2001:DB8::3'],
      };
      assert.equal(
        resolveClientIp(fakeReq('2001:db8::3', '1.1.1.1, 2001:DB8::9, 10.0.0.2'), twoHops),
        '2001:db8::9',
      );
    });

    it('enforces trustedProxyIps direct-peer allowlist and fails closed on malformed chains', () => {
      const restricted: ClientIpTrustOptions = {
        trustTlsProxy: true,
        trustedProxyHops: 1,
        trustedProxyIps: ['10.0.0.5'],
      };
      // Direct peer is NOT in trustedProxyIps -> ignore spoofed XFF completely
      assert.equal(
        resolveClientIp(fakeReq('198.51.100.99', '203.0.113.9'), restricted),
        '198.51.100.99',
      );
      // Direct peer IS in trustedProxyIps (even in IPv4-mapped IPv6 form) -> honor right-indexed hop
      assert.equal(
        resolveClientIp(fakeReq('::ffff:10.0.0.5', '1.2.3.4, 203.0.113.9'), restricted),
        '203.0.113.9',
      );

      // Malformed / non-IP / short chains fail closed back to normalized peer IP
      for (const badXff of [
        '',
        'not-an-ip',
        '203.0.113.9:8080',
        '1.2.3.4, <script>',
      ]) {
        assert.equal(resolveClientIp(fakeReq('::ffff:10.0.0.5', badXff), restricted), '10.0.0.5');
      }
      assert.equal(
        resolveClientIp(fakeReq('10.0.0.5', '203.0.113.9'), {
          trustTlsProxy: true,
          trustedProxyHops: 2,
          trustedProxyIps: ['10.0.0.5'],
        }),
        '10.0.0.5',
      );
    });

    it('fails closed on empty trailing/intermediate X-Forwarded-For segments and short chains (Phase 4B.4 REV-05)', () => {
      const oneHop: ClientIpTrustOptions = {
        trustTlsProxy: true,
        trustedProxyHops: 1,
        trustedProxyIps: ['10.0.0.5'],
      };
      const twoHops: ClientIpTrustOptions = {
        trustTlsProxy: true,
        trustedProxyHops: 2,
        trustedProxyIps: ['10.0.0.5'],
      };

      // Trailing empty segment: must NOT shift left onto attacker-supplied 1.2.3.4
      assert.equal(resolveClientIp(fakeReq('10.0.0.5', '1.2.3.4,'), oneHop), '10.0.0.5');
      assert.equal(resolveClientIp(fakeReq('10.0.0.5', '1.2.3.4,   '), oneHop), '10.0.0.5');

      // Empty intermediate segment at the target hop (hops=2): must fail closed to peer IP
      assert.equal(resolveClientIp(fakeReq('10.0.0.5', '1.2.3.4, , 10.0.0.2'), twoHops), '10.0.0.5');
      assert.equal(resolveClientIp(fakeReq('10.0.0.5', '1.2.3.4,,10.0.0.2'), twoHops), '10.0.0.5');

      // Empty intermediate segment NOT at target hop (hops=1): valid rightmost proxy-appended IP still works
      assert.equal(
        resolveClientIp(fakeReq('10.0.0.5', '1.2.3.4, , 203.0.113.9'), oneHop),
        '203.0.113.9',
      );

      // Short forwarding chain (1 entry when 2 hops required): fails closed to peer IP
      assert.equal(resolveClientIp(fakeReq('10.0.0.5', '203.0.113.9'), twoHops), '10.0.0.5');

      // Valid multi-hop chain: extracts exact target hop
      assert.equal(
        resolveClientIp(fakeReq('10.0.0.5', '1.1.1.1, 203.0.113.9, 10.0.0.2'), twoHops),
        '203.0.113.9',
      );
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
      assert.ok(limiter.bucketCount <= 3);
    });

    it('supports read-only peek() without allocating buckets or incrementing counts (Phase 4B.2)', () => {
      const limiter = new ControlPlaneRateLimiter({
        maxRequests: 2,
        windowMs: 10_000,
        maxBuckets: 4,
      });

      const p0 = limiter.peek('ip:203.0.113.1', 1_000);
      assert.equal(p0.allowed, true);
      assert.equal(p0.remaining, 2);
      assert.equal(limiter.bucketCount, 0);
      assert.equal(limiter.hasBucket('ip:203.0.113.1'), false);

      assert.equal(limiter.check('ip:203.0.113.1', 1_000).allowed, true);
      assert.equal(limiter.peek('ip:203.0.113.1', 2_000).allowed, true);
      assert.equal(limiter.peek('ip:203.0.113.1', 2_000).remaining, 1);

      assert.equal(limiter.check('ip:203.0.113.1', 3_000).allowed, true);
      const exhaustedPeek = limiter.peek('ip:203.0.113.1', 4_000);
      assert.equal(exhaustedPeek.allowed, false);
      assert.equal(exhaustedPeek.remaining, 0);
      assert.ok(exhaustedPeek.retryAfterSeconds >= 1);

      // Once window elapses, peek reports allowed without mutating
      assert.equal(limiter.peek('ip:203.0.113.1', 11_001).allowed, true);
    });

    it('never self-evicts a saturated oldest bucket when maxBuckets capacity is reached (Phase 4B.4 REV-03)', () => {
      const limiter = new ControlPlaneRateLimiter({
        maxRequests: 2,
        windowMs: 60_000,
        maxBuckets: 3,
      });

      // Saturate oldest bucket ('k-oldest') at t=1000
      assert.equal(limiter.check('k-oldest', 1_000).allowed, true);
      assert.equal(limiter.check('k-oldest', 1_001).allowed, true);
      assert.equal(limiter.check('k-oldest', 1_002).allowed, false);

      // Fill map to exact maxBuckets=3 with two more active buckets
      assert.equal(limiter.check('k-2', 1_003).allowed, true);
      assert.equal(limiter.check('k-3', 1_004).allowed, true);
      assert.equal(limiter.bucketCount, 3);

      // Retrying saturated 'k-oldest' at full capacity MUST stay rate-limited (zero self-eviction)
      for (let i = 0; i < 5; i += 1) {
        const res = limiter.check('k-oldest', 1_010 + i);
        assert.equal(res.allowed, false);
        assert.equal(res.remaining, 0);
        assert.equal(limiter.hasBucket('k-oldest'), true);
        assert.equal(limiter.bucketCount, 3);
      }

      // Inserting a genuinely new key ('k-4') still enforces maxBuckets memory bound
      assert.equal(limiter.check('k-4', 1_020).allowed, true);
      assert.equal(limiter.bucketCount, 3);
    });

    it('bounds per-IP in-flight auth concurrency and memory cleanly in InFlightAuthLimiter (Phase 4B.4 REV-02)', () => {
      const guard = new InFlightAuthLimiter({ maxConcurrentPerIp: 2, maxTrackedIps: 2 });

      assert.equal(guard.tryAcquire('203.0.113.1'), true);
      assert.equal(guard.tryAcquire('203.0.113.1'), true);
      assert.equal(guard.tryAcquire('203.0.113.1'), false); // 3rd concurrent rejected
      assert.equal(guard.getInFlightCount('203.0.113.1'), 2);

      // Second IP allowed up to maxTrackedIps=2
      assert.equal(guard.tryAcquire('203.0.113.2'), true);
      assert.equal(guard.trackedIpCount, 2);

      // Third distinct IP fails closed at maxTrackedIps=2 (no unbounded growth, no eviction)
      assert.equal(guard.tryAcquire('203.0.113.3'), false);
      assert.equal(guard.trackedIpCount, 2);
      assert.equal(guard.getInFlightCount('203.0.113.1'), 2);

      // Releasing cleans up entries cleanly back to 0
      guard.release('203.0.113.1');
      assert.equal(guard.getInFlightCount('203.0.113.1'), 1);
      guard.release('203.0.113.1');
      assert.equal(guard.getInFlightCount('203.0.113.1'), 0);
      assert.equal(guard.trackedIpCount, 1);
      guard.release('203.0.113.2');
      assert.equal(guard.trackedIpCount, 0);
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
