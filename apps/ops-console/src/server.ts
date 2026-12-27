import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import {
  WFLOW_FAVICON_SVG,
  WFLOW_HORIZONTAL_LOGO_SVG,
  WFLOW_SYMBOL_SVG,
} from './brand.js';
import { type OpsConsoleConfig } from './config.js';
import {
  OPS_CONSOLE_CSS,
  OPS_CONSOLE_JS,
  renderOpsConsoleHtml,
  type ConsoleRoute,
} from './ui.js';
import type { OpsConsoleDataProvider } from './upstream-client.js';

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ALLOWED_DEPOSIT_STATUSES = new Set([
  'CONFIRMED',
  'QUARANTINED',
  'SWEEP_QUEUED',
  'SWEPT',
  'MANUALLY_RESOLVED',
]);
const ALLOWED_DEPOSIT_CLASSIFICATIONS = new Set([
  'ATTRIBUTED',
  'DISABLED_ADDRESS_DEPOSIT',
  'UNATTRIBUTED_NO_MUXED_ID',
  'UNATTRIBUTED_UNKNOWN_ID',
  'OTHER_INCOMING_CREDIT',
]);

export interface OpsConsoleServerOptions {
  readonly config: OpsConsoleConfig;
  readonly provider: OpsConsoleDataProvider;
}

function applySecurityHeaders(res: ServerResponse, isApi: boolean): void {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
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
  headOnly = false,
): void {
  applySecurityHeaders(res, true);
  const payload = `${JSON.stringify(body)}\n`;
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload, 'utf8'));
  if (headOnly) {
    res.end();
    return;
  }
  res.end(payload);
}

function sendHtml(
  res: ServerResponse,
  statusCode: number,
  html: string,
  headOnly = false,
): void {
  applySecurityHeaders(res, false);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(html, 'utf8'));
  if (headOnly) {
    res.end();
    return;
  }
  res.end(html);
}

function sendAsset(
  res: ServerResponse,
  statusCode: number,
  contentType: string,
  body: string,
  headOnly = false,
): void {
  applySecurityHeaders(res, false);
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.statusCode = statusCode;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', Buffer.byteLength(body, 'utf8'));
  if (headOnly) {
    res.end();
    return;
  }
  res.end(body);
}

function parseOptionalLimit(raw: string | null, maxLimit: number): number {
  if (raw === null || raw.trim() === '') return Math.min(20, maxLimit);
  if (!/^[1-9][0-9]*$/.test(raw.trim())) {
    throw new RangeError('limit must be a positive integer');
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < 1 || n > maxLimit) {
    throw new RangeError(`limit must be between 1 and ${maxLimit}`);
  }
  return n;
}

