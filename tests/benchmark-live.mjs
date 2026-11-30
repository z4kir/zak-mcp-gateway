/**
 * Live-model benchmark: the same prompt through a real agent (Claude Code, headless) once per
 * setup, with the usage numbers Claude Code itself reports. This measures agent behaviour
 * (guessed arguments, failed calls, retries), which a scripted replay cannot.
 *
 *   node tests/benchmark-live.mjs --setups <setups.json> [--runs 2] [--out <dir>]
 *
 * setups.json:
 *   {
 *     "prompt": "the task, the same for every setup",
 *     "cwd": "C:/some/neutral/folder",          // where claude runs (no project rules file)
 *     "resetDir": "C:/some/neutral/folder/work", // optional: emptied before each run
 *     "claudeConfigDir": "C:/temp/claude-home",  // optional: a clean profile (CLAUDE_CONFIG_DIR)
 *     "model": "sonnet",                         // optional
 *     "maxTurns": 80,                            // optional
 *     "setups": [
 *       { "name": "direct",  "mcpConfig": "direct.mcp.json",  "allowedTools": ["mcp__github", "mcp__filesystem"] },
 *       { "name": "gateway", "mcpConfig": "gateway.mcp.json", "allowedTools": ["mcp__zak-gateway"] }
 *     ]
 *   }
 * Relative paths resolve against the setups file. The claude binary: $CLAUDE_BIN, else the
 * npm global install, else "claude" on PATH.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync, execSync } from "node:child_process";

const arg = name => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const setupsFile = arg("--setups");
if (!setupsFile) {
  console.error("Usage: node tests/benchmark-live.mjs --setups <setups.json> [--runs N] [--out <dir>]");
  process.exit(1);
}
const base = path.dirname(path.resolve(setupsFile));
const spec = JSON.parse(fs.readFileSync(setupsFile, "utf-8"));
const runs = Number(arg("--runs") ?? 1);
const outDir = path.resolve(arg("--out") ?? ".zak-gateway/benchmark-live");
fs.mkdirSync(outDir, { recursive: true });
const abs = p => (p ? path.resolve(base, p) : undefined);

function claudeBin() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  try {
    const root = execSync("npm root -g", { encoding: "utf-8" }).trim();
    const exe = path.join(root, "@anthropic-ai", "claude-code", "bin", process.platform === "win32" ? "claude.exe" : "claude");
    if (fs.existsSync(exe)) return exe;
  } catch {
    // fall through
  }
  return "claude";
}

/** Metrics from a `claude -p --output-format stream-json --verbose` transcript. */
export function parseStream(text) {
  let result;
  let init;
  let toolCalls = 0;
  let failedCalls = 0;
  const failures = [];
  const toolNames = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "system" && e.subtype === "init") init = e;
    if (e.type === "assistant") {
      for (const c of e.message?.content ?? []) {
        if (c.type !== "tool_use") continue;
        toolCalls++;
        toolNames.set(c.id, c.name === "mcp__zak-gateway__mcp_call_tool" ? `call ${c.input?.tool_name ?? "?"}` : c.name);
      }
    }
    if (e.type === "user") {
      for (const c of e.message?.content ?? []) {
        if (c.type !== "tool_result" || !c.is_error) continue;
        failedCalls++;
        const body = Array.isArray(c.content) ? c.content.map(x => x.text ?? "").join(" ") : String(c.content ?? "");
        failures.push(`${toolNames.get(c.tool_use_id) ?? "?"}: ${body.replace(/\s+/g, " ").slice(0, 140)}`);
      }
    }
    if (e.type === "result") result = e;
  }
  const u = result?.usage ?? {};
  const cacheRead = u.cache_read_input_tokens ?? 0;
  const cacheWrite = u.cache_creation_input_tokens ?? 0;
  return {
    ok: !!result && !result.is_error,
    mcpServers: (init?.mcp_servers ?? []).map(s => `${s.name}:${s.status}`),
    inputTokens: (u.input_tokens ?? 0) + cacheRead + cacheWrite,
    cacheRead,
    cacheWrite,
    outputTokens: u.output_tokens ?? 0,
    requests: result?.num_turns ?? 0,
    toolCalls,
    failedCalls,
    costUsd: result?.total_cost_usd ?? 0,
    seconds: Math.round((result?.duration_ms ?? 0) / 1000),
    answer: String(result?.result ?? "").slice(0, 400),
    failures
  };
}

