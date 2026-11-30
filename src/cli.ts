#!/usr/bin/env node
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { loadConfig } from "./config/loader.js";
import { GatewayServer, formatStatusTable, resolveStatusFile } from "./server/gateway-server.js";
import { CallRecord, SessionRecord, StatsRecord } from "./stats/token-stats.js";
import { suggestWorkflows } from "./stats/suggestions.js";

const USAGE = `zak-mcp-gateway [--config <servers.json>] [--passthrough]
zak-mcp-gateway init [--config <servers.json>] [--force]
zak-mcp-gateway check [--config <servers.json>]
zak-mcp-gateway status [--config <servers.json>] [--line]
zak-mcp-gateway report [--config <servers.json> | --log <stats.jsonl>] [--session <id>]
zak-mcp-gateway --version | --help

  --config        config file (default: ./config/servers.json)
  --passthrough   expose every downstream tool raw (baseline for A/B measurement)
  init            write a starter config and print how to connect your agent
  check           start every server once, print what connected, then exit (code 1 if one failed)
  status          show the running gateway's servers from its status file (--line: one line, for status bars)
  report          summarize token savings from the stats log`;

/** GitHub MCP noise keys and default fields; the same as in config/servers.example.json. */
const GITHUB_DROP_KEYS = [
  "url", "permissions", "reactions", "performed_via_github_app", "author_association",
  "site_admin", "user_view_type", "verification", "sub_issues_summary"
];
const GITHUB_PROJECTIONS = {
  list_commits: ["sha", "commit.message", "commit.author.name", "commit.author.date", "html_url"],
  list_issues: [
    "number", "title", "state", "user.login", "labels.name", "comments",
    "created_at", "updated_at", "html_url", "pull_request.html_url"
  ]
};

/** Package folder (dist/..): the same from a git clone and from node_modules. */
const PACKAGE_ROOT = path.resolve(__dirname, "..");

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function packageVersion(): Promise<string> {
  const pkg = JSON.parse(await fs.readFile(path.join(PACKAGE_ROOT, "package.json"), "utf-8")) as { version: string };
  return pkg.version;
}

const toSlashes = (p: string) => p.split(path.sep).join("/");

/** Write a minimal working config into the user's project and print how to register the gateway. */
async function init(args: string[]): Promise<void> {
  const relTarget = flag(args, "--config") ?? path.join("config", "servers.json");
  const target = path.resolve(process.cwd(), relTarget);
  const exists = await fs.access(target).then(() => true, () => false);
  if (exists && !args.includes("--force")) {
    throw new Error(`${target} already exists; pass --force to overwrite it.`);
  }

  // Relative paths in the config resolve against its folder; keep the stats log in <project>/.zak-gateway/.
  const statsLog = toSlashes(path.relative(path.dirname(target), path.join(process.cwd(), ".zak-gateway", "stats.jsonl")));
  const starter = {
    gateway: { stats: { enabled: true, logFile: statsLog } },
    mcpServers: {
      github: {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        env: { GITHUB_PERSONAL_ACCESS_TOKEN: "${GITHUB_PERSONAL_ACCESS_TOKEN}" },
        dropKeys: GITHUB_DROP_KEYS,
        projections: GITHUB_PROJECTIONS
      }
    }
  };
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, JSON.stringify(starter, null, 2) + "\n", "utf-8");

  // Native Windows hosts cannot spawn npx directly; it needs the cmd /c wrapper.
  const npxArgs = ["-y", "zak-mcp-gateway", "--config", toSlashes(target)];
  const entry = process.platform === "win32" ? { command: "cmd", args: ["/c", "npx", ...npxArgs] } : { command: "npx", args: npxArgs };
  const snippet = [
    `{`,
    `  "mcpServers": {`,
    `    "zak-gateway": {`,
    `      "command": ${JSON.stringify(entry.command)},`,
    `      "args": [${entry.args.map(a => JSON.stringify(a)).join(", ")}]`,
    `    }`,
    `  }`,
    `}`
  ].map(line => `     ${line}`).join("\n");

  console.log(`Created ${target} with one example server (GitHub).

Next:
  1. Add your MCP servers under "mcpServers" (same shape as in any MCP client config).
     Full reference with every option: ${toSlashes(path.join(PACKAGE_ROOT, "config", "servers.example.json"))}
     Keep secrets out of the file: write "\${MY_TOKEN}" and set MY_TOKEN in the environment.
  2. Register only the gateway with your agent (.mcp.json for Claude Code, claude_desktop_config.json,
     .cursor/mcp.json, ...) and remove the direct entries for the servers it now fronts:
${snippet}
  3. Check that every server starts: npx zak-mcp-gateway check --config ${toSlashes(relTarget)}
  4. Add .zak-gateway/ to .gitignore (local token-savings log).
     See the savings later with: npx zak-mcp-gateway report --config ${toSlashes(relTarget)}`);
}

