import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
const updateSh = join(repo, "deploy", "update.sh");
const renderPy = join(repo, "deploy", "render_plist.py");
const serviceTemplate = join(repo, "deploy", "io.odell.flighty-mcp.plist");
const SECRET = "super-secret-aud-value";

function run(bin: string, args: string[], extra: Record<string, string> = {}) {
  const home = join(bin, "..", "home");
  const scratch = join(bin, "..", "tmp");
  const result = spawnSync("bash", [updateSh, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: home,
      TMPDIR: scratch,
      PATH: `${bin}:/usr/bin:/bin`,
      FLIGHTY_MCP_UPDATE_TEST: "1",
      FLIGHTY_MCP_NODE: join(bin, "node"),
      FLIGHTY_MCP_LOG_DIR: join(home, "logs"),
      FLIGHTY_MCP_HEALTH_TRIES: "3",
      FLIGHTY_MCP_HEALTH_SLEEP: "0",
      REPO_ROOT: repo,
      NPM_LOG: join(home, "npm.log"),
      LAUNCHCTL_LOG: join(home, "launchctl.log"),
      CURL_COUNT_FILE: join(home, "curl.count"),
      NPM_CONFIG_USERCONFIG: join(home, "empty-npmrc"),
      NODE_AUTH_TOKEN: "",
      NPM_TOKEN: "",
      ...extra,
    },
  });
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function writeFakeBin(root: string, home: string): string {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(root, "tmp"), { recursive: true });
  writeFileSync(join(home, "npm.log"), "");
  writeFileSync(join(home, "launchctl.log"), "");
  writeFileSync(join(home, "empty-npmrc"), "");

  writeFileSync(
    join(bin, "node"),
    `#!/bin/bash
args="$*"
if [[ "$1" == "-v" || "$1" == "--version" ]]; then
  echo "v22.23.4"
  exit 0
fi
if [[ "$args" == *process.versions.node* ]]; then
  echo "22"
  exit 0
fi
if [[ "$args" == *better-sqlite3* ]]; then
  if [[ "\${REQUIRE_REBUILD:-}" == "1" && ! -f node_modules/better-sqlite3/.rebuilt ]]; then
    echo "module not built" >&2
    exit 1
  fi
  exit 0
fi
echo "unexpected node: $args" >&2
exit 1
`,
  );
  writeFileSync(
    join(bin, "npm"),
    `#!/bin/bash
printf '%s\\n' "$*" >> "$NPM_LOG"
cmd="$1"
shift
case "$cmd" in
  view)
    if [[ "\${NPM_VIEW_FAIL:-}" == "1" ]]; then
      echo "npm error code E404 404 Not Found - GET https://npm.pkg.github.com/@austinodell%2fflighty-mcp" >&2
      exit 1
    fi
    printf '"%s"\\n' "\${REMOTE_VERSION:-1.2.3}"
    ;;
  pack)
    spec="$1"
    ver="\${spec##*@}"
    root=$(mktemp -d)
    mkdir -p "$root/package/dist" "$root/package/deploy"
    printf '%s\\n' "{\\"name\\":\\"@austinodell/flighty-mcp\\",\\"version\\":\\"$ver\\",\\"type\\":\\"module\\"}" > "$root/package/package.json"
    echo "console.log('ok')" > "$root/package/dist/index.js"
    printf '%s\\n' '{"from":"example"}' > "$root/package/config.example.json"
    cp "$REPO_ROOT/deploy/update.sh" "$root/package/deploy/update.sh"
    cp "$REPO_ROOT/deploy/render_plist.py" "$root/package/deploy/render_plist.py"
    cp "$REPO_ROOT/deploy/io.odell.flighty-mcp.plist" "$root/package/deploy/io.odell.flighty-mcp.plist"
    cp "$REPO_ROOT/deploy/io.odell.flighty-mcp-update.plist" "$root/package/deploy/io.odell.flighty-mcp-update.plist"
    if [[ "\${PACK_NO_LOCK:-}" != "1" ]]; then
      echo '{"name":"@austinodell/flighty-mcp","lockfileVersion":3}' > "$root/package/package-lock.json"
    fi
    tar -czf "$PWD/austinodell-flighty-mcp-$ver.tgz" -C "$root" package
    rm -rf "$root"
    printf '%s\\n' "[{\\"filename\\":\\"austinodell-flighty-mcp-$ver.tgz\\",\\"id\\":\\"@austinodell/flighty-mcp@$ver\\"}]"
    ;;
  ci|install)
    if [[ "\${NPM_CI_FAIL:-}" == "1" ]]; then
      echo "npm $cmd failed" >&2
      exit 1
    fi
    mkdir -p node_modules/better-sqlite3
    echo '{"name":"better-sqlite3","version":"13.0.0"}' > node_modules/better-sqlite3/package.json
    echo "module.exports = function Database(){}" > node_modules/better-sqlite3/index.js
    ;;
  rebuild)
    mkdir -p node_modules/better-sqlite3
    : > node_modules/better-sqlite3/.rebuilt
    ;;
  *)
    echo "unexpected npm $cmd" >&2
    exit 1
    ;;
esac
`,
  );
  writeFileSync(
    join(bin, "launchctl"),
    `#!/bin/bash
printf '%s\\n' "$*" >> "$LAUNCHCTL_LOG"
exit 0
`,
  );
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/bash
n=0
if [[ -f "$CURL_COUNT_FILE" ]]; then
  n=$(cat "$CURL_COUNT_FILE")
