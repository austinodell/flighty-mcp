const levels = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof levels;
let current: Level = "info";

export function setLogLevel(l: Level) {
  current = l;
}

// Always log to stderr: stdout is reserved for the MCP stdio transport.
function emit(level: Level, msg: string, extra?: unknown) {
  if (levels[level] < levels[current]) return;
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}`;
  if (extra !== undefined) console.error(line, extra instanceof Error ? extra.message : extra);
  else console.error(line);
}

export const log = {
  debug: (m: string, e?: unknown) => emit("debug", m, e),
  info: (m: string, e?: unknown) => emit("info", m, e),
  warn: (m: string, e?: unknown) => emit("warn", m, e),
  error: (m: string, e?: unknown) => emit("error", m, e),
};
