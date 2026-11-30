<div align="center">

# ZAK MCP Gateway

**A token-optimized gateway for the Model Context Protocol (TO-MCP)**

One MCP server for your agent, every MCP server behind it, at a fraction of the tokens.

[![npm](https://img.shields.io/npm/v/zak-mcp-gateway?color=cb3837&logo=npm)](https://www.npmjs.com/package/zak-mcp-gateway)
![node](https://img.shields.io/badge/node-%E2%89%A520-339933?logo=node.js&logoColor=white)
![typescript](https://img.shields.io/badge/TypeScript-5.x-3178c6?logo=typescript&logoColor=white)
![mcp sdk](https://img.shields.io/badge/MCP%20SDK-1.32-6b4bc4)
![tests](https://img.shields.io/badge/tests-94%20passing-2ea44f)
![license](https://img.shields.io/badge/license-MIT-lightgrey)

```bash
npm install --save-dev zak-mcp-gateway && npx zak-mcp-gateway init
```

[Why](#-why) · [Results](#-measured-results) · [How it works](#-how-it-works) · [Install & quick start](#-quick-start) · [Configuration](#%EF%B8%8F-configuration) · [Testing](#-testing--benchmarks) · [Docs](#-documentation)

</div>

---

## 💡 Why

When an AI agent connects to MCP servers, it pays for tokens in two places:

| | Problem | Example (GitHub MCP server) |
|---|---|---|
| **Before the call** | Every tool's full JSON schema is sent with *every* model request, even if only one tool is used. | 26 tools = **3,600 tokens** per request |
| **After the call** | Tools return huge raw JSON: avatars, API links, IDs, pretty-printing. All of it stays in the conversation. | 10 commits = **18,337 tokens** |

The ZAK gateway sits between the agent and your MCP servers and cuts tokens in **both directions**, without changing the agent or the servers.

> **Analogy:** without the gateway, asking a hotel desk for a taxi gets you the manual for every hotel service, then the driver's full employment file. The gateway is a good concierge: a one-page directory, a short answer, and the full file kept in the back office in case you need it.

## 📊 Measured results

**GitHub MCP server** (public repo `modelcontextprotocol/servers`, 26 tools, o200k tokenizer, 9 read-only tasks, same calls in every setup). Reproduce with `npm run bench:compare -- <older dist dir>`.

| Metric | No gateway | v0.3 | **v0.4 tuned** |
|---|---:|---:|---:|
| Tool definitions per model request | 3,600 | 541 | 641 |
| Whole agent run, input tokens | 1,822,172 | 75,586 – 101,171 | **58,715** – 80,603 |
| Model requests | 12 | 13 – 18 | **11** – 16 |
| Saved vs no gateway | – | 95.9% | **96.8%** |

Ranges: low = the agent calls tools by name, high = it searches before every new tool. The realistic comparison is **v0.3 searching (101,171) vs v0.4 with pinned signatures, no search needed (58,715): −42%**. "Tuned" = pinned signatures, `groups` catalog, slim meta-tools, one-line search, and one workflow; with default settings v0.4 measures exactly like v0.3.

**Your company lean server** (measured by you on gateway v0.3, every write checked in the database):

| Task | Lean alone | Lean + its batch tool | Gateway v0.3 → lean |
|---|---:|---:|---:|
| Light: read and inspect | 98,493 | – | **41,054** (−58%) |
| Heavy: build and verify | 261,990 | 201,090 | **102,628** (−49%) |
| Heavy, searches removed (derived) | – | – | **45,346**, which is what v0.4's pinned signatures target |

<details>
<summary><b>Per-task breakdown and honest limits</b></summary>

| Task | No gateway | v0.3 | v0.4 tuned | What made the difference in v0.4 |
|---|---:|---:|---:|---|
| `list_commits` (10) | 18,337 | 876 + 84 search | 876 + 67 search | one-line search reply |
| `list_commits` (30), sha + message | 61,589 | 1,280 | 1,280 | same |
| `list_issues` (20 open) | 37,846 | 909 + 157 search | 909 + 118 search | leaner search |
| `list_pull_requests` (10) | 27,375 | 839 + 223 search | 839 + 120 search | leaner search |
| `search_repositories` (10) | 3,470 | 485 + 144 search | 485 + 71 search | leaner search |
| README | 2,498 | 1,212 + 133 search | 1,212 + 70 search | leaner search |
| `list_commits` again | 18,337 | 876 (cache) | 876 (cache) | same |
| "How many of 30 open issues are PRs?" | 52,148 | 909 + 55 `count` | 909 + 55 `count` | same |
| Repo overview (commits, issues, PRs) | 32,232 · 3 turns | 753 · 3 turns | 808 · **1 turn** | workflow tool |

- Pinned signatures cost ~100 tokens per turn; they pay off only by removing searches. Pin the 10–12 tools used most.
- Workflows help multi-step jobs most; this read-only test has only one (the overview). Build tasks like your heavy task gain more.
- Read-only benchmark: write receipts, batch writes, `$ref`/patch, trimming and skills are covered by tests (65), not by this run.
- With only a handful of small tools the gateway costs more than direct MCP; it pays off with many tools or big results.
- Inside Claude Code, MCP is ~2.6% of all input, so whole-session savings there are small. MCP-heavy agents gain the most.
- The o200k tokenizer stands in for Claude/Gemini. Real-model check so far: one Gemini A/B (20,806 → 2,522 input tokens, −87.9%).

</details>

## 🧠 How it works

```mermaid
flowchart LR
    A["🤖 AI agent<br/>Claude · Cursor · Gemini app"]
    subgraph G["ZAK MCP Gateway"]
        direction TB
        subgraph B["Before the call"]
            B1[Tool index] --> B2[BM25 tool search] --> B3[Short signatures]
            B4[Name + arg repair] --> B5[Safety policy] --> B6[Exact cache]
        end
        subgraph R["After the call"]
            R1[Field projection] --> R2[Noise + null removal] --> R3[TSV tables]
            R4[Smart clipping] --> R5[Handles + preview] --> R6[Injection warning]
        end
        S[(Savings log · token budget)]
    end
    A -- "3 meta-tools<br/>~440 tokens" --> B
    B -- "stdio / HTTP" --> M["GitHub · Filesystem · Postgres · any MCP server"]
    M -- "big raw JSON" --> R
    R -- "small answer" --> A
```

### The life of one request

```mermaid
sequenceDiagram
    participant Agent
    participant Gateway
    participant GitHub as GitHub MCP
    Agent->>Gateway: mcp_search_tools("list recent commits")
    Gateway-->>Agent: github__list_commits({ owner, repo, sha?, page?, perPage? })  (55 tokens)
    Agent->>Gateway: mcp_call_tool(github__list_commits, {owner, repo, per_page: 10})
    Note over Gateway: per_page → perPage · policy ✓ · cache miss
    Gateway->>GitHub: list_commits
    GitHub-->>Gateway: 18,337 tokens of JSON
    Note over Gateway: projection · drop noise · prune nulls · TSV · store as r1
    Gateway-->>Agent: 10-row table + "[r1: full data via mcp_get_result]"  (876 tokens)
    Agent->>Gateway: mcp_get_result({handle: "r1", grep: "fix"})  (only if needed)
```

### Techniques at a glance

| Technique | Where | What it does | Everyday analogy |
|---|---|---|---|
| **Meta-tools** | before | The agent sees `mcp_search_tools`, `mcp_call_tool`, `mcp_get_result` instead of every schema | One concierge desk instead of 40 counters |
| **Tool index** | before | One line per server listing tool names, sent as MCP `instructions` | The lobby directory |
| **BM25 tool search** | before | MiniSearch with fuzzy/prefix matching and synonyms (`PR` → pull request) | Asking a librarian |
| **Short signatures** | before | JSON Schema → one TypeScript-style line; complex `$ref` schemas keep the full minified version | A recipe card, not the cookbook |
| **Name + argument repair** | before | `github::x` → `github__x`, `per_page` → `perPage`, `"5"` → `5`; real errors return the signature | A clerk fixing a misspelled address |
| **Exact-match cache** | before | SHA-256 LRU cache for read tools; any write clears that server's cache | A cafe that remembers your usual order |
| **Safety policy** | before | Read-only modes, allow/deny globs, writes need `confirm: true` | A teller asking for your signature |
| **Field projection** | after | `project_fields` or per-tool defaults; works through lists | A highlighter |
| **Noise + null removal** | after | Drops `*_url`, `node_id`, nulls, empty values | Throwing away junk mail |
| **TSV tables** | after | Lists render as a table when smaller than JSON | A spreadsheet, not a letter per row |
| **Smart clipping** | after | Only when over budget: clips long text, keeps as much of a single document as fits | Reading with a bookmark |
| **Handles + preview** | after | Big results stay in the gateway; page, grep, project, or `raw:true` | A coat-check ticket |
| **Injection warning** | after | Flags "ignore previous instructions"-style text as untrusted data | An "unverified sender" stamp |
| **Savings log + budget** | around | JSONL log, `report` command, `zak://stats`, optional session budget | An electricity meter / prepaid plan |
| **Code mode** *(opt-in)* | around | JS that calls several read tools inside the gateway; only the answer returns | One errand runner, one receipt |
| **Passthrough baseline** | around | `--passthrough` = plain MCP through the same config, for fair A/B tests | Same scale, before and after |
| **Compact search** *(0.3)* | before | Top hit as a full signature, the rest as name + summary (`detail:"full"` for all) | A shortlist, not the whole catalog |
| **Catalog modes + hot signatures** *(0.3)* | before | Index as `names`, `groups` (`{create,get,list}_issue`), `servers` or `off`; most-used tools' signatures from the stats log | The building directory, with the popular shops on top |
| **Server notes, synonyms, default args** *(0.3)* | before | Forward each server's own instructions; per-server vocabulary; inject page size / server-side field selection | Passing on the house rules; knowing the local words |
| **Batch calls** *(0.3)* | before | Several calls in one turn; writes preview first, then run on one confirmation | One trip to the shop with a full list |
| **Safe cache** *(0.3)* | before | Per-tool read/write overrides, `writeIf` by argument, cache groups across servers, TTL, `fresh` | Clearing every copy of the menu when one changes |
| **Per-server distill modes** *(0.3)* | after | `full` / `light` (compact servers: no reshaping, bigger limit) / `off` | Don't re-pack what is already packed |
| **Aggregation + path** *(0.3)* | after | `count`, `group_by`, `distinct`, `sort`, one field in full by path, on stored results | Asking the clerk for the total, not every receipt |
| **Write receipts** *(0.3)* | after | `{ok, id, ...}` instead of the full echo; echo behind a handle | A receipt, not a copy of the whole order |
| **`$ref` + patch** *(0.3)* | around | Pass stored data into another call (even another server), with find/replace edits | Forwarding a parcel without opening it |
| **Rules + skills** *(0.3)* | around | Rules in the instructions, skill index, `mcp_get_skill`, best skill suggested in search | The team handbook, available to every assistant |
| **Elicitation + sampling passthrough** *(0.3)* | around | Downstream servers can ask the user or the model through the gateway | Putting a call through to the right desk |
| **Sandboxed code mode** *(0.3)* | around | Separate process, Node permission model (no fs/child processes), memory cap, hard timeout | A locked workroom with one phone line |
| **Pinned signatures** *(0.4)* | before | Chosen tools always listed with one-line signatures, so writes need no search | Daily numbers on a sticky note |
| **Workflow tools** *(0.4)* | around | A configured multi-step job in one call (`wf__name`): values flow between steps, one confirmation, precise failure report, trimmed output | "The usual, please" |
| **Workflow suggestions** *(0.4)* | around | `npm run report` finds repeated call sequences and prints a workflow skeleton to review | A waiter noticing your usual order |
| **Slim meta-tools, lean search** *(0.4)* | before | Shorter descriptions every turn; one-line search hits; repeated tool inventories dropped | A pocket card instead of a brochure |
| **Name-aware search ranking** *(0.4)* | before | Name matches beat descriptions that repeat a common word; "how many" finds count tools | Finding the shop by its sign |
| **Multi-table replies** *(0.4)* | after | A reply with several lists becomes several small tables | One spreadsheet tab per list |

## 🚀 Quick start

**Requirements:** Node.js 20+ and npm. The gateway is published on npm as [`zak-mcp-gateway`](https://www.npmjs.com/package/zak-mcp-gateway), so any project can use it without cloning this repo. `npx` also downloads the downstream MCP servers on first run.

### 1. Add it to your project

```bash
npm install --save-dev zak-mcp-gateway     # recommended: the version is pinned per project
# or, without installing:     npx -y zak-mcp-gateway --help
# or, as a global command:    npm install -g zak-mcp-gateway
```

### 2. Create the gateway config

```bash
npx zak-mcp-gateway init                   # writes config/servers.json (--config <path> for another place)
```

`init` writes a small working config with one example server (GitHub) and prints the exact agent entry for step 3, with your real paths filled in. It never overwrites an existing file unless you pass `--force`.

Then add your own MCP servers under `mcpServers`, in the same shape as in any MCP client config. Every option is shown in [`config/servers.example.json`](config/servers.example.json), which also ships in the package (`node_modules/zak-mcp-gateway/config/servers.example.json`). Write secrets as `${VAR}` and set them in the environment:

```bash
export GITHUB_PERSONAL_ACCESS_TOKEN=ghp_...   # optional for public repos (PowerShell: $env:GITHUB_PERSONAL_ACCESS_TOKEN="...")
```

Check that every server starts. `check` prints one line per server and exits with code 1 if one failed:

```bash
npx zak-mcp-gateway check --config config/servers.json
```

Add `.zak-gateway/` (the local token-savings log) to your `.gitignore`. A `servers.json` that only holds `${VAR}` references is safe to commit, so your team shares one setup.

### 3. Connect your agent (Claude Code, Claude Desktop, Cursor, Antigravity, ...)

Register **only the gateway**, and remove the entries for the servers it now fronts. For Claude Code that is the project's `.mcp.json`. Claude Desktop, Cursor (`.cursor/mcp.json`) and Antigravity use the same `mcpServers` shape. Antigravity's file is the global `~/.gemini/config/mcp_config.json`, which you open from the agent panel's ⋯ → MCP Servers menu, so give the entry a per-project name there.

```json
{
  "mcpServers": {
    "zak-gateway": {
      "command": "npx",
      "args": ["-y", "zak-mcp-gateway", "--config", "/absolute/path/to/your-project/config/servers.json"]
    }
  }
}
```

| Situation | What to change |
|---|---|
| Native Windows (not WSL) | Start `npx` through cmd: `"command": "cmd", "args": ["/c", "npx", "-y", "zak-mcp-gateway", "--config", "C:/path/to/config/servers.json"]` (`init` prints this form on Windows) |
| You want exactly the version in your `package.json`, with no `npx` lookup | `"command": "node", "args": ["/absolute/path/to/your-project/node_modules/zak-mcp-gateway/dist/cli.js", "--config", "..."]` |
| Secrets | Set them in the host's `"env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "..." }` or in your shell environment, never in `servers.json` |

Use an absolute `--config` path: hosts do not all start servers in your project folder. Relative paths *inside* the config (such as `stats.logFile`) resolve against the config file's folder.

The agent now sees the meta-tools listed in [What the agent sees](#-what-the-agent-sees). See what you saved at any time:

```bash
npx zak-mcp-gateway report --config config/servers.json
```

To upgrade later: `npm install --save-dev zak-mcp-gateway@latest`, then restart the agent's MCP servers.

### Use it as a library

The package also exports the gateway's building blocks, with TypeScript types, for embedding in your own Node app. It works from both `import` and `require`:

```ts
import { loadConfig, GatewayServer } from "zak-mcp-gateway";

const config = await loadConfig("config/servers.json");
const gateway = new GatewayServer(config);
await gateway.start();            // serves MCP over stdio, like the CLI
// or: await gateway.connect(transport) for any other MCP transport
```

The config schema, search index, signature synthesizer, safety policy, distillers and result store are exported too (see [`src/index.ts`](src/index.ts)).

### From source (contributors)

```bash
git clone https://github.com/z4kir/zak-mcp-gateway.git
cd zak-mcp-gateway
npm install
npm run build

cp config/servers.example.json config/servers.json   # then edit paths / servers
node dist/cli.js --config config/servers.json
```

To run a local clone from an agent, point the entry at it: `"command": "node", "args": ["/absolute/path/zak-mcp-gateway/dist/cli.js", "--config", "/absolute/path/zak-mcp-gateway/config/servers.json"]`.

### CLI

```text
zak-mcp-gateway [--config <servers.json>] [--passthrough]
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
  report          summarize token savings from the stats log
```

### See the servers behind the gateway (0.5)

Claude Code's `/mcp` panel lists what is registered with it, which is one entry: the gateway. That is by design: listing every server separately would bring back every tool schema. Instead, the gateway reports its servers itself:

| Where | What you see |
|---|---|
| The agent's instructions | `Not connected: <server> (<reason>)` at session start, only when a server failed |
| `mcp_status` tool | Ask "gateway status": one row per server with state, tool count, label and last error. `{"reconnect": "<id>"}` or `"all"` retries now |
| `/mcp__zak-gateway__status` | A prompt you run in Claude Code without asking in words |
| `@` → `zak://servers` | The same rows as a resource, next to `zak://stats` |
| `.zak-gateway/status.json` | Written on every change; `zak-mcp-gateway status` prints it, `--line` gives `MCP app ✓  app-live ✗  db ✓` |

To show that line all the time in Claude Code's terminal status line (not confirmed in the VS Code panel), add to `.claude/settings.json`:

```json
{ "statusLine": { "type": "command", "command": "node /absolute/path/zak-mcp-gateway/dist/cli.js status --config /absolute/path/config/servers.json --line" } }
```

A server that fails or drops is retried by the next call to it (at most every `status.retryAfterMs`, default 30 s), so it comes back without restarting the gateway.

### Agent skill

[`skills/zak-mcp-gateway/`](skills/zak-mcp-gateway) is a `SKILL.md` skill for Claude Code, Cursor, Google Antigravity and other agents that support skills. It teaches the agent to set up the gateway in a project and to work through it (call by name, `project_fields`, handles, confirmed writes).

To use it, copy the folder into `.claude/skills/` (Claude Code; `~/.claude/skills/` for all projects) or `.agents/skills/` (Antigravity).

[BENCHMARK.md](skills/zak-mcp-gateway/BENCHMARK.md) has the measured numbers on public servers:
- 94.1% fewer reply tokens on five tasks;
- 6,399 → 637 tokens of tool definitions per request (4 meta-tools), on hosts that send every schema;
- a live Claude Code run: tool reply 8,360 → 112 tokens, reported cost $0.209 → $0.126;
- a server that needs 40 s to start: gateway 0.4.1 timed out in Claude Code, 0.4.2 connects and answers.

| Command | What it does |
|---|---|
| `npm run pack:skill` | Checks the skill against marketplace rules and builds `skills/dist/zak-mcp-gateway.zip` |
| `npm run bench:skill -- --project <folder>` | Re-runs the benchmark in a folder set up by following the skill |

## 🧰 What the agent sees

| Tool | Arguments | Purpose |
|---|---|---|
| `mcp_search_tools` | `query` or `tools` (0.6), `limit?` | Find tools on all servers by intent, or get the full signatures of tools you name (`{"tools": ["server__a", "server__b"]}`), several in one call |
| `mcp_call_tool` | `tool_name`, `arguments`, `project_fields?`, `confirm?` | Run a tool; result is distilled; big results return a preview + handle |
| `mcp_get_result` | `handle`, `offset?`, `limit?`, `grep?`, `fields?`, `raw?` | Page, grep, or project a stored result; `raw:true` = original text |
| `mcp_run_code` | `code` | *(only if `codeMode.enabled`)* run JS with `await call(tool, args)` in a sandboxed process |
| `mcp_get_skill` | `name` | *(only if skills are configured)* load a skill's full instructions |
| `mcp_status` *(0.5)* | `reconnect?`, `notes?` (0.6) | Servers behind the gateway: state, tools, label, last error; `reconnect` = a server id or `"all"` (off with `status.tool: false`) |

`mcp_call_tool` also takes `calls: [...]` (batch), `fresh: true`, `full: true`, and any argument value may be `{"$ref": "r3", "path": "...", "replace": [{"find", "replace"}]}`. `mcp_get_result` also takes `count`, `group_by`, `distinct`, `sort` (`"-x"` = descending), `path` and `max_tokens`.

Plus the **instructions** (one-line tool index per server, with each server's `label`, and a `Not connected:` line when a server failed), the resources **`zak://stats`** (live savings for the session) and **`zak://servers`** (server states), and the prompt **`status`**.

## ⚙️ Configuration

Full example: [`config/servers.example.json`](config/servers.example.json).

```jsonc
{
  "gateway": {
    "cache":     { "enabled": true, "exactMatchTtlSeconds": 300, "maxEntries": 1000 },
    "discovery": { "maxSearchResults": 5, "minScore": 0.2, "catalogInInstructions": true },
    "results":   { "inlineTokenLimit": 1500, "previewRows": 10, "maxStringChars": 600, "tsv": true },
    "safety":    { "readOnly": false, "confirmWrites": true, "allow": [], "deny": [], "warnOnInjection": true },
    "stats":     { "enabled": true, "logFile": "../.zak-gateway/stats.jsonl", "sessionTokenBudget": 0 },
    "codeMode":  { "enabled": false, "timeoutMs": 30000, "maxToolCalls": 25 }
  },
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_PERSONAL_ACCESS_TOKEN}" },
      "projections": { "list_commits": ["sha", "commit.message", "commit.author.name"] },
      "dropKeys": ["url", "permissions", "reactions"]
    },
    "github-remote": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ${GITHUB_PERSONAL_ACCESS_TOKEN}" }
    }
  }
}
```

| Key | Meaning |
|---|---|
| `env` / `headers` / `args` | `${VAR}` and `${VAR:-default}` read from the environment. Placeholders like `<YOUR_TOKEN>` are ignored; hard-coded tokens trigger a warning. |
| `command` / `url` | stdio server, or remote Streamable HTTP server (falls back to SSE) |
| `projections` | Default fields per tool, used when the agent sends no `project_fields` |
| `dropKeys` | Extra noise keys (glob) for this server, on top of `results.dropKeys` |
| `readOnly` | Block every write tool on this server |
| `confirmWrites` *(per server, 0.5)* | Write confirmation for this server only, overriding `safety.confirmWrites` (e.g. local writes free, the live server asks first). `true` also **protects** the server: its tools are reached only by their full `server__tool` name, never by a bare or fuzzy name |
| `label` *(per server, 0.5)* | Short note shown next to the server in the catalog, search hits and status, e.g. `"LIVE, production data"` |
| `pinned` | Also expose this server's tools directly (full schemas, every request; use sparingly) |
| `safety.confirmWrites` | Write tools need `confirm: true`, sent after the user agrees |
| `stats.sessionTokenBudget` | Results get half the room at 80%; calls stop at 100% |
| `calls.signatureFirst` / `calls.strictArgs` *(0.6)* | `writes` (default): a write tool the agent has not looked up returns its signature instead of running; `all`; `off`. `strictArgs` (default true): reject argument names the tool does not declare, with a did-you-mean |
| `discovery.serverInstructionsMaxChars` | Characters of each server's own instructions forwarded (default 1500 since 0.6, was 600); the rest via `mcp_status {"notes": "<id>"}` |
| `status.tool` / `status.file` / `status.retryAfterMs` *(0.5)* | `mcp_status` on or off (default on); where the status file goes (default `status.json` next to the stats log, `false` = none); how often a call may retry a failed server (default 30000 ms) |
| `startupWaitMs` *(0.4.2)* | Longest wait (ms, default 15000) for the servers before answering the agent's handshake; slower servers keep connecting and calls to them wait for them. `0` = wait for all |
| `results` *(per server)* | `inlineTokenLimit`, `maxStringChars`, `distill: full \| light \| off`, `writeReceipts` |
| `synonyms`, `defaultArgs`, `forwardInstructions` | Per-server search vocabulary, injected default arguments, forwarding of the server's own instructions |
| `access`, `writeIf`, `cache`, `cacheTtlSeconds`, `cacheGroup` | Per-tool read/write overrides, argument-based writes, per-server cache control and shared invalidation |
| `discovery.catalog` / `fullSignatures` / `hotSignatures` | Tool index size, full signatures per search, most-used signatures in the instructions |
| `knowledge.rules` / `rulesFile` / `skillsDir` | Rules and skills (`<name>/SKILL.md` or `<name>.md`, front matter `name`/`description`) for every client |
| `clientFeatures.elicitation` / `sampling` | Forward downstream user prompts / model requests to the agent's client (off by default) |
| `codeMode.isolation` / `memoryMb` | `process` (default, sandboxed) or `vm` (trusted only) |
| `results.dedupe` | A byte-identical repeat result becomes a one-line pointer |
| `discovery.pinnedSignatures` *(0.4)* | Globs of tools whose one-line signatures are always in the instructions (e.g. the 10–12 most-used write tools, `wf__*`) |
| `discovery.metaToolStyle` / `signatureStyle` / `alsoStyle` *(0.4)* | `slim` meta-tools; search hits as `oneline`; other hits by `name` only |
| `workflows` *(0.4)* | Named multi-step jobs: `description`, `input`, `steps[] {id, tool, arguments, forEach, fields, report}`, `output`. Templates: `${input.x}`, `${steps.id.path}`, `${item}`. See `config/servers.example.json` |

**Workflow example** (the agent calls `wf__repo_overview` once instead of three tools):

```json
"workflows": {
  "repo_overview": {
    "description": "Latest commits, open issues and open PRs of a repo in one call. Not for details of one item.",
    "input": { "properties": { "owner": { "type": "string" }, "repo": { "type": "string" } }, "required": ["owner", "repo"] },
    "steps": [
      { "id": "commits", "tool": "github__list_commits", "arguments": { "owner": "${input.owner}", "repo": "${input.repo}", "perPage": 5 }, "fields": ["sha", "commit.message"] },
      { "id": "issues", "tool": "github__list_issues", "arguments": { "owner": "${input.owner}", "repo": "${input.repo}", "state": "open", "per_page": 5 }, "fields": ["number", "title"] }
    ],
    "output": { "commits": "${steps.commits}", "issues": "${steps.issues}" }
  }
}
```

Every step goes through the normal safety rules; writes need one `confirm: true` for the whole workflow; it stops at the first failure and says which steps ran; each step's full reply stays behind a handle.

Tools are classed **read** or **write** from MCP `readOnlyHint` annotations first, then from verbs in the name. Unknown verbs count as **write**, so they are never cached and always need confirmation.

## 🧪 Testing & benchmarks

| Command | What it does |
|---|---|
| `npm test` | Build + 84 unit, integration, feature and resilience tests (full MCP round trips against mock servers, slow-server start-up, failed/dropped/restarted servers incl. a real HTTP MCP server, CLI `init`/`check`/`status`/`--version`) |
| `npm run test:github` | Live check through the real CLI over stdio against the GitHub MCP server (no token needed for public repos) |
| `npm run bench:github` | Live A/B token benchmark: passthrough vs gateway (`GITHUB_REPO=owner/name` to change the repo) |
| `npm run bench:compare -- <dir> [--only tuned]` | Live benchmark: no gateway vs an older build (`<dir>` = its `dist`) vs this build (defaults and tuned) |
| `npm run report` | Savings report from `.zak-gateway/stats.jsonl`: per tool, turns by kind, **failed calls by kind and retries** (0.6), suggested default fields |
| `npm run bench:live -- --setups <file> [--runs N]` | **Live-model benchmark** (0.6): the same prompt through Claude Code headless per setup (direct servers, gateway, ...), with Claude Code's own usage numbers, requests, tool calls and failed calls |

### Live-model benchmark (0.6)

The scripted benchmarks replay fixed calls, so they cannot show an agent guessing arguments, retrying or missing a server's workflow. In one live run on a large private app-builder server, those made the gateway cost 2.2× more than a direct connection. `tests/benchmark-live.mjs` measures exactly that: it runs one prompt through `claude -p` once per setup and reports input tokens (including cache reads), output tokens, model requests, tool calls, failed tool calls, cost and time, as Claude Code reports them. The setups file lists the prompt, a neutral working folder, an optional clean profile (`CLAUDE_CONFIG_DIR`), and one MCP config per setup; see the header of the script. Run it on your own servers before relying on any saving.

Results on 30 Nov 2026 (Claude Code 2.1.325 headless, default model, one run per setup, same prompt):

| Task | Setup | Input tokens | Requests | Failed calls | Cost |
|---|---|---:|---:|---:|---:|
| Build a small app on an unfamiliar app-builder test server (`tests/appbuilder-mock.mjs`) | direct | 451,274 | 15 | 0 | $0.27 |
| | gateway 0.5.0 | 416,914 | 11 | 1 | $0.27 |
| | **gateway 0.6.0** | **301,885** | 8 | 1 | **$0.21** |
| | gateway 0.6.0, server `pinned: true` | 384,658 | 14 | 0 | $0.24 |
| Read 3 GitHub lists, write 3 notes (GitHub + filesystem servers) | direct | 976,763 | 16 | 0 | $1.17 |
| | gateway 0.5.0 | 193,503 | 5 | 0 | $0.42 |
| | gateway 0.6.0 | 272,352 | 9 | 0 | $0.25 |

Every setup produced the correct result. Single runs vary: another 0.5.0 run of the app task had 6 failed calls in its first 12, all guessed argument names (`code` for `app_code`). The GitHub task favours any gateway because its raw results are large; a server with compact results gains much less, and in the field run that prompted 0.6.0 the gateway lost. Measure your own servers.

### Agent UI (real-model A/B)

[`agent-ui/`](agent-ui) is a Next.js app that runs a Gemini agent through **Direct MCP** (`--passthrough`) and the **Gateway** on the same prompt, and shows Gemini's own token usage side by side.

```bash
npm run build                 # the UI starts ../dist/cli.js
cd agent-ui && npm install && npm run dev
# open http://localhost:3000, enter a Gemini key (or set GEMINI_API_KEY), choose "Both (A/B)"
```

Optional env: `GEMINI_MODEL`, `GATEWAY_ROOT`, `GATEWAY_CONFIG`.

### Releasing to npm (maintainers)

1. Bump the version in `package.json`, the `gateway.version` default in `src/config/schema.ts` and `config/servers.example.json` (a test checks they match). Add a row to [Versions](#%EF%B8%8F-versions) and a release note.
2. `npm pack --dry-run` shows exactly what ships: `dist/` without source maps, `config/servers.example.json`, `README.md`, `LICENSE`. Local `config/servers.json`, stats logs, tests, docs and the agent UI are never included.
3. `npm login` once per machine, then `npm publish`. It runs the full test suite first, then a clean build.
4. Commit, tag `vX.Y.Z` and push.

## 📁 Project structure

```text
zak-mcp-gateway/
├── src/
│   ├── cli.ts                        # serve · --passthrough · init · report · --version
│   ├── index.ts                      # library exports (the npm package's main entry)
│   ├── config/                       # zod schema, loader, ${VAR} secrets
│   ├── downstream/client-pool.ts     # parallel stdio + HTTP connections, server__tool names
│   ├── discovery/                    # MiniSearch BM25 + synonyms, catalog modes
│   ├── knowledge/                    # rules + skills for every client
│   ├── synthesizer/ts-transpiler.ts  # JSON Schema → compact signature
│   ├── gate/                         # read/write classifier, SHA-256 LRU cache, safety policy
│   ├── execution/                    # dispatcher, batch, argument repair, $ref + patch, sandboxed code mode
│   ├── distiller/                    # projection, noise keys, nulls, TSV, previews, injection flag
│   ├── results/result-store.ts       # handles for big results
│   ├── stats/token-stats.ts          # JSONL savings log + budget
│   ├── server/                       # meta-tools + MCP server
│   └── util/                         # token estimator, logger, glob
├── tests/                            # unit, integration, live GitHub test, benchmarks, fixtures
├── skills/zak-mcp-gateway/           # agent skill (SKILL.md, config reference, benchmark); skills/pack.mjs zips it
├── agent-ui/                         # Next.js + Gemini A/B harness
├── config/servers.example.json
└── docs/                             # PDFs (HTML sources in docs/src)
```

## 📚 Documentation

| Document | Contents |
|---|---|
| [ZAK_Gateway_How_It_Works.pdf](docs/ZAK_Gateway_How_It_Works.pdf) | **Start here.** Every technique in plain words, diagrams, analogies, measured results (v0.4) |
| [docs/versions/](docs/versions) | One release note per version: what is new, fixed and measured |
| [MCP_Gateway_Architecture_and_Build_Plan.pdf](docs/MCP_Gateway_Architecture_and_Build_Plan.pdf) | The build plan this version implements |
| [LAUNCH_CONFIGURATIONS_GUIDE.html](docs/LAUNCH_CONFIGURATIONS_GUIDE.html) | VS Code launch and debug configurations |
| [Token-Optimized MCP Architecture Whitepaper.pdf](docs/Token-Optimized%20MCP%20Architecture%20Whitepaper.pdf) · [CONCEPT_EXPLAINER.pdf](docs/CONCEPT_EXPLAINER.pdf) · [IMPLEMENTATION_ROADMAP.pdf](docs/IMPLEMENTATION_ROADMAP.pdf) | Earlier concept docs (their benchmark figures are projections, not measurements) |

## 🗺️ Roadmap

| Plan phase | Status |
|---|---|
| 1 · Core gateway (config, connections, search, signatures, meta-tools) | ✅ done |
| 2 · Result handling (TSV, nulls, handles, slicing, grep, projection) | ✅ done |
| 3 · Stats (savings log, report, session budget) | ✅ done |
| 4 · Safety (read-only, confirm writes, allow/deny, injection warning, env secrets) | ✅ done |
| 5 · Benchmark (10–20 real-model tasks over 3+ servers, success rates) | 🟡 GitHub 3-way benchmark + live Gemini runs done; multi-server real-model run pending |
| 6 · Advanced (sandboxed code mode, safe cache, tool preload, suggested default fields ✅; cheap-model router ⏳) | 🟡 mostly done |
| Economy plan (14 ideas) + weak-model precision plan | ✅ v0.3: all 14 ideas plus 6 extras; agent UI: focused tools, history trimming, verifier, skill preload |
| Next-steps plan (7 improvements) | ✅ v0.4: pinned signatures, workflow tools + suggestions, cheaper turns, leaner search, search fix; trimming + caching documented for hosts |
| Next | ⏳ Re-run the company lean benchmark with pinned write signatures + a build workflow; live-model run; evaluation set; name → ID resolution |

## 🏷️ Versions

Each version has a short release note (what is new, what was fixed, what was measured) in [`docs/versions/`](docs/versions). Rebuild them with `node docs/src/versions/build-versions.mjs`.

| Version | Date | Theme | Highlights | Release note |
|---|---|---|---|---|
| **0.6.0** | 30 Nov 2026 | Fewer wasted calls in live agent runs | From a live run where 0.5.0 cost 2.2× a direct connection: signature first for unseen write tools; `mcp_search_tools {tools}` for several signatures at once; strict arguments with did-you-mean; short error replies; arguments checked before the write confirmation; server workflow notes no longer cut (1,500 chars, rest on demand); failed calls and retries in `report`; honest `check`; live-model benchmark (`npm run bench:live`). | [v0.6.0](docs/versions/ZAK_Gateway_v0.6.0.pdf) |
| 0.5.0 | 22 Nov 2026 | See and recover the servers behind the gateway | `mcp_status` tool (state, tools, label, last error, reconnect); `Not connected:` line in the instructions; `status` prompt, `zak://servers` resource, status file and `status` CLI (`--line` for status bars); a failed or dropped server reconnects on the next call; per-server `confirmWrites` and `label`; bare tool names never reach a protected (live) server; HTTP 401/403 keep the server's own reason, skip the SSE retry and hide the key. | [v0.5.0](docs/versions/ZAK_Gateway_v0.5.0.pdf) |
| 0.4.2 | 15 Nov 2026 | Robust start-up | Answers the agent's handshake within `startupWaitMs` (15 s) while slow servers keep connecting; calls wait only for the server they need; `check` command; `init` adds GitHub default fields and noise keys; exits when the agent disconnects, even during start-up; no child process left behind on close. Live: a 40 s server made 0.4.1 time out in Claude Code, 0.4.2 connects and answers. | [v0.4.2](docs/versions/ZAK_Gateway_v0.4.2.pdf) |
| 0.4.1 | 11 Nov 2026 | Published on npm | `npm install zak-mcp-gateway` for any project; `init` writes a starter config and prints the agent entry (Windows-aware); `--version`; library exports with TypeScript types for `import` and `require`; minimum dependency versions raised to the tested ones (MCP SDK 1.32). Token behaviour unchanged from 0.4.0. | [v0.4.1](docs/versions/ZAK_Gateway_v0.4.1.pdf) |
| 0.4.0 | 6 Oct 2026 | Fewer turns, cheaper turns | Pinned signatures, workflow tools + suggestions, slim meta-tools, lean search replies, name-aware search ranking, multi-table replies. Fixes: workflow output trimming, search ranking. GitHub: −42% vs v0.3 (searching vs pinned). | [v0.4](docs/versions/ZAK_Gateway_v0.4.pdf) |
| 0.3.0 | 5 Oct 2026 | Economy upgrade | Per-server modes, compact search, catalog modes, hot signatures, batch, default args, aggregation, safe cache, receipts, `$ref` + patch, rules + skills, elicitation/sampling, sandboxed code mode; agent-UI helpers. Lean: −58% / −49%. | [v0.3](docs/versions/ZAK_Gateway_v0.3.pdf) |
| 0.2.0 | 4 Oct 2026 | Build-plan upgrade | Handles, noise removal + TSV, safety policy, stats + report + budget, argument repair, remote servers, `${VAR}` secrets, passthrough A/B; many v0.1 bugs fixed. GitHub: −93%. | [v0.2](docs/versions/ZAK_Gateway_v0.2.pdf) |
| 0.1.0 | 2–3 Oct 2026 | First scaffold | Two meta-tools, BM25 search, TypeScript signatures, SHA cache, projection, null pruning. | [v0.1](docs/versions/ZAK_Gateway_v0.1.pdf) |

## 📄 License

MIT. See [`LICENSE`](LICENSE).