async function serve(args: string[]): Promise<void> {
  const config = await loadConfig(flag(args, "--config"));
  const server = new GatewayServer(config, { passthrough: args.includes("--passthrough") });

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await server.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // The agent closes stdin when it disconnects. Listen before starting: stdin can end while the
  // downstream servers are still starting, and a missed event would leave the gateway running.
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);

  await server.start();
  if (process.stdin.readableEnded || process.stdin.destroyed) await shutdown();
}

/** Start every server once (no time limit), print what connected, exit 1 if any failed. */
async function check(args: string[]): Promise<void> {
  const configPath = flag(args, "--config");
  const config = await loadConfig(configPath);
  config.gateway.startupWaitMs = 0; // wait for every server, however slow
  config.gateway.stats.enabled = false; // a check is not an agent session
  config.gateway.status.file = false; // and must not overwrite a running gateway's status file
  const gateway = new GatewayServer(config);
  const started = Date.now();
  await gateway.initialize();
  await gateway.whenDownstreamReady();
  const status = gateway.pool.serverStatus();
  const failed = status.filter(s => s.state !== "ok");
  const width = Math.max(6, ...status.map(s => s.serverId.length));

  console.log(`Config: ${path.resolve(process.cwd(), configPath ?? path.join("config", "servers.json"))}`);
  if (status.length === 0) console.log("  (no servers configured)");
  for (const s of status) {
    const label = config.mcpServers[s.serverId]?.label;
    const result = s.state === "ok" ? `ok, ${s.tools} tools` : `FAILED: ${s.error ?? s.state}`;
    console.log(`  ${s.serverId.padEnd(width)}  ${result}${label ? `  [${label}]` : ""}`);
  }
  const t = gateway.schemaTokens();
  console.log(`Tool definitions per model request: up to ~${t.direct} tokens direct vs ~${t.gateway} via the gateway (${t.tools} tools)`);
  console.log("  The direct figure is a maximum: hosts that load MCP tools on demand (Claude Code) send far less, so there the saving comes mostly from smaller results.");
  console.log(`Finished in ${((Date.now() - started) / 1000).toFixed(1)} s. ` +
    (failed.length ? `${failed.length} of ${status.length} failed.` : "Every server connected."));
  await gateway.close().catch(() => undefined);
  process.exit(failed.length ? 1 : 0);
}

interface StatusFile {
  version?: string;
  pid?: number;
  updated?: string;
  servers?: Array<{ id: string; state: string; tools?: number; label?: string | null; readOnly?: boolean; confirmWrites?: boolean; protected?: boolean; error?: string | null }>;
}

