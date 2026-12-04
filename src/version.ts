import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Directory holding package.json: one level up from both src/ and dist/. */
const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));

function readPackageVersion(): string | null {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version ?? null;
  } catch {
    return null;
  }
}

export interface VersionInfo {
  /** e.g. "2.3.0" from a published package, or "v2.1.2-4-gba3f932" from a git checkout. */
  version: string;
  /** Where `version` came from. */
  source: "package" | "git" | "unknown";
  /** Short commit hash, when running from a git checkout. */
  commit?: string;
}

/** Runs git in a directory and returns trimmed stdout, or null on any failure. */
export type GitRunner = (args: string[], cwd: string) => string | null;

const runGit: GitRunner = (args, cwd) => {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
};

/**
 * The version actually running. Published packages carry the real version in
 * package.json (semantic-release sets it at publish time). The committed
 * package.json says 0.0.0-development, so a git checkout asks git instead.
 */
export function resolveVersion(
  pkgVersion: string | null,
  pkgDir: string,
  git: GitRunner = runGit,
): VersionInfo {
  if (pkgVersion && !/^0\.0\.0(?:$|-)/.test(pkgVersion)) return { version: pkgVersion, source: "package" };
  const described = git(["describe", "--tags", "--always", "--dirty"], pkgDir);
  if (described) {
    const commit = git(["rev-parse", "--short", "HEAD"], pkgDir) ?? undefined;
    return { version: described, source: "git", ...(commit ? { commit } : {}) };
  }
  return { version: pkgVersion ?? "unknown", source: "unknown" };
}

/** Resolved once at startup. */
export const VERSION_INFO: VersionInfo = resolveVersion(readPackageVersion(), PACKAGE_DIR);
export const VERSION: string = VERSION_INFO.version;

/** When this process started (measured from process.uptime, so it's right even if read late). */
export const STARTED_AT = new Date(Date.now() - process.uptime() * 1000);

let runtime: { dbPath?: string; hourlySync?: boolean } = {};

/** Recorded by index.ts at startup so get_server_info can report it. */
export function setRuntimeInfo(info: { dbPath?: string; hourlySync?: boolean }): void {
  runtime = { ...info };
}

/** What get_server_info reports: the release, this process, and where the cache lives. */
export function serverInfo(opts: { version?: VersionInfo; now?: Date; startedAt?: Date } = {}) {
  const v = opts.version ?? VERSION_INFO;
  const started = opts.startedAt ?? STARTED_AT;
  const now = opts.now ?? new Date();
  return {
    name: 'flighty-mcp',
    version: v.version,
    version_source: v.source,
    ...(v.commit ? { git_commit: v.commit } : {}),
    runtime: 'mac-mini',
    started_at: started.toISOString(),
    uptime_seconds: Math.max(0, Math.round((now.getTime() - started.getTime()) / 1000)),
    node: process.version,
    pid: process.pid,
    ...(runtime.dbPath ? { database: runtime.dbPath } : {}),
    ...(runtime.hourlySync !== undefined ? { hourly_sync: runtime.hourlySync } : {}),
  };
}