export type OpsConsoleRequestHandler = (
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<void>;

export function createOpsConsoleRequestHandler(
  options: OpsConsoleServerOptions,
): OpsConsoleRequestHandler {
  const { config, provider } = options;

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        sendJson(res, 405, {
          error: {
            code: 'METHOD_NOT_ALLOWED',
            message: 'W-Flow Operations Console is strictly read-only (GET/HEAD only)',
          },
        });
        return;
      }

      const headOnly = method === 'HEAD';
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        sendJson(res, 400, { error: { code: 'INVALID_URL', message: 'Malformed request URL' } }, headOnly);
        return;
      }

      const { pathname, searchParams } = url;

      if (pathname === '/healthz') {
        sendJson(
          res,
          200,
          {
            status: 'ok',
            service: 'w-flow-ops-console',
            mode: config.mode,
            readOnly: true,
            timestamp: new Date().toISOString(),
          },
          headOnly,
        );
        return;
      }

      if (pathname === '/favicon.svg') {
        sendAsset(res, 200, 'image/svg+xml; charset=utf-8', WFLOW_FAVICON_SVG, headOnly);
        return;
      }

      if (pathname === '/assets/logo-symbol.svg') {
        sendAsset(res, 200, 'image/svg+xml; charset=utf-8', WFLOW_SYMBOL_SVG, headOnly);
        return;
      }

      if (pathname === '/assets/logo-horizontal.svg') {
        sendAsset(res, 200, 'image/svg+xml; charset=utf-8', WFLOW_HORIZONTAL_LOGO_SVG, headOnly);
        return;
      }

      if (pathname === '/assets/styles.css') {
        sendAsset(res, 200, 'text/css; charset=utf-8', OPS_CONSOLE_CSS, headOnly);
        return;
      }

      if (pathname === '/assets/app.js') {
        sendAsset(res, 200, 'application/javascript; charset=utf-8', OPS_CONSOLE_JS, headOnly);
        return;
      }

      if (pathname === '/' || pathname === '/deposits' || pathname === '/security') {
        sendHtml(res, 200, renderOpsConsoleHtml(pathname as ConsoleRoute, config.mode), headOnly);
        return;
      }

      if (pathname === '/api/overview') {
        const payload = await provider.getOverview();
        sendJson(res, 200, payload, headOnly);
        return;
      }

      if (pathname === '/api/deposits') {
        let limit: number;
        try {
          limit = parseOptionalLimit(searchParams.get('limit'), config.maxPageLimit);
        } catch (err) {
          sendJson(
            res,
            400,
            { error: { code: 'INVALID_QUERY', message: err instanceof Error ? err.message : 'Invalid limit' } },
            headOnly,
          );
          return;
        }

        const status = searchParams.get('status')?.trim() || null;
        if (status && !ALLOWED_DEPOSIT_STATUSES.has(status)) {
          sendJson(
            res,
            400,
            { error: { code: 'INVALID_QUERY', message: 'Unsupported deposit status filter' } },
            headOnly,
          );
          return;
        }

        const classification = searchParams.get('classification')?.trim() || null;
        if (classification && !ALLOWED_DEPOSIT_CLASSIFICATIONS.has(classification)) {
          sendJson(
            res,
            400,
            { error: { code: 'INVALID_QUERY', message: 'Unsupported deposit classification filter' } },
            headOnly,
          );
          return;
        }

        const cursor = searchParams.get('cursor')?.trim() || null;
        const payload = await provider.listDeposits({ limit, cursor, status, classification });
        sendJson(res, 200, payload, headOnly);
        return;
      }

      const depMatch = /^\/api\/deposits\/([^/]+)$/.exec(pathname);
      if (depMatch) {
        const depositId = decodeURIComponent(depMatch[1]!);
        if (!SAFE_ID_RE.test(depositId)) {
          sendJson(res, 400, { error: { code: 'INVALID_ID', message: 'Invalid depositId' } }, headOnly);
          return;
        }
        try {
          const deposit = await provider.getDepositById(depositId);
          if (!deposit) {
            sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Deposit not found' } }, headOnly);
            return;
          }
          sendJson(res, 200, { deposit }, headOnly);
        } catch {
          sendJson(
            res,
            502,
            { error: { code: 'UPSTREAM_UNAVAILABLE', message: 'Failed to retrieve deposit detail' } },
            headOnly,
          );
        }
        return;
      }

      const setMatch = /^\/api\/settlements\/([^/]+)$/.exec(pathname);
      if (setMatch) {
        const sweepBatchId = decodeURIComponent(setMatch[1]!);
        if (!SAFE_ID_RE.test(sweepBatchId)) {
          sendJson(
            res,
            400,
            { error: { code: 'INVALID_ID', message: 'Invalid settlement batch ID' } },
            headOnly,
          );
          return;
        }
        try {
          const settlement = await provider.getSettlementById(sweepBatchId);
          if (!settlement) {
            sendJson(
              res,
              404,
              { error: { code: 'NOT_FOUND', message: 'Settlement batch not found' } },
              headOnly,
            );
            return;
          }
          sendJson(res, 200, { settlement }, headOnly);
        } catch {
          sendJson(
            res,
            502,
            {
              error: {
                code: 'UPSTREAM_UNAVAILABLE',
                message: 'Failed to retrieve settlement batch detail',
              },
            },
            headOnly,
          );
        }
        return;
      }

      if (pathname === '/api/security' || pathname === '/api/settlements') {
        const payload = await provider.getSettlementsAndSecurity();
        sendJson(res, 200, payload, headOnly);
        return;
      }

      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Route not found' } }, headOnly);
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: { code: 'INTERNAL_ERROR', message: 'Internal read-only BFF error' },
        });
      }
    }
  };
}

export function createOpsConsoleServer(options: OpsConsoleServerOptions): http.Server {
  const handleRequest = createOpsConsoleRequestHandler(options);
  return http.createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleRequest(req, res);
  });
}