/** Print the running gateway's server states from its status file (no servers are started). */
async function status(args: string[]): Promise<void> {
  const config = await loadConfig(flag(args, "--config"));
  const file = resolveStatusFile(config);
  const oneLine = args.includes("--line");
  if (!file) {
    console.log(oneLine ? "MCP status file off" : "The status file is turned off (gateway.status.file is false).");
    return;
  }
  const text = await fs.readFile(file, "utf-8").catch(() => undefined);
  if (!text) {
    console.log(oneLine ? "MCP gateway: no status yet" : `No status file at ${file}. A running gateway (0.5.0 or newer) writes it.`);
    if (!oneLine) process.exitCode = 1;
    return;
  }
  const s = JSON.parse(text) as StatusFile;
  const running = typeof s.pid === "number" && isRunning(s.pid);
  const servers = s.servers ?? [];
  if (oneLine) {
    const marks = servers.map(x => `${x.id} ${x.state === "ok" ? "✓" : x.state === "starting" ? "…" : "✗"}`).join("  ");
    console.log(running ? `MCP ${marks}` : `MCP gateway not running (last: ${marks})`);
    return;
  }
  const age = s.updated ? Math.round((Date.now() - Date.parse(s.updated)) / 1000) : undefined;
  console.log(`Gateway ${s.version ?? ""} pid ${s.pid ?? "?"}: ${running ? "running" : "not running"}${age !== undefined ? `, updated ${age} s ago` : ""}`);
  console.log(
    formatStatusTable(
      servers.map(x => ({
        serverId: x.id,
        state: x.state,
        tools: x.tools,
        error: x.error ?? undefined,
        label: x.label ?? undefined,
        readOnly: !!x.readOnly,
        confirmWrites: !!x.confirmWrites,
        protected: !!x.protected
      }))
    )
  );
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function report(args: string[]): Promise<void> {
  let logPath = flag(args, "--log");
  if (!logPath) {
    const config = await loadConfig(flag(args, "--config"));
    logPath = path.resolve(config.configDir, config.gateway.stats.logFile);
  }
  const text = await fs.readFile(logPath, "utf-8").catch(() => "");
  const records = text.split("\n").filter(Boolean).map(l => JSON.parse(l) as StatsRecord);
  const onlySession = flag(args, "--session");
  const sessions = records.filter((r): r is SessionRecord => r.type === "session" && (!onlySession || r.session === onlySession));
  const calls = records.filter((r): r is CallRecord => r.type === "call" && (!onlySession || r.session === onlySession));

  if (records.length === 0) {
    console.log(`No stats yet in ${logPath}`);
    return;
  }

  const sum = (xs: CallRecord[], k: "rawTokens" | "sentTokens") => xs.reduce((s, c) => s + c[k], 0);
  const pct = (saved: number, base: number) => (base ? `${((saved / base) * 100).toFixed(1)}%` : "-");

  console.log(`Stats log: ${logPath}`);
  console.log(`Sessions: ${sessions.length}   Calls: ${calls.length}   Cache hits: ${calls.filter(c => c.cacheHit).length}   Blocked/errors: ${calls.filter(c => c.blocked).length}\n`);

  if (sessions.length) {
    const last = sessions[sessions.length - 1];
    console.log("Tool definitions sent with every model request (latest session):");
    console.log(`  direct MCP: up to ~${last.baselineSchemaTokens} tokens   via gateway: ~${last.gatewaySchemaTokens} tokens   saved: up to ${pct(last.baselineSchemaTokens - last.gatewaySchemaTokens, last.baselineSchemaTokens)}`);
    console.log("  (hosts that load MCP tools on demand, such as Claude Code, send far less than the direct figure)\n");
  }

  const byTool = new Map<string, CallRecord[]>();
  for (const c of calls) {
    const key = `${c.via}:${c.tool}`;
    if (!byTool.has(key)) byTool.set(key, []);
    byTool.get(key)!.push(c);
  }
  console.log("Results returned to the model:");
  console.log(`  ${"via:tool".padEnd(48)} ${"calls".padStart(5)} ${"raw".padStart(9)} ${"sent".padStart(9)} ${"saved".padStart(7)}`);
  for (const [key, cs] of [...byTool].sort((a, b) => sum(b[1], "rawTokens") - sum(a[1], "rawTokens"))) {
    const raw = sum(cs, "rawTokens");
    const sent = sum(cs, "sentTokens");
    console.log(`  ${key.slice(0, 48).padEnd(48)} ${String(cs.length).padStart(5)} ${String(raw).padStart(9)} ${String(sent).padStart(9)} ${pct(raw - sent, raw).padStart(7)}`);
  }
  const raw = sum(calls, "rawTokens");
  const sent = sum(calls, "sentTokens");
  console.log(`\n  TOTAL raw ~${raw} tokens, sent ~${sent} tokens, saved ${pct(raw - sent, raw)} (search/get_result overhead included in "sent")`);

  // Turns and overhead: every tool call is one more model request that re-sends the history.
  const byVia = new Map<string, CallRecord[]>();
  for (const c of calls) {
    if (!byVia.has(c.via)) byVia.set(c.via, []);
    byVia.get(c.via)!.push(c);
  }
  console.log("\nTurns by kind (each is one model request):");
  for (const [via, cs] of [...byVia].sort((a, b) => b[1].length - a[1].length)) {
    console.log(`  ${via.padEnd(12)} ${String(cs.length).padStart(5)} calls  ${String(sum(cs, "sentTokens")).padStart(8)} tokens sent`);
  }

  // Calls that did no work: each one is a model request, and its reply stays in the history.
  const failed = calls.filter(c => c.blocked && c.blocked !== "confirm" && c.blocked !== "signature_first");
  const prompted = calls.filter(c => c.blocked === "confirm" || c.blocked === "signature_first");
  console.log(`\nFailed calls: ${failed.length} of ${calls.length} (${pct(failed.length, calls.length)})`);
  if (failed.length) {
    const byKind = new Map<string, number>();
    for (const c of failed) byKind.set(c.blocked!, (byKind.get(c.blocked!) ?? 0) + 1);
    const labels: Record<string, string> = {
      invalid_args: "wrong or missing arguments",
      unknown_tool: "unknown tool name",
      downstream: "error from the server",
      policy: "blocked by the safety policy",
      budget: "session budget used up",
      ref: "bad $ref",
      error: "other"
    };
    for (const [kind, n] of [...byKind].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${(labels[kind] ?? kind).padEnd(30)} ${String(n).padStart(5)}`);
    }
    // A retry: the same tool called again right after it failed.
    let retries = 0;
    for (let i = 1; i < calls.length; i++) {
      if (calls[i - 1].blocked && calls[i - 1].blocked !== "confirm" && calls[i].tool === calls[i - 1].tool) retries++;
    }
    const top = [...failed.reduce((m, c) => m.set(c.tool, (m.get(c.tool) ?? 0) + 1), new Map<string, number>())]
      .sort((a, b) => b[1] - a[1]).slice(0, 5).map(([tool, n]) => `${tool} ×${n}`);
    console.log(`  retries of the same tool right after a failure: ${retries}`);
    console.log(`  most failing: ${top.join(", ")}`);
    console.log(`  tokens of failure replies (stay in the history): ~${sum(failed, "sentTokens")}`);
  }
  if (prompted.length) {
    console.log(`Gateway questions (not failures): ${prompted.filter(c => c.blocked === "confirm").length} write confirmations, ${prompted.filter(c => c.blocked === "signature_first").length} signatures shown before a first call`);
  }

  // Learned default fields: what agents keep asking for from stored results, per tool.
  const asked = new Map<string, Map<string, number>>();
  for (const c of calls) {
    if (c.via !== "get_result" || !c.fieldsUsed?.length) continue;
    if (!asked.has(c.tool)) asked.set(c.tool, new Map());
    for (const f of c.fieldsUsed) asked.get(c.tool)!.set(f, (asked.get(c.tool)!.get(f) ?? 0) + 1);
  }
  const suggestions = [...asked]
    .map(([tool, fields]) => [tool, [...fields].filter(([, n]) => n >= 2).map(([f]) => f)] as const)
    .filter(([, fields]) => fields.length > 0);
  if (suggestions.length) {
    console.log("\nSuggested default fields (asked for 2+ times; copy into the server's \"projections\" if they fit):");
    for (const [tool, fields] of suggestions) {
      const [server, name] = tool.split("__");
      console.log(`  ${server}.projections.${name}: ${JSON.stringify(fields)}`);
    }
  }

  const flows = suggestWorkflows(calls);
  if (flows.length) {
    console.log("\nSuggested workflows (the same call sequence seen 2+ times; fill in the arguments, review, then add to gateway.workflows):");
    for (const f of flows) {
      console.log(`  seen ${f.count}×: ${f.steps.map(s => (s.repeat > 1 ? `${s.tool} ×${s.repeat}` : s.tool)).join(" → ")}`);
      console.log(`  ${JSON.stringify(f.skeleton)}`);
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return;
  }
  if (args.includes("--version") || args.includes("-v")) {
    console.log(await packageVersion());
    return;
  }
  if (args[0] === "init") return init(args.slice(1));
  if (args[0] === "check") return check(args.slice(1));
  if (args[0] === "status") return status(args.slice(1));
  if (args[0] === "report") return report(args.slice(1));
  return serve(args);
}

main().catch(err => {
  console.error("[zak-gateway] fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
