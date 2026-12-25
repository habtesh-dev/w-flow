import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { normalizeIpAddress } from '../../control-plane/src/config.js';
import {
  type DemoSandboxConfig,
  redactSecretsFromString,
} from './config.js';
import { SandboxGuardError } from './guard.js';
import { HISTORICAL_TESTNET_EVIDENCE } from './historical-evidence.js';
import { SandboxIntentError } from './intent-store.js';
import type { DemoJobManager } from './job-manager.js';
import { SandboxPreDepositStateError } from './runtime.js';
import {
  SandboxSignerError,
  parseClientScenarioTrigger,
} from './signer.js';
import {
  DEMO_CSS,
  DEMO_JS,
  renderLiveDemoHtml,
  renderProofHtml,
} from './ui.js';

const MAX_JSON_BODY_BYTES = 4_096;
const JOB_ID_RE = /^job_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DemoWebServerOptions {
  readonly config: DemoSandboxConfig;
  readonly jobManager: DemoJobManager;
  readonly allowedOrigins?: readonly string[];
  readonly trustProxy?: boolean;
  readonly trustedProxyHops?: number;
  readonly trustedProxyIps?: readonly string[];
  readonly knownSecrets?: readonly string[];
}

function formatXlm(stroops: bigint): string {
  const whole = stroops / 10_000_000n;
  const frac = stroops % 10_000_000n;
  if (frac === 0n) return whole.toString(10);
  return `${whole.toString(10)}.${frac.toString(10).padStart(7, '0').replace(/0+$/, '')}`;
}

function applySecurityHeaders(res: ServerResponse, isApi: boolean): void {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (isApi) {
    res.setHeader('Cache-Control', 'no-store');
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  applySecurityHeaders(res, true);
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  const payload = `${JSON.stringify(body)}\n`;
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload));
  res.end(payload);
}

function sendText(
  res: ServerResponse,
  statusCode: number,
  contentType: string,
  body: string,
): void {
  applySecurityHeaders(res, false);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

export function resolveClientIp(req: IncomingMessage, options: DemoWebServerOptions): string {
  const rawRemote = req.socket.remoteAddress ?? '127.0.0.1';
  const directIp = normalizeIpAddress(rawRemote) || '127.0.0.1';

  if (!options.trustProxy) {
    return directIp;
  }
  const allowlist = new Set(
    (options.trustedProxyIps ?? [])
      .map((ip) => normalizeIpAddress(ip))
      .filter((ip) => ip.length > 0),
  );
  if (allowlist.size === 0 || !allowlist.has(directIp)) {
    return directIp;
  }

  const rawHops = options.trustedProxyHops;
  if (typeof rawHops !== 'number' || !Number.isSafeInteger(rawHops) || rawHops < 1) {
    return directIp;
  }
  const xff = req.headers['x-forwarded-for'];
  const headerStr = Array.isArray(xff) ? xff.join(',') : xff;
  if (!headerStr || headerStr.trim().length === 0) {
    return directIp;
  }

  // Fail closed on ANY malformed/empty X-Forwarded-For entry rather than filtering & shifting indices
  const rawSegments = headerStr.split(',');
  const parsedIps: string[] = [];
  for (const segment of rawSegments) {
    const trimmed = segment.trim();
    if (trimmed.length === 0) {
      return directIp;
    }
    const normalized = normalizeIpAddress(trimmed);
    if (normalized.length === 0) {
      return directIp;
    }
    parsedIps.push(normalized);
  }
  if (parsedIps.length < rawHops) {
    return directIp;
  }
  return parsedIps[parsedIps.length - rawHops] ?? directIp;
}

function verifySameOriginAndCsrf(
  req: IncomingMessage,
  options: DemoWebServerOptions,
): { readonly ok: true } | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string } {
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.startsWith('application/json')) {
    return {
      ok: false,
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      message: 'Execution endpoints require Content-Type: application/json',
    };
  }

  if (req.headers['x-wflow-demo-action'] !== '1') {
    return {
      ok: false,
      status: 403,
      code: 'CSRF_HEADER_REQUIRED',
      message: 'Missing required anti-CSRF header X-WFlow-Demo-Action: 1',
    };
  }

  const secFetchSite = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return {
      ok: false,
      status: 403,
      code: 'CROSS_SITE_FORBIDDEN',
      message: 'Cross-site requests to sandbox execution endpoints are forbidden',
    };
  }

  const originHeader = req.headers['origin'];
  if (typeof originHeader === 'string' && originHeader.trim().length > 0) {
    const normalizedOrigin = originHeader.trim().replace(/\/+$/, '').toLowerCase();
    const explicitOrigins = (options.allowedOrigins ?? [])
      .map((o) => o.trim().replace(/\/+$/, '').toLowerCase())
      .filter((o) => o.length > 0);
    const allowedSet = new Set<string>(explicitOrigins);

    // Only fall back to Host-derived origins when no explicit allowedOrigins are configured
    // (local loopback development); never auto-add http:// when explicit origins are configured!
    if (allowedSet.size === 0) {
      const hostHeader = req.headers['host'];
      if (typeof hostHeader === 'string' && hostHeader.trim().length > 0) {
        allowedSet.add(`http://${hostHeader.trim().toLowerCase()}`);
        allowedSet.add(`https://${hostHeader.trim().toLowerCase()}`);
      }
    }
    if (!allowedSet.has(normalizedOrigin)) {
      return {
        ok: false,
        status: 403,
        code: 'ORIGIN_NOT_ALLOWED',
        message: 'Origin is not permitted for sandbox execution endpoints',
      };
    }
  }

  return { ok: true };
}