function runOnce(setup, i) {
  if (spec.resetDir) {
    fs.rmSync(abs(spec.resetDir), { recursive: true, force: true });
    fs.mkdirSync(abs(spec.resetDir), { recursive: true });
  }
  const args = [
    "-p",
    "--mcp-config", abs(setup.mcpConfig),
    "--strict-mcp-config",
    "--allowedTools", ...setup.allowedTools,
    "--max-turns", String(spec.maxTurns ?? 80),
    "--output-format", "stream-json",
    "--verbose",
    ...(spec.model ? ["--model", spec.model] : [])
  ];
  const env = { ...process.env, ...(spec.claudeConfigDir ? { CLAUDE_CONFIG_DIR: abs(spec.claudeConfigDir) } : {}) };
  const started = Date.now();
  const out = spawnSync(claudeBin(), args, { cwd: abs(spec.cwd) ?? process.cwd(), env, input: spec.prompt, encoding: "utf-8", maxBuffer: 256 * 1024 * 1024, timeout: (spec.timeoutMinutes ?? 30) * 60_000 });
  const raw = `${out.stdout ?? ""}`;
  fs.writeFileSync(path.join(outDir, `${setup.name}-run${i + 1}.jsonl`), raw);
  const m = parseStream(raw);
  if (!m.seconds) m.seconds = Math.round((Date.now() - started) / 1000);
  if (out.error) m.error = out.error.message;
  return m;
}

const all = [];
for (const setup of spec.setups) {
  for (let i = 0; i < runs; i++) {
    process.stdout.write(`${setup.name} run ${i + 1}/${runs} ... `);
    const m = runOnce(setup, i);
    all.push({ setup: setup.name, run: i + 1, ...m });
    console.log(`${m.ok ? "done" : "FAILED"}: ${m.requests} requests, ${m.toolCalls} tool calls (${m.failedCalls} failed), ${m.inputTokens} input tokens, $${m.costUsd.toFixed(2)}`);
  }
}

// Averages per setup, and the ratio to the first setup.
const avg = (rows, k) => rows.reduce((s, r) => s + r[k], 0) / rows.length;
const keys = ["inputTokens", "cacheRead", "cacheWrite", "outputTokens", "requests", "toolCalls", "failedCalls", "costUsd", "seconds"];
const summary = spec.setups.map(s => {
  const rows = all.filter(r => r.setup === s.name);
  return { setup: s.name, runs: rows.length, ...Object.fromEntries(keys.map(k => [k, avg(rows, k)])) };
});
const ref = summary[0];
console.log(`\n${"setup".padEnd(14)} ${"input tok".padStart(10)} ${"output".padStart(7)} ${"requests".padStart(8)} ${"calls".padStart(6)} ${"failed".padStart(6)} ${"cost $".padStart(7)} ${"time s".padStart(6)}  vs ${ref.setup}`);
for (const s of summary) {
  const ratio = ref.inputTokens ? (s.inputTokens / ref.inputTokens).toFixed(2) : "-";
  console.log(
    `${s.setup.padEnd(14)} ${Math.round(s.inputTokens).toLocaleString("en-US").padStart(10)} ${Math.round(s.outputTokens).toString().padStart(7)} ` +
      `${s.requests.toFixed(1).padStart(8)} ${s.toolCalls.toFixed(1).padStart(6)} ${s.failedCalls.toFixed(1).padStart(6)} ` +
      `${s.costUsd.toFixed(2).padStart(7)} ${Math.round(s.seconds).toString().padStart(6)}  ${ratio}×`
  );
}
fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify({ date: new Date().toISOString(), prompt: spec.prompt, runs, summary, all }, null, 2));
console.log(`\nTranscripts and summary.json in ${outDir}`);
