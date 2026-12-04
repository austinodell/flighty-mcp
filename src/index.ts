#!/usr/bin/env node
/**
 * flighty-mcp on the Mac mini.
 *
 *   flighty-mcp              HTTP on 127.0.0.1:<port>/mcp (behind the mini tunnel + Access)
 *   flighty-mcp --stdio      MCP over stdio for a local client
 *   flighty-mcp --self-test  open the cache database, check the config, print a report, exit
 *   flighty-mcp --sync       run one full account sync into the cache, then exit
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { tokenSubject, validateToken } from './client.js';
import { buildEnv, configMtime, defaultConfigPath, loadServiceConfig, type ServiceConfig } from './config.js';
import { openDatabase, type LocalDatabase } from './db.js';
import { setEnv, type Env } from './env.js';
import { buildApp, startupExposureWarning, tokenResolver } from './http.js';
import { LocalSyncQueue, startHourly } from './local-queue.js';
import { log, setLogLevel } from './log.js';
import { runSyncJob } from './refresh.js';
import { handleScheduled, handleSyncMessage } from './schedule.js';
import { createServer } from './server.js';
import { AccountStore } from './store.js';
import { FlightyClient } from './client.js';
import { serverInfo, setRuntimeInfo } from './version.js';

/** The server always binds this address. It does not listen on other interfaces. */
const LISTEN_HOST = '127.0.0.1';

const args = new Set(process.argv.slice(2));
const stdio = args.has('--stdio');
const selfTestOnly = args.has('--self-test');
const syncOnly = args.has('--sync');

const configPath = defaultConfigPath();
let config: ServiceConfig;
try {
  config = loadServiceConfig(configPath);
} catch (e) {
  log.error((e as Error).message);
  process.exit(1);
}
let mtime = configMtime(configPath);
setLogLevel(config.logLevel);

let db: LocalDatabase;
try {
  db = openDatabase(config.dbPath);
} catch (e) {
  log.error(`Cannot open the cache database at ${config.dbPath}: ${(e as Error).message}`);
  process.exit(1);
}
setRuntimeInfo({ dbPath: config.dbPath, hourlySync: config.hourlySync });

let env: Env;
const queue = new LocalSyncQueue((message) => handleSyncMessage(env, message));
env = buildEnv(config, { DB: db, SYNC_QUEUE: queue });
setEnv(env);

/** Re-read the config file if it changed, so Access, hosts and the token can be edited live. */
function currentConfig(): ServiceConfig {
  const m = configMtime(configPath);
  if (m !== mtime) {
    mtime = m;
    try {
      const next = loadServiceConfig(configPath);
      if (next.dbPath !== config.dbPath) log.warn('dbPath changed; restart the service to switch databases');
      if (next.port !== config.port || next.path !== config.path) log.warn('port/path changed; restart the service to apply');
      config = { ...next, dbPath: config.dbPath, port: config.port, path: config.path };
      setLogLevel(config.logLevel);
      env = buildEnv(config, { DB: db, SYNC_QUEUE: queue });
      setEnv(env);
      log.info('config reloaded');
    } catch (e) {
      log.error('config reload failed; keeping previous config', e);
    }
  }
  return config;
}

function databaseHealthy(): boolean {
  try {
    db.sqlite.prepare('SELECT 1').get();
    return true;
  } catch {
    return false;
  }
}

function selfTest() {
  const warnings: string[] = [];
  let account: Record<string, unknown> | null = null;
  const ok = databaseHealthy();
  if (!ok) warnings.push('The cache database did not answer a query.');
  if (!config.flightyToken) {
    warnings.push('No flightyToken: the hourly sync is off and every request must send X-Flighty-Token.');
  } else {
    try {
      const subject = tokenSubject(validateToken(config.flightyToken));
      const row = db.sqlite.prepare('SELECT status, generation, fetched_at, last_error FROM account_cache WHERE account_id = ?').get(subject) as
        | Record<string, unknown>
        | undefined;
      account = { account_id: subject, ...(row ?? { status: 'empty' }) };
    } catch (e) {
      warnings.push(`flightyToken is not a usable Flighty token: ${(e as Error).message}`);
    }
  }
  if (!config.cloudflareAccess) warnings.push('cloudflareAccess is not set: /mcp only answers direct localhost requests.');
  return { ok, server: serverInfo(), account, warnings };
}

if (selfTestOnly) {
  const report = selfTest();
  console.log(JSON.stringify(report, null, 2));
  db.close();
  process.exit(report.ok ? 0 : 1);
}

if (syncOnly) {
  if (!config.flightyToken) {
    log.error('--sync needs flightyToken in the config (or FLIGHTY_TOKEN).');
    process.exit(1);
  }
  try {
    const client = new FlightyClient();
    const view = await runSyncJob({
      client,
      store: new AccountStore(db),
      token: config.flightyToken,
      op: 'start',
      force: true,
      pages: client.settings.maxPages,
    });
    console.log(JSON.stringify(view, null, 2));
    db.close();
    process.exit(view.more ? 1 : 0);
  } catch (e) {
    log.error('sync failed', e);
    db.close();
    process.exit(1);
  }
}

for (const w of selfTest().warnings) log.warn(`self-test: ${w}`);

if (stdio) {
  const server = createServer(tokenResolver(undefined));
  await server.connect(new StdioServerTransport());
  log.info('flighty-mcp running on stdio');
} else {
  let stopHourly: (() => void) | null = null;
  if (config.hourlySync && config.flightyToken) {
    stopHourly = startHourly(() => handleScheduled(env));
    // The Worker cron kept the cache warm; after a restart, catch up instead of waiting for the hour.
    setTimeout(() => void handleScheduled(env).catch((e) => log.error('startup sync failed', e)), 5_000).unref();
  }

  const app = buildApp({ config: currentConfig, healthy: databaseHealthy });
  const exposure = startupExposureWarning(config);
  if (exposure) log.warn(exposure);
  if (config.host !== LISTEN_HOST && config.host !== 'localhost') {
    log.warn(`Configured host ${config.host} is ignored. Listening on ${LISTEN_HOST} only.`);
  }
  const httpServer = app.listen(config.port, LISTEN_HOST, () => {
    log.info(`flighty-mcp listening on http://${LISTEN_HOST}:${config.port}${config.path} (cache ${config.dbPath})`);
  });
  const shutdown = () => {
    stopHourly?.();
    queue.stop();
    httpServer.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
