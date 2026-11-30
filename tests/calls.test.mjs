// v0.6: fewer wasted calls in live agent runs (guessed arguments, long error replies,
// missing server workflow notes, failures nobody could see).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { startGateway } from "./helpers.mjs";
import { dropToolInventory } from "../dist/index.js";
import { closestName } from "../dist/execution/arg-validator.js";

const READ_SIG = "testdb__mock_read_db({ table: string, perPage?: number })";
const WRITE_SIG = "testdb__mock_write_db({ table: string, data: object })";
const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("v0.6 a guessed argument name is rejected in one short reply: the problem, a did-you-mean, the one-line signature", async t => {
  const g = await startGateway();
  t.after(g.close);
  const r = await g.call("mcp_call_tool", { tool_name: "testdb__mock_read_db", arguments: { tabel: "u" } });
  assert.equal(r.isError, true);
  assert.equal(
    r.text,
    `Invalid arguments for testdb__mock_read_db: unknown "tabel" (did you mean "table"?); missing required "table". Signature: ${READ_SIG}`
  );
  assert.doesNotMatch(r.text, /Reads rows from the mock database/, "no description text in the error");
  const per = await g.call("mcp_call_tool", { tool_name: "testdb__mock_read_db", arguments: { table: "u", per: 2 } });
  assert.match(per.text, /unknown "per" \(did you mean "perPage"\?\)/);
});

test("v0.6 strictArgs off passes unknown arguments through, as before", async t => {
  const g = await startGateway({ gateway: { calls: { strictArgs: false } } });
  t.after(g.close);
  // mock_get_note declares no additionalProperties; mock_read_db forbids extras in its schema, so it rejects them either way.
  const r = await g.call("mcp_call_tool", { tool_name: "testdb__mock_get_note", arguments: { id: "1", extra: 1 } });
  assert.ok(!r.isError, r.text);
  const closed = await g.call("mcp_call_tool", { tool_name: "testdb__mock_read_db", arguments: { table: "u", extra: 1 } });
  assert.match(closed.text, /unknown "extra"/, "a schema that forbids extras still rejects them");
});

test("v0.6 arguments are checked before the write confirmation, and the confirmation shows the signature", async t => {
  const g = await startGateway();
  t.after(g.close);
  const wrong = await g.call("mcp_call_tool", { tool_name: "testdb__mock_write_db", arguments: { tabel: "a", data: {} } });
  assert.match(wrong.text, /^Invalid arguments for testdb__mock_write_db: unknown "tabel"/, "one round trip for a wrong argument, not confirm then fail");
  const ask = await g.call("mcp_call_tool", { tool_name: "testdb__mock_write_db", arguments: { table: "a", data: { v: 1 } } });
  assert.equal(ask.isError, true);
  assert.match(ask.text, new RegExp(`changes data\\. Confirm with the user.*The arguments are valid for: ${escape(WRITE_SIG)}$`, "s"));
  const done = await g.call("mcp_call_tool", { tool_name: "testdb__mock_write_db", arguments: { table: "a", data: { v: 1 } }, confirm: true });
  assert.ok(!done.isError, done.text);
});

test("v0.6 signature first: an unseen write returns its signature instead of running; the same call then runs", async t => {
  const g = await startGateway({ gateway: { safety: { confirmWrites: false } } });
  t.after(g.close);
  const before = await g.call("mcp_call_tool", { tool_name: "testdb__mock_read_db", arguments: { table: "a", perPage: 50 }, project_fields: ["written"] });
  const first = await g.call("mcp_call_tool", { tool_name: "testdb__mock_write_db", arguments: { table: "a", data: { v: 1 } } });
  assert.equal(first.isError, true);
  assert.match(first.text, /^Not run: first call to testdb__mock_write_db, whose signature you have not seen yet\./);
  assert.match(first.text, new RegExp(escape(WRITE_SIG)));
  const again = await g.call("mcp_call_tool", { tool_name: "testdb__mock_write_db", arguments: { table: "a", data: { v: 1 } } });
  assert.ok(!again.isError, again.text);
  void before;
  const read = await g.call("mcp_call_tool", { tool_name: "testdb__mock_read_db", arguments: { table: "b", perPage: 1 } });
  assert.ok(!read.isError, "reads are not held back in the default writes mode");
});

test("v0.6 signature first is skipped after a search, for pinned signatures, and when turned off", async t => {
  const searched = await startGateway({ gateway: { safety: { confirmWrites: false } } });
  t.after(searched.close);
  const sigs = await searched.call("mcp_search_tools", { tools: ["testdb__mock_write_db", "mock_read_db", "testdb__nope"] });
  assert.match(sigs.text, new RegExp(escape("testdb__mock_write_db({ table: string, data: object })")));
  assert.match(sigs.text, /\/\/ \[testdb\] Reads rows from the mock database/, "full signatures with descriptions");
  assert.match(sigs.text, /\/\/ "testdb__nope" not found\./);
  const w = await searched.call("mcp_call_tool", { tool_name: "testdb__mock_write_db", arguments: { table: "a", data: {} } });
  assert.ok(!w.isError, w.text);

  const pinned = await startGateway({ gateway: { safety: { confirmWrites: false }, discovery: { pinnedSignatures: ["testdb__mock_write_db"] } } });
  t.after(pinned.close);
  assert.ok(!(await pinned.call("mcp_call_tool", { tool_name: "testdb__mock_write_db", arguments: { table: "a", data: {} } })).isError);

  const off = await startGateway({ gateway: { safety: { confirmWrites: false }, calls: { signatureFirst: "off" } } });
  t.after(off.close);
  assert.ok(!(await off.call("mcp_call_tool", { tool_name: "testdb__mock_write_db", arguments: { table: "a", data: {} } })).isError);

  const all = await startGateway({ gateway: { calls: { signatureFirst: "all" } } });
  t.after(all.close);
  const r = await all.call("mcp_call_tool", { tool_name: "testdb__mock_read_db", arguments: { table: "a" } });
  assert.match(r.text, /^Not run: first call to testdb__mock_read_db/, '"all" also holds back unseen reads');
});