class BodyReadError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

async function readJsonBodyBounded(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    totalBytes += buf.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new BodyReadError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Request body exceeds maximum allowed size (${MAX_JSON_BODY_BYTES} bytes)`,
      );
    }
    chunks.push(buf);
  }

  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text.length === 0) {
    throw new BodyReadError(400, 'EMPTY_BODY', 'Request body must be a JSON object');
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BodyReadError(400, 'INVALID_JSON', 'Request body is not valid JSON');
  }
}

export function createDemoWebServer(options: DemoWebServerOptions): http.Server {
  const knownSecrets = options.knownSecrets ?? [];
  const fixedDepositXlm = formatXlm(options.config.fixedDepositAmountStroops);

  return http.createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? 'GET').toUpperCase();
      const rawUrl = req.url ?? '/';
      const pathname = new URL(rawUrl, 'http://localhost').pathname;

      try {
        // Static assets
        if (pathname === '/assets/demo.css') {
          if (method !== 'GET' && method !== 'HEAD') {
            sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'GET only' } }, { Allow: 'GET, HEAD' });
            return;
          }
          sendText(res, 200, 'text/css; charset=utf-8', DEMO_CSS);
          return;
        }

        if (pathname === '/assets/demo.js') {
          if (method !== 'GET' && method !== 'HEAD') {
            sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'GET only' } }, { Allow: 'GET, HEAD' });
            return;
          }
          sendText(res, 200, 'application/javascript; charset=utf-8', DEMO_JS);
          return;
        }

        // Health endpoint (read-only)
        if (pathname === '/healthz') {
          if (method !== 'GET' && method !== 'HEAD') {
            sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'GET only' } }, { Allow: 'GET, HEAD' });
            return;
          }
          sendJson(res, 200, {
            status: 'ok',
            network: 'Stellar Testnet',
            vaultContractId: options.config.vaultContractId,
            ...options.jobManager.getHealthSnapshot(),
          });
          return;
        }

        // Live Demo UI
        if (pathname === '/') {
          if (method !== 'GET' && method !== 'HEAD') {
            sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'GET only' } }, { Allow: 'GET, HEAD' });
            return;
          }
          const health = options.jobManager.getHealthSnapshot();
          sendText(
            res,
            200,
            'text/html; charset=utf-8',
            renderLiveDemoHtml({
              killSwitchEnabled: health.killSwitchEnabled,
              fixedDepositXlm,
            }),
          );
          return;
        }

        // Read-Only Proof UI
        if (pathname === '/proof') {
          if (method !== 'GET' && method !== 'HEAD') {
            sendJson(
              res,
              405,
              { error: { code: 'METHOD_NOT_ALLOWED', message: '/proof is strictly read-only' } },
              { Allow: 'GET, HEAD' },
            );
            return;
          }
          const health = options.jobManager.getHealthSnapshot();
          sendText(
            res,
            200,
            'text/html; charset=utf-8',
            renderProofHtml({ killSwitchEnabled: health.killSwitchEnabled }),
          );
          return;
        }

        // Read-Only Proof JSON API
        if (pathname === '/api/proof') {
          if (method !== 'GET' && method !== 'HEAD') {
            sendJson(
              res,
              405,
              { error: { code: 'METHOD_NOT_ALLOWED', message: '/api/proof is strictly read-only' } },
              { Allow: 'GET, HEAD' },
            );
            return;
          }
          sendJson(res, 200, {
            historicalEvidence: HISTORICAL_TESTNET_EVIDENCE,
            liveExecutions: await options.jobManager.listLiveExecutions(),
            health: options.jobManager.getHealthSnapshot(),
          });
          return;
        }

        // Create async demo execution job (strictly predefined scenarios only)
        if (pathname === '/api/jobs') {
          if (method === 'OPTIONS') {
            // Restrict CORS: do not grant cross-origin execution preflight
            sendJson(res, 403, {
              error: {
                code: 'CORS_FORBIDDEN',
                message: 'Cross-origin execution requests are not permitted',
              },
            });
            return;
          }
          if (method !== 'POST') {
            sendJson(
              res,
              405,
              { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST /api/jobs' } },
              { Allow: 'POST' },
            );
            return;
          }

          const csrf = verifySameOriginAndCsrf(req, options);
          if (!csrf.ok) {
            sendJson(res, csrf.status, { error: { code: csrf.code, message: csrf.message } });
            return;
          }

          const body = await readJsonBodyBounded(req);
          const trigger = parseClientScenarioTrigger(body);
          const clientIp = resolveClientIp(req, options);

          const created = await options.jobManager.createJob({
            scenario: trigger.scenario,
            clientIp,
            ...(trigger.requestId !== undefined ? { requestId: trigger.requestId } : {}),
          });

          sendJson(res, created.replayed ? 200 : 202, {
            replayed: created.replayed,
            job: created.job,
          });
          return;
        }

        // Poll async execution job status (read-only)
        if (pathname.startsWith('/api/jobs/')) {
          if (method !== 'GET' && method !== 'HEAD') {
            sendJson(
              res,
              405,
              { error: { code: 'METHOD_NOT_ALLOWED', message: 'Job polling is GET only' } },
              { Allow: 'GET, HEAD' },
            );
            return;
          }
          const jobId = pathname.slice('/api/jobs/'.length);
          if (!JOB_ID_RE.test(jobId)) {
            sendJson(res, 400, {
              error: { code: 'INVALID_JOB_ID', message: 'Malformed execution job ID' },
            });
            return;
          }
          const job = await options.jobManager.getJob(jobId);
          if (!job) {
            sendJson(res, 404, {
              error: { code: 'JOB_NOT_FOUND', message: 'Execution job not found' },
            });
            return;
          }
          sendJson(res, 200, { job });
          return;
        }

        sendJson(res, 404, {
          error: { code: 'NOT_FOUND', message: 'Route not found' },
        });
      } catch (err) {
        if (err instanceof BodyReadError) {
          sendJson(res, err.statusCode, { error: { code: err.code, message: err.message } });
          return;
        }
        if (err instanceof SandboxSignerError) {
          sendJson(res, 400, {
            error: {
              code: err.code,
              message: redactSecretsFromString(err.message, knownSecrets),
            },
          });
          return;
        }
        if (err instanceof SandboxPreDepositStateError) {
          const status = err.code === 'PRE_DEPOSIT_DB_CHECK_FAILED' ? 503 : 409;
          sendJson(res, status, {
            error: {
              code: err.code,
              message:
                err.code === 'PRE_DEPOSIT_DB_CHECK_FAILED'
                  ? 'Could not verify sandbox vault PostgreSQL state; failing closed'
                  : 'An earlier sandbox deposit or settlement is unresolved; refusing new deposit until reconciled',
            },
          });
          return;
        }
        if (err instanceof SandboxIntentError) {
          if (err.code === 'VAULT_LOCK_CONTENDED') {
            sendJson(
              res,
              429,
              {
                error: {
                  code: 'CONCURRENCY_LIMIT_EXCEEDED',
                  message: 'Another sandbox execution or recovery is in progress; try again shortly',
                  retryAfterSeconds: 5,
                },
              },
              { 'Retry-After': '5' },
            );
            return;
          }
          sendJson(res, 409, {
            error: {
              code: err.code,
              message: 'Sandbox execution intent conflict; refusing duplicate or overlapping deposit',
            },
          });
          return;
        }
        if (err instanceof SandboxGuardError) {
          const extra =
            err.retryAfterSeconds > 0
              ? { 'Retry-After': String(err.retryAfterSeconds) }
              : undefined;
          sendJson(
            res,
            err.httpStatus,
            {
              error: {
                code: err.code,
                message: redactSecretsFromString(err.message, knownSecrets),
                ...(err.retryAfterSeconds > 0 ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
              },
            },
            extra,
          );
          return;
        }

        // Never expose raw error stacks or secrets
        sendJson(res, 500, {
          error: {
            code: 'INTERNAL_ERROR',
            message: 'An internal server error occurred while processing the request',
          },
        });
      }
    })();
  });
}
