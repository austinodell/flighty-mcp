import type { AccountDatabase } from './store.js';

export interface SyncQueueMessage {
  op: 'start' | 'continue';
  force?: boolean;
}

export interface SyncQueue {
  send(message: SyncQueueMessage): Promise<void>;
}

/**
 * Runtime settings, read by config.ts and the sync code. On the Mac mini the
 * service builds this once from ~/.flighty-mcp/config.json and the process
 * environment (see buildEnv in config.ts); tests set it directly.
 */
export interface Env {
  FLIGHTY_TOKEN?: string;
  FLIGHTY_BUILD_TOKEN?: string;
  FLIGHTY_DEVICE_ID?: string;
  FLIGHTY_LOCALE?: string;
  FLIGHTY_USER_AGENT?: string;
  FLIGHTY_ALLOW_WRITES?: string;
  FLIGHTY_ALLOW_ACCOUNT_DELETION?: string;
  FLIGHTY_TIMEOUT?: string;
  FLIGHTY_CACHE_TTL?: string;
  FLIGHTY_MAX_PAGES?: string;
  FLIGHTY_SYNC_PAGES_PER_RUN?: string;
  /** Local SQLite account cache (src/db.ts). */
  DB?: AccountDatabase;
  /** Access team domain, e.g. aodell.cloudflareaccess.com (from cloudflareAccess.teamDomain). */
  ACCESS_TEAM_DOMAIN?: string;
  /** AUD tag of the self-hosted Access application (from cloudflareAccess.aud). */
  ACCESS_AUD?: string;
  /** In-process sync queue (src/local-queue.ts). */
  SYNC_QUEUE?: SyncQueue;
  [k: string]: unknown;
}

let _env: Env | null = null;
export function setEnv(e: Env) { _env = e; }
export function getEnv(): Env { if (!_env) throw new Error('env not set'); return _env; }