test("v0.6 the instructions ask for signatures before a first call instead of inviting guesses", async t => {
  const g = await startGateway();
  t.after(g.close);
  const first = g.gateway.getInstructions().split("\n")[0];
  assert.match(first, /^Before a tool's first call, get its signature/);
  assert.match(first, /\{"tools": \[names\]\} for several at once\. Don't guess argument names\./);
  assert.match(first, /An unseen write tool returns its signature instead of running\./);
  assert.doesNotMatch(g.gateway.getInstructions(), /only if unsure/);
});

test("v0.6 a pinned server's tools are real tools: not repeated in the catalog, never held back", async t => {
  const g = await startGateway({ server: { pinned: true }, gateway: { safety: { confirmWrites: false } } });
  t.after(g.close);
  const instr = g.gateway.getInstructions();
  assert.match(instr, /^testdb: 8 tools exposed directly as tools \(with their schemas\)$/m);
  assert.doesNotMatch(instr, /testdb \(prefix testdb__\)/);
  const tools = (await g.client.listTools()).tools.map(x => x.name);
  assert.ok(tools.includes("testdb__mock_write_db"));
  const w = await g.call("testdb__mock_write_db", { table: "a", data: {} });
  assert.ok(!w.isError, w.text);
});

test("v0.6 server notes: never silently lost; a pointer when not forwarded, the full text on demand", async t => {
  const off = await startGateway({ server: { forwardInstructions: false } });
  t.after(off.close);
  assert.match(
    off.gateway.getInstructions(),
    /\[testdb notes\] not shown here \(\d+ chars of the server's own rules\)\. Read them with mcp_status \{"notes": "testdb"\} before using testdb\./
  );
  const notes = await off.call("mcp_status", { notes: "testdb" });
  assert.match(notes.text, /^\[testdb notes\]\nMock DB notes: table names are lowercase; ids are integers\.$/);

  const capped = await startGateway({ gateway: { discovery: { serverInstructionsMaxChars: 12 } } });
  t.after(capped.close);
  assert.match(capped.gateway.getInstructions(), /\[testdb notes\] .{12}… \(full: mcp_status \{"notes": "testdb"\}\)/);
});

test("v0.6 tool inventories are dropped from server notes, procedures are kept", () => {
  const names = ["mock_read_db", "mock_write_db", "mock_get_note"];
  assert.equal(dropToolInventory("Tools: mock_read_db, mock_write_db and mock_get_note are available. Ids are integers.", names), "Ids are integers.");
  const procedure = "Call mock_read_db first, then mock_write_db, then mock_get_note to save.";
  assert.equal(dropToolInventory(procedure, names), procedure);
  assert.equal(closestName("code", ["app_code", "name"]), "app_code");
  assert.equal(closestName("operations", ["ops", "id"]), "ops");
  assert.equal(closestName("query", ["sql"]), undefined);
});

test("v0.6 report shows failed calls by kind, retries and their token cost, apart from gateway questions", async () => {
  const g = await startGateway();
  await g.call("mcp_call_tool", { tool_name: "testdb__mock_read_db", arguments: { tabel: "u" } });
  await g.call("mcp_call_tool", { tool_name: "testdb__mock_read_db", arguments: { table: "u", perPage: 1 } });
  await g.call("mcp_call_tool", { tool_name: "testdb__no_such_tool", arguments: {} });
  await g.call("mcp_call_tool", { tool_name: "testdb__mock_write_db", arguments: { table: "a", data: {} } });
  await g.close();
  await new Promise(r => setTimeout(r, 150));
  const out = spawnSync(process.execPath, ["dist/cli.js", "report", "--log", path.join(g.tmp, "stats.jsonl")], { encoding: "utf-8" }).stdout;
  assert.match(out, /Failed calls: 2 of 4 \(50\.0%\)/);
  assert.match(out, /wrong or missing arguments\s+1/);
  assert.match(out, /unknown tool name\s+1/);
  assert.match(out, /retries of the same tool right after a failure: 1/);
  assert.match(out, /tokens of failure replies \(stay in the history\): ~\d+/);
  assert.match(out, /Gateway questions \(not failures\): 1 write confirmations, 0 signatures shown before a first call/);
  assert.ok(fs.existsSync(path.join(g.tmp, "stats.jsonl")));
});