fi
n=$((n + 1))
printf '%s\\n' "$n" > "$CURL_COUNT_FILE"
if [[ "$n" -le "\${CURL_FAILS:-0}" ]]; then
  echo '{"ok":false}'
  exit 22
fi
echo '{"ok":true}'
exit 0
`,
  );
  for (const name of ["node", "npm", "launchctl", "curl"]) {
    chmodSync(join(bin, name), 0o755);
  }
  return bin;
}

function makeHome(): { home: string; bin: string; app: string } {
  const root = mkdtempSync(join(tmpdir(), "flighty-mcp-update-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const bin = writeFakeBin(root, home);
  const app = join(home, "My Services", "flighty-mcp");
  return { home, bin, app };
}

function seedApp(app: string, version: string): void {
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, "package.json"), `{"name":"@austinodell/flighty-mcp","version":"${version}"}\n`);
  writeFileSync(join(app, "marker"), "OLD\n");
}

function seedPlist(home: string): string {
  const dir = join(home, "Library", "LaunchAgents");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "io.odell.flighty-mcp.plist");
  writeFileSync(
    path,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>io.odell.flighty-mcp</string>
  <key>OLDPLIST</key><true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>FLIGHTY_MCP_PORT</key><string>9999</string>
    <key>CF_ACCESS_TEAM_DOMAIN</key><string>example.cloudflareaccess.com</string>
    <key>CF_ACCESS_AUD</key><string>${SECRET}</string>
    <key>FLIGHTY_MCP_EXTRA</key><string>/tmp/flighty-extra.log</string>
    <key>BLANK</key><string></string>
  </dict>
</dict></plist>
`,
  );
  return path;
}

function seedConfig(home: string): string {
  const dir = join(home, ".flighty-mcp");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "config.json");
  const body = `{"sentinel":true,"cloudflareAccess":{"teamDomain":"example.cloudflareaccess.com","aud":"${SECRET}"}}\n`;
  writeFileSync(path, body);
  chmodSync(path, 0o600);
  const past = new Date("2020-01-01T00:00:00Z");
  utimesSync(path, past, past);
  return path;
}

