import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import { verifyAccessRequest } from './access-auth.js';
import { validateToken } from './client.js';
import { secretEnv, type ServiceConfig } from './config.js';
import { getEnv } from './env.js';
import { FlightyError } from './errors.js';
import { log } from './log.js';
import { createServer } from './server.js';
import { VERSION } from './version.js';

/** TCP peer is this machine. Ignores X-Forwarded-For, which a local tunnel could set. */
export function isLoopback(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isHealth(req: Request): boolean {
  return req.path === '/health' || req.path === '/healthz';
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/** Hostname from a Host header or an allowedHosts entry, without the port. */
export function hostHeaderName(host: string): string {
  const h = host.trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end === -1 ? h : h.slice(1, end);
  }
  return h.replace(/:\d+$/, '');
}

export function isLocalHostname(host: string): boolean {
  return LOCAL_HOSTS.has(hostHeaderName(host));
}

export function hasNonLocalAllowedHost(hosts: readonly string[]): boolean {
  return hosts.some((h) => !isLocalHostname(h));
}

type HeaderSource = { header(name: string): string | undefined };

/**
 * Why /mcp must be refused. Null when Cloudflare Access is configured, or when
 * the request is a direct local client. A cloudflared tunnel connects from
 * 127.0.0.1, so the loopback check is not enough: a public allowedHosts entry,
 * a non-localhost Host, or Cloudflare's edge headers mean the request is not a
 * direct local client.
 */
export function exposureBlockReason(cfg: ServiceConfig, req: HeaderSource): string | null {
  if (cfg.cloudflareAccess) return null;
  if (hasNonLocalAllowedHost(cfg.allowedHosts)) {
    return 'allowedHosts includes a non-localhost host and Cloudflare Access is not configured';
  }
  const host = req.header('host');
  if (host && !isLocalHostname(host)) {
    return `Host ${host} is not localhost and Cloudflare Access is not configured`;
  }
  if (req.header('cf-connecting-ip') || req.header('cf-ray')) {
    return 'Cloudflare edge headers (Cf-Connecting-Ip or Cf-Ray) are present and Cloudflare Access is not configured';
  }
  return null;
}

/** Logged once at startup when /mcp would be unsafe to expose. */
export function startupExposureWarning(cfg: ServiceConfig): string | null {
  if (cfg.cloudflareAccess) return null;
  if (hasNonLocalAllowedHost(cfg.allowedHosts)) {
    return (
      'Refusing /mcp: allowedHosts contains a non-localhost host, but Cloudflare Access is not configured. ' +
      'A cloudflared tunnel connects from localhost and would expose the Flighty account. Set cloudflareAccess before listing a public host.'
    );
  }
  return (
    'Cloudflare Access is not configured. /mcp accepts only direct localhost requests. ' +
    'A request with a public Host header or Cloudflare Cf-Connecting-Ip / Cf-Ray headers is refused, because a tunnel would otherwise expose the account.'
  );
}

/** An X-Flighty-Token header wins over the configured token, so one server can serve several accounts. */
export function tokenResolver(header: string | undefined): () => string {
  return () => {
    const value = header?.trim();
    if (value) return validateToken(value);
    const configured = secretEnv('FLIGHTY_TOKEN');
    if (!configured) throw new FlightyError('No Flighty credential. Set flightyToken in ~/.flighty-mcp/config.json or send an X-Flighty-Token header.');
    return validateToken(configured);
  };
}

export interface AppDeps {
  config: () => ServiceConfig;
  /** True when the cache database answers a query. Drives /health. */
  healthy: () => boolean;
}

export function buildApp(deps: AppDeps) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');

  // Without Cloudflare Access, only a local TCP peer may connect (any path).
  // This does not stop a tunnel: cloudflared dials 127.0.0.1. exposureBlockReason covers that.
  app.use((req, res, next) => {
    if (deps.config().cloudflareAccess) return next();
    if (isLoopback(req.socket.remoteAddress)) return next();
    log.warn(`rejected non-localhost request from ${req.socket.remoteAddress ?? 'unknown'}`);
    res.status(403).json({ error: 'localhost only' });
  });

  const health = (_req: Request, res: Response) => {
    if (deps.healthy()) res.status(200).json({ ok: true, version: VERSION });
    else res.status(503).json({ ok: false, version: VERSION });
  };
  app.get('/health', health);
  app.get('/healthz', health);

  // DNS-rebinding protection: only accept expected Host headers.
  app.use((req, res, next) => {
    const allowedHosts = deps.config().allowedHosts;
    if (!allowedHosts.length) return next();
    const allowed = new Set(allowedHosts.map((h) => hostHeaderName(h)));
    const host = hostHeaderName(req.headers.host ?? '');
    if (allowed.has(host) || isLocalHostname(host)) return next();
    log.warn(`rejected request with Host: ${req.headers.host}`);
    res.status(403).json({ error: 'host not allowed' });
  });

  const mcpPath = deps.config().path;

  // Fail closed when this process looks reachable beyond a direct localhost client
  // and Access is not configured. Health stays up for the updater.
  app.use((req, res, next) => {
    if (req.path !== mcpPath) return next();
    const reason = exposureBlockReason(deps.config(), req);
    if (!reason) return next();
    log.warn(`rejected exposed request for ${req.path}: ${reason}`);
    res.status(403).json({ error: 'authentication required before this server is exposed' });
  });

  // Cloudflare Access: verify the signed JWT that Access adds to every proxied request
  // (signature against the team's certs, issuer, audience, expiry). Fails closed.
  app.use(async (req: Request, res: Response, next: NextFunction) => {
    if (isHealth(req) || !deps.config().cloudflareAccess) return next();
    const result = await verifyAccessRequest({ headers: { get: (name) => req.header(name) ?? null } }, getEnv());
    if (!result.ok) {
      res.status(result.status).json({ jsonrpc: '2.0', error: { code: -32000, message: result.reason }, id: null });
      return;
    }
    log.debug(`access: ${result.claims.email ?? result.claims.sub ?? 'unknown'}`);
    next();
  });

  app.use(express.json({ limit: '4mb' }));

  // Stateless Streamable HTTP: a fresh server + transport per request.
  app.post(mcpPath, async (req, res) => {
    const server = createServer(tokenResolver(req.header('x-flighty-token')));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      log.error('mcp: request failed', e);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
      }
    }
  });

  const notAllowed = (_req: Request, res: Response) => {
    res.status(405).set('Allow', 'POST').json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed (stateless server).' },
      id: null,
    });
  };
  app.get(mcpPath, notAllowed);
  app.delete(mcpPath, notAllowed);
  app.use((_req, res) => {
    res.status(404).send('Not found');
  });

  return app;
}
