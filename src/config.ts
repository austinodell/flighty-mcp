/**
 * Configuration. No app or account credentials are embedded in the code:
 * the Flighty token and the Access settings come from ~/.flighty-mcp/config.json
 * (mode 600) or the service's environment, never from tool arguments.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { getEnv, type Env } from './env.js';
import { FlightyError } from './errors.js';

export const API_BASE = 'https://api.flightyapp.com';
export const WEBSOCKET_URL = 'wss://websockets.flightyapp.com/ws';
export const MIN_SYNC_INTERVAL = 60;
export const USER_AGENT = 'Flighty 4.11.1 (4818) com.flightyapp.flighty';
export interface Settings {
  buildToken: string;
  deviceId: string;
  locale: string;
  userAgent: string;
  allowWrites: boolean;
  allowAccountDeletion: boolean;
  timeout: number;
  cacheTtl: number;
  maxPages: number;
  maxResponseBytes: number;
  maxCacheAccounts: number;
  syncPagesPerRun: number;
}

function readEnv(name: string): string {
  const value = getEnv()[name];
  return typeof value === 'string' ? value.trim() : '';
}

/** Read a single-line secret from the service config. */
export function secretEnv(name: string): string {
  const value = readEnv(name);
  if (/[\r\n\0]/.test(value)) throw new FlightyError(`${name} must contain one credential, without line breaks.`);
  return value;
}

function envBool(name: string, fallback: boolean): boolean {
  const value = (readEnv(name) || String(fallback)).toLowerCase();
  if (!['true', 'false', '1', '0'].includes(value)) throw new FlightyError(`${name} must be true or false.`);
  return value === 'true' || value === '1';
}

function envNumber(name: string, fallback: number, integer = false): number {
  const raw = readEnv(name);
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || (integer && !Number.isInteger(value))) throw new FlightyError('Invalid numeric FLIGHTY configuration.');
  return value;
}

export function loadSettings(): Settings {
  const settings: Settings = {
    buildToken: secretEnv('FLIGHTY_BUILD_TOKEN'),
    deviceId: readEnv('FLIGHTY_DEVICE_ID'),
    locale: readEnv('FLIGHTY_LOCALE') || 'en_US',
    userAgent: readEnv('FLIGHTY_USER_AGENT') || USER_AGENT,
    allowWrites: envBool('FLIGHTY_ALLOW_WRITES', true),
    allowAccountDeletion: envBool('FLIGHTY_ALLOW_ACCOUNT_DELETION', false),
    timeout: envNumber('FLIGHTY_TIMEOUT', 60),
    cacheTtl: envNumber('FLIGHTY_CACHE_TTL', 120),
    maxPages: envNumber('FLIGHTY_MAX_PAGES', 100, true),
    maxResponseBytes: 32 * 1024 * 1024,
    maxCacheAccounts: 8,
    syncPagesPerRun: envNumber('FLIGHTY_SYNC_PAGES_PER_RUN', 1, true),
  };
  if (settings.timeout <= 0 || settings.cacheTtl < 0 || settings.maxPages < 1 || settings.maxPages > 1000 || settings.syncPagesPerRun < 1) {
    throw new FlightyError('Timeout/max-pages must be positive and cache TTL nonnegative.');
  }
  for (const value of [settings.deviceId, settings.locale, settings.userAgent]) {
    if (/[\r\n\0]/.test(value)) throw new FlightyError('Invalid Flighty request header configuration.');
  }
  return settings;
}

// ---------------------------------------------------------------------------
// Service config: ~/.flighty-mcp/config.json, then environment overrides.
// ---------------------------------------------------------------------------

export const DEFAULT_PORT = 8712;

export const expandHome = (p: string) => (p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p);