function readPlist(path: string): {
  EnvironmentVariables?: Record<string, string>;
  ProgramArguments?: string[];
  WorkingDirectory?: string;
  Label?: string;
  OLDPLIST?: boolean;
  StartInterval?: number;
} {
  const result = spawnSync(
    "python3",
    [
      "-c",
      "import json,plistlib,sys; print(json.dumps(plistlib.loads(open(sys.argv[1],'rb').read())))",
      path,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function npmLines(home: string): string[] {
  return readFileSync(join(home, "npm.log"), "utf8").split("\n").filter(Boolean);
}

test("version comparison and plist merge", () => {
  const cases: Array<[string, string, number]> = [
    ["1.2.0", "1.0.0", 0],
    ["1.0.10", "1.0.9", 0],
    ["1.0.0", "1.0.0", 10],
    ["v1.0.1", "1.0.0", 0],
    ["1.0.0+build", "1.0.0", 10],
    ["1.0.0", "1.0.0-beta", 0],
    ["1.0.0-alpha", "1.0.0-beta", 11],
    ["1.0.0-alpha.2", "1.0.0-alpha.10", 11],
    ["1.0.0-alpha", "1.0.0-alpha.1", 11],
    ["1.0.0", "", 0],
    ["1.0.0", "2.0.0", 11],
  ];
  for (const [remote, local, code] of cases) {
    const result = spawnSync("python3", [renderPy, "newer", "--remote", remote, "--local", local], {
      encoding: "utf8",
    });
    assert.equal(result.status, code, `${remote} vs ${local}: ${result.stderr}`);
  }
  const bad = spawnSync("python3", [renderPy, "newer", "--remote", "nope", "--local", "1.0.0"], {
    encoding: "utf8",
  });
  assert.equal(bad.status, 2);

  const dir = join(tmpdir(), `flighty-plist-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const existing = join(dir, "existing.plist");
  const output = join(dir, "out.plist");
  const binary = spawnSync(
    "python3",
    [
      "-c",
      `
import plistlib, sys
plistlib.dump({
  "EnvironmentVariables": {
    "FLIGHTY_MCP_PORT": "9999",
    "CF_ACCESS_AUD": "aud&tag<1>",
    "CF_ACCESS_TEAM_DOMAIN": "example.cloudflareaccess.com",
    "CUSTOM_FLAG": 1,
    "BLANK": "",
  }
}, open(sys.argv[1], "wb"), fmt=plistlib.FMT_BINARY)
`,
      existing,
    ],
    { encoding: "utf8" },
  );
  assert.equal(binary.status, 0, binary.stderr);
  const app = "/Users/a odell/services/flighty-mcp";
  const home = "/Users/a odell";
  const rendered = spawnSync(
    "python3",
    [
      renderPy,
      "render",
      "--template",
      serviceTemplate,
      "--existing",
      existing,
      "--app",
      app,
      "--home",
      home,
      "--output",
      output,
    ],
    { encoding: "utf8" },
  );
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.match(rendered.stderr, /preserved /);
  assert.equal(rendered.stderr.includes("aud&tag<1>"), false);
  const plist = readPlist(output);
  assert.equal(plist.EnvironmentVariables?.FLIGHTY_MCP_PORT, "8712");
  assert.equal(plist.EnvironmentVariables?.CF_ACCESS_AUD, "aud&tag<1>");
  assert.equal(plist.EnvironmentVariables?.CF_ACCESS_TEAM_DOMAIN, "example.cloudflareaccess.com");
  assert.equal(plist.EnvironmentVariables?.CUSTOM_FLAG, 1);
  assert.equal(plist.EnvironmentVariables?.BLANK, undefined);
  assert.equal(plist.WorkingDirectory, app);
  assert.deepEqual(plist.ProgramArguments, [
    "/opt/homebrew/opt/node@22/bin/node",
    `${app}/dist/index.js`,
  ]);
  assert.equal(JSON.stringify(plist).includes("__APP__"), false);
  assert.equal(JSON.stringify(plist).includes("__HOME__"), false);

  const again = spawnSync(
    "python3",
    [renderPy, "render", "--template", serviceTemplate, "--existing", output, "--app", app, "--home", home, "--output", output],
    { encoding: "utf8" },
  );
  assert.equal(again.status, 0, again.stderr);
  const twice = readPlist(output);
  assert.equal(twice.EnvironmentVariables?.CF_ACCESS_AUD, "aud&tag<1>");
  assert.equal(twice.EnvironmentVariables?.FLIGHTY_MCP_PORT, "8712");
});

test("update.sh syntax and install.sh keeps extra env", () => {
  for (const file of [updateSh, join(repo, "deploy", "install.sh")]) {
    const parsed = spawnSync("bash", ["-n", file], { encoding: "utf8" });
    assert.equal(parsed.status, 0, parsed.stderr);
  }
  const install = readFileSync(join(repo, "deploy", "install.sh"), "utf8");
  assert.match(install, /render_plist\.py/);
  assert.equal(install.includes('sed -e "s#__APP__'), false);
  assert.equal(/cp\b.*config\.example\.json/.test(install), false);
  assert.match(install, /"allowedHosts": \["localhost", "127.0.0.1"\]/);
  assert.match(install, /example\\.com/);
  const updater = readFileSync(updateSh, "utf8");
  assert.equal(/cp\b.*config\.example\.json/.test(updater), false);
  assert.match(updater, /"allowedHosts": \["localhost", "127.0.0.1"\]/);
  const compiled = spawnSync("python3", ["-m", "py_compile", renderPy], { encoding: "utf8" });
  assert.equal(compiled.status, 0, compiled.stderr);
});

test("--help and unknown arguments", () => {
  const help = spawnSync("bash", [updateSh, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--install-agent/);
  assert.match(help.stdout, /--check/);
  const { home, bin } = makeHome();
  const unknown = run(bin, ["--nope"], { HOME: home });
  assert.equal(unknown.status, 1);
  assert.match(unknown.output, /unknown argument/);
});

test("--install-agent writes the hourly job without calling npm", () => {
  const { home, bin, app } = makeHome();
  const result = run(bin, ["--install-agent"], { HOME: home, FLIGHTY_MCP_APP: app });
  assert.equal(result.status, 0, result.output);
  assert.equal(readFileSync(join(home, "npm.log"), "utf8"), "");
  assert.equal(existsSync(join(home, ".flighty-mcp", "update.sh")), true);
  const plist = readPlist(join(home, "Library", "LaunchAgents", "io.odell.flighty-mcp-update.plist"));
  assert.equal(plist.Label, "io.odell.flighty-mcp-update");
  assert.equal(plist.StartInterval, 3600);
  assert.equal(plist.ProgramArguments?.[1], join(home, ".flighty-mcp", "update.sh"));
  assert.equal(plist.EnvironmentVariables?.FLIGHTY_MCP_APP, app);
  const log = readFileSync(join(home, "launchctl.log"), "utf8");
  assert.match(log, /bootstrap gui\/\d+ /);
  assert.match(log, /io\.odell\.flighty-mcp-update/);
  assert.equal(log.includes("io.odell.flighty-mcp.plist"), false);
});

test("check, registry failure, and refusing a downgrade do not touch the app", () => {
  const { home, bin, app } = makeHome();
  seedApp(app, "1.2.3");
  const same = run(bin, ["--check"], { HOME: home, FLIGHTY_MCP_APP: app, REMOTE_VERSION: "1.2.3" });
  assert.equal(same.status, 0, same.output);
  assert.match(same.output, /already at 1\.2\.3/);
  assert.deepEqual(npmLines(home), ["view @austinodell/flighty-mcp version --json --loglevel=error --registry https://npm.pkg.github.com"]);

  writeFileSync(join(home, "npm.log"), "");
  const newer = run(bin, ["--check"], { HOME: home, FLIGHTY_MCP_APP: app, REMOTE_VERSION: "1.3.0" });
  assert.equal(newer.status, 10, newer.output);
  assert.match(newer.output, /update available/);
  assert.equal(readFileSync(join(app, "marker"), "utf8"), "OLD\n");

  writeFileSync(join(home, "npm.log"), "");
  const missing = run(bin, [], { HOME: home, FLIGHTY_MCP_APP: app, NPM_VIEW_FAIL: "1" });
  assert.equal(missing.status, 1, missing.output);
  assert.match(missing.output, /read:packages/);
  assert.equal(readFileSync(join(app, "marker"), "utf8"), "OLD\n");
  assert.equal(npmLines(home).some((line) => line.startsWith("pack ")), false);
  assert.equal(readFileSync(join(home, "launchctl.log"), "utf8"), "");

  writeFileSync(join(home, "npm.log"), "");
  const older = run(bin, ["--force"], { HOME: home, FLIGHTY_MCP_APP: app, REMOTE_VERSION: "1.0.0" });
  assert.equal(older.status, 0, older.output);
  assert.match(older.output, /not downgrading/);
  assert.equal(readFileSync(join(app, "marker"), "utf8"), "OLD\n");
  assert.equal(readFileSync(join(home, "launchctl.log"), "utf8"), "");
});

test("installs a newer package, keeps Access, and does not rewrite config", () => {
  const { home, bin, app } = makeHome();
  seedApp(app, "1.0.0");
  const plistPath = seedPlist(home);
  const configPath = seedConfig(home);
  const before = readFileSync(configPath);
  const result = run(bin, [], { HOME: home, FLIGHTY_MCP_APP: app, REMOTE_VERSION: "1.2.3" });
  assert.equal(result.status, 0, result.output);
  assert.equal(result.output.includes(SECRET), false);
  assert.match(result.output, /verified better-sqlite3/);
  assert.match(result.output, /updated /);
  assert.equal(readFileSync(configPath).equals(before), true);
  assert.equal(Math.floor(statSync(configPath).mtimeMs / 1000), Math.floor(Date.parse("2020-01-01T00:00:00Z") / 1000));
  assert.equal(readFileSync(join(app, "package.json"), "utf8").includes('"version":"1.2.3"'), true);
  assert.equal(existsSync(join(app, "dist", "index.js")), true);
  assert.equal(existsSync(join(app, "node_modules", "better-sqlite3", "package.json")), true);
  assert.equal(existsSync(join(app, "marker")), false);
  assert.equal(readFileSync(join(`${app}.previous`, "marker"), "utf8"), "OLD\n");
  const plist = readPlist(plistPath);
  assert.equal(plist.OLDPLIST, undefined);
  assert.equal(plist.EnvironmentVariables?.FLIGHTY_MCP_PORT, "8712");
  assert.equal(plist.EnvironmentVariables?.CF_ACCESS_AUD, SECRET);
  assert.equal(plist.EnvironmentVariables?.CF_ACCESS_TEAM_DOMAIN, "example.cloudflareaccess.com");
  assert.equal(plist.EnvironmentVariables?.FLIGHTY_MCP_EXTRA, "/tmp/flighty-extra.log");
  assert.equal(plist.EnvironmentVariables?.BLANK, undefined);
  assert.equal(plist.WorkingDirectory, app);
  const launch = readFileSync(join(home, "launchctl.log"), "utf8");
  const boot = launch.indexOf("bootout ");
  const strap = launch.indexOf("bootstrap ");
  assert.ok(boot >= 0 && strap > boot);
  assert.equal(npmLines(home).some((line) => line.startsWith("ci ")), true);
  assert.equal(npmLines(home).some((line) => line.startsWith("rebuild ")), false);
  assert.equal(readFileSync(join(home, ".flighty-mcp", "update.sh"), "utf8"), readFileSync(updateSh, "utf8"));
});

test("rebuilds better-sqlite3 when the first load fails", () => {
  const { home, bin, app } = makeHome();
  seedApp(app, "1.0.0");
  const result = run(bin, [], { HOME: home, FLIGHTY_MCP_APP: app, REQUIRE_REBUILD: "1" });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /rebuilt and verified better-sqlite3/);
  assert.equal(existsSync(join(app, "node_modules", "better-sqlite3", ".rebuilt")), true);
  assert.equal(npmLines(home).some((line) => line.startsWith("rebuild ")), true);
});

test("uses npm install when the tarball has no lockfile", () => {
  const { home, bin, app } = makeHome();
  const result = run(bin, [], { HOME: home, FLIGHTY_MCP_APP: app, PACK_NO_LOCK: "1" });
  assert.equal(result.status, 0, result.output);
  assert.equal(npmLines(home).some((line) => line.startsWith("install ")), true);
  assert.equal(npmLines(home).some((line) => line.startsWith("ci ")), false);
  const config = join(home, ".flighty-mcp", "config.json");
  assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), {
    allowedHosts: ["localhost", "127.0.0.1"],
  });
  assert.equal(readFileSync(config, "utf8").includes("example.com"), false);
  assert.equal(statSync(config).mode & 0o777, 0o600);
  assert.equal(existsSync(join(app, "package.json")), true);
});

test("refuses to start when the live config still contains example.com", () => {
  const { home, bin, app } = makeHome();
  seedApp(app, "1.0.0");
  const dir = join(home, ".flighty-mcp");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "config.json"),
    '{"allowedHosts":["flighty-mcp-origin.example.com"],"clients":[{"name":"austin","email":"austin@example.com"}]}\n',
  );
  const result = run(bin, [], { HOME: home, FLIGHTY_MCP_APP: app, REMOTE_VERSION: "1.2.3" });
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /refusing to start/);
  assert.match(result.output, /example\.com/);
  assert.equal(readFileSync(join(app, "package.json"), "utf8").includes('"version":"1.2.3"'), true);
  assert.equal(readFileSync(join(`${app}.previous`, "marker"), "utf8"), "OLD\n");
  const launch = readFileSync(join(home, "launchctl.log"), "utf8");
  assert.match(launch, /bootout /);
  assert.equal(launch.includes("bootstrap "), false);
});

test("a failed dependency install does not replace the running tree", () => {
  const { home, bin, app } = makeHome();
  seedApp(app, "1.0.0");
  const result = run(bin, [], { HOME: home, FLIGHTY_MCP_APP: app, NPM_CI_FAIL: "1" });
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /running service was not changed/);
  assert.equal(readFileSync(join(app, "marker"), "utf8"), "OLD\n");
  assert.equal(readFileSync(join(home, "launchctl.log"), "utf8"), "");
});

test("health failure rolls back the previous install and plist", () => {
  const { home, bin, app } = makeHome();
  seedApp(app, "1.0.0");
  const plistPath = seedPlist(home);
  const configPath = seedConfig(home);
  const before = readFileSync(configPath);
  const result = run(bin, [], {
    HOME: home,
    FLIGHTY_MCP_APP: app,
    CURL_FAILS: "2",
    FLIGHTY_MCP_HEALTH_TRIES: "2",
    FLIGHTY_MCP_HEALTH_SLEEP: "0",
  });
  assert.equal(result.status, 1, result.output);
  assert.equal(result.output.includes(SECRET), false);
  assert.match(result.output, /previous version is healthy again/);
  assert.equal(readFileSync(join(app, "marker"), "utf8"), "OLD\n");
  assert.equal(readFileSync(join(app, "package.json"), "utf8").includes('"version":"1.0.0"'), true);
  assert.equal(readFileSync(join(`${app}.failed`, "package.json"), "utf8").includes('"version":"1.2.3"'), true);
  assert.equal(readFileSync(configPath).equals(before), true);
  const plist = readPlist(plistPath);
  assert.equal(plist.OLDPLIST, true);
  assert.equal(plist.EnvironmentVariables?.CF_ACCESS_AUD, SECRET);
  assert.equal(plist.EnvironmentVariables?.FLIGHTY_MCP_PORT, "9999");
});