export const ServiceConfigSchema = z.object({
  /** Interface to bind. The server always listens on 127.0.0.1; other values only log a warning. */
  host: z.string().default('127.0.0.1'),
  port: z.number().int().default(DEFAULT_PORT),
  /** Path served for MCP Streamable HTTP. */
  path: z.string().default('/mcp'),
  /** Allowed Host header values (DNS-rebinding protection). Empty = allow any. */
  allowedHosts: z.array(z.string()).default([]),
  /** Verify the Cf-Access-Jwt-Assertion header injected by Cloudflare Access. */
  cloudflareAccess: z.object({ teamDomain: z.string().min(1), aud: z.string().min(1) }).optional(),
  /** Local SQLite account cache (was the flighty-mcp D1 database). */
  dbPath: z.string().default('~/.flighty-mcp/flighty.db'),
  /** Run the account sync at the top of every hour (was the Worker cron). */
  hourlySync: z.boolean().default(true),
  /** Flighty bearer token for the default account (was the FLIGHTY_TOKEN Worker secret). */
  flightyToken: z.string().optional(),
  /** Optional app build credential (was the FLIGHTY_BUILD_TOKEN Worker secret). */
  flightyBuildToken: z.string().optional(),
  allowWrites: z.boolean().default(true),
  allowAccountDeletion: z.boolean().default(false),
  deviceId: z.string().optional(),
  locale: z.string().optional(),
  userAgent: z.string().optional(),
  timeout: z.number().positive().optional(),
  cacheTtl: z.number().nonnegative().optional(),
  maxPages: z.number().int().min(1).max(1000).optional(),
  syncPagesPerRun: z.number().int().min(1).optional(),
  logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});
export type ServiceConfig = z.infer<typeof ServiceConfigSchema>;

export function defaultConfigPath(): string {
  return process.env.FLIGHTY_MCP_CONFIG
    ? resolve(expandHome(process.env.FLIGHTY_MCP_CONFIG))
    : join(homedir(), '.flighty-mcp', 'config.json');
}

const csv = (v: string | undefined) => v?.split(',').map((x) => x.trim()).filter(Boolean);

const EXAMPLE_PLACEHOLDER = /example\.com/i;

export class ConfigPlaceholderError extends Error {
  constructor(where: string) {
    super(
      `${where} contains example.com placeholder values. config.example.json is a sample and must not be used as a live config. ` +
        'Replace every example.com host, or delete the file so install can write a localhost-only config. ' +
        'flighty-mcp will not start while those placeholders are present.',
    );
    this.name = 'ConfigPlaceholderError';
  }
}

function envFlag(value: string): boolean {
  return ['true', '1', 'yes'].includes(value.trim().toLowerCase());
}

/** Build config from the (optional) JSON file, then overlay environment variables. */
export function loadServiceConfig(path = defaultConfigPath(), env: NodeJS.ProcessEnv = process.env): ServiceConfig {
  let raw: Record<string, unknown> = {};
  if (existsSync(path)) {
    const text = readFileSync(path, 'utf8');
    if (EXAMPLE_PLACEHOLDER.test(text)) throw new ConfigPlaceholderError(path);
    raw = JSON.parse(text);
  }
  if ([env.FLIGHTY_MCP_HOST, env.FLIGHTY_MCP_ALLOWED_HOSTS, env.CF_ACCESS_TEAM_DOMAIN, env.CF_ACCESS_AUD].filter(Boolean).some((v) => EXAMPLE_PLACEHOLDER.test(v!))) {
    throw new ConfigPlaceholderError('Environment variables');
  }
  if (env.FLIGHTY_MCP_HOST) raw.host = env.FLIGHTY_MCP_HOST;
  if (env.FLIGHTY_MCP_PORT) raw.port = Number(env.FLIGHTY_MCP_PORT);
  if (env.FLIGHTY_MCP_ALLOWED_HOSTS) raw.allowedHosts = csv(env.FLIGHTY_MCP_ALLOWED_HOSTS);
  if (env.CF_ACCESS_TEAM_DOMAIN && env.CF_ACCESS_AUD) {
    raw.cloudflareAccess = { teamDomain: env.CF_ACCESS_TEAM_DOMAIN, aud: env.CF_ACCESS_AUD.trim() };
  }
  if (env.FLIGHTY_MCP_DB) raw.dbPath = env.FLIGHTY_MCP_DB;
  if (env.FLIGHTY_MCP_HOURLY_SYNC) raw.hourlySync = envFlag(env.FLIGHTY_MCP_HOURLY_SYNC);
  if (env.FLIGHTY_MCP_LOG_LEVEL) raw.logLevel = env.FLIGHTY_MCP_LOG_LEVEL;
  if (env.FLIGHTY_TOKEN) raw.flightyToken = env.FLIGHTY_TOKEN;
  if (env.FLIGHTY_BUILD_TOKEN) raw.flightyBuildToken = env.FLIGHTY_BUILD_TOKEN;
  if (env.FLIGHTY_ALLOW_WRITES) raw.allowWrites = envFlag(env.FLIGHTY_ALLOW_WRITES);
  if (env.FLIGHTY_ALLOW_ACCOUNT_DELETION) raw.allowAccountDeletion = envFlag(env.FLIGHTY_ALLOW_ACCOUNT_DELETION);
  if (env.FLIGHTY_DEVICE_ID) raw.deviceId = env.FLIGHTY_DEVICE_ID;
  if (env.FLIGHTY_LOCALE) raw.locale = env.FLIGHTY_LOCALE;
  if (env.FLIGHTY_USER_AGENT) raw.userAgent = env.FLIGHTY_USER_AGENT;
  if (env.FLIGHTY_TIMEOUT) raw.timeout = Number(env.FLIGHTY_TIMEOUT);
  if (env.FLIGHTY_CACHE_TTL) raw.cacheTtl = Number(env.FLIGHTY_CACHE_TTL);
  if (env.FLIGHTY_MAX_PAGES) raw.maxPages = Number(env.FLIGHTY_MAX_PAGES);
  if (env.FLIGHTY_SYNC_PAGES_PER_RUN) raw.syncPagesPerRun = Number(env.FLIGHTY_SYNC_PAGES_PER_RUN);

  const cfg = ServiceConfigSchema.parse(raw);
  cfg.dbPath = cfg.dbPath === ':memory:' ? cfg.dbPath : resolve(expandHome(cfg.dbPath));
  return cfg;
}

/** The config file's mtime (0 if missing), so callers can hot-reload. */
export function configMtime(path = defaultConfigPath()): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * The runtime Env the Flighty client, store and sync code read (the same
 * names the Worker had as vars and secrets), plus the local database and queue.
 */
export function buildEnv(cfg: ServiceConfig, extras: Pick<Env, 'DB' | 'SYNC_QUEUE'> = {}): Env {
  const env: Env = {
    FLIGHTY_ALLOW_WRITES: String(cfg.allowWrites),
    FLIGHTY_ALLOW_ACCOUNT_DELETION: String(cfg.allowAccountDeletion),
    ...extras,
  };
  const optional: Array<[string, string | number | undefined]> = [
    ['FLIGHTY_TOKEN', cfg.flightyToken],
    ['FLIGHTY_BUILD_TOKEN', cfg.flightyBuildToken],
    ['FLIGHTY_DEVICE_ID', cfg.deviceId],
    ['FLIGHTY_LOCALE', cfg.locale],
    ['FLIGHTY_USER_AGENT', cfg.userAgent],
    ['FLIGHTY_TIMEOUT', cfg.timeout],
    ['FLIGHTY_CACHE_TTL', cfg.cacheTtl],
    ['FLIGHTY_MAX_PAGES', cfg.maxPages],
    ['FLIGHTY_SYNC_PAGES_PER_RUN', cfg.syncPagesPerRun],
    ['ACCESS_TEAM_DOMAIN', cfg.cloudflareAccess?.teamDomain],
    ['ACCESS_AUD', cfg.cloudflareAccess?.aud],
  ];
  for (const [key, value] of optional) if (value !== undefined && value !== '') env[key] = String(value);
  return env;
}
