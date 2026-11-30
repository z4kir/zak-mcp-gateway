// An unfamiliar "app builder" MCP server for live-model benchmarks: argument names a model
// cannot guess (app_code, form_type_name, ops), a workflow that only its instructions explain
// (open a change first, commit at the end), and a guard that refuses writes outside a change.
// State is written to $APPBUILDER_STATE after every change so a run can be checked afterwards.
import fs from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const STATE_FILE = process.env.APPBUILDER_STATE;
const state = { apps: {}, changes: [], refused: 0 };
const save = () => STATE_FILE && fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
const ok = data => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
const fail = text => ({ content: [{ type: "text", text }], isError: true });

const instructions = [
  "App builder rules.",
  "Every write needs an open change for its app: call begin_change with the app_code, then create_table, add_columns and the other write tools, then commit_change to save; work outside an open change is refused.",
  "Column types: text, number, date, choice (give choices), relation (give target_table).",
  "Table names are lowercase with underscores."
].join("\n");

const server = new McpServer({ name: "appbuilder", version: "1.0.0" }, { instructions });

function app(code) {
  return state.apps[code];
}
function guard(code) {
  const a = app(code);
  if (!a) return `Unknown app_code "${code}". Create it with create_app first.`;
  if (!a.openChange) {
    state.refused++;
    save();
    return `Refused: no open change for app "${code}". Call begin_change first; every write must happen inside an open change.`;
  }
  return undefined;
}

server.registerTool("create_app", { description: "Create a new app", inputSchema: { app_code: z.string(), display_name: z.string() } }, async ({ app_code, display_name }) => {
  if (app(app_code)) return fail(`App "${app_code}" already exists.`);
  state.apps[app_code] = { display_name, tables: {}, roles: {}, relations: [], widgets: [], rules: [], openChange: null };
  save();
  return ok({ created: app_code });
});
server.registerTool("begin_change", { description: "Open a change for an app (needed before writes)", inputSchema: { app_code: z.string(), change_title: z.string() } }, async ({ app_code, change_title }) => {
  const a = app(app_code);
  if (!a) return fail(`Unknown app_code "${app_code}".`);
  if (a.openChange) return fail(`A change is already open for "${app_code}": ${a.openChange}. Commit it first.`);
  a.openChange = change_title;
  save();
  return ok({ open: change_title });
});
server.registerTool("commit_change", { description: "Save the open change of an app", inputSchema: { app_code: z.string() } }, async ({ app_code }) => {
  const a = app(app_code);
  if (!a?.openChange) return fail(`No open change for "${app_code}".`);
  state.changes.push({ app_code, title: a.openChange });
  a.openChange = null;
  save();
  return ok({ committed: true });
});
server.registerTool("get_context", { description: "Current app and open change", inputSchema: { app_code: z.string() }, annotations: { readOnlyHint: true } }, async ({ app_code }) => {
  const a = app(app_code);
  return a ? ok({ app_code, open_change: a.openChange }) : fail(`Unknown app_code "${app_code}".`);
});
server.registerTool("create_table", {
  description: "Create a table (form) in an app",
  inputSchema: { app_code: z.string(), table_name: z.string(), form_type_name: z.enum(["standard", "child", "lookup"]) }
}, async ({ app_code, table_name, form_type_name }) => {
  const g = guard(app_code);
  if (g) return fail(g);
  app(app_code).tables[table_name] = { form_type_name, columns: {}, rows: [] };
  save();
  return ok({ table: table_name });
});
server.registerTool("add_columns", {
  description: "Add columns to a table",
  inputSchema: {
    app_code: z.string(),
    table_name: z.string(),
    ops: z.array(z.object({
      col_name: z.string(),
      data_type: z.enum(["text", "number", "date", "choice", "relation"]),
      choices: z.array(z.string()).optional(),
      target_table: z.string().optional()
    }))
  }
}, async ({ app_code, table_name, ops }) => {
  const g = guard(app_code);
  if (g) return fail(g);
  const t = app(app_code).tables[table_name];
  if (!t) return fail(`Unknown table "${table_name}".`);
  for (const op of ops) t.columns[op.col_name] = op;
  save();
  return ok({ added: ops.length });
});
server.registerTool("add_relation", {
  description: "Link two tables",
  inputSchema: { app_code: z.string(), from_table: z.string(), to_table: z.string(), rel_kind: z.enum(["one_to_many", "many_to_one"]) }
}, async ({ app_code, from_table, to_table, rel_kind }) => {
  const g = guard(app_code);
  if (g) return fail(g);
  app(app_code).relations.push({ from_table, to_table, rel_kind });
  save();
  return ok({ linked: true });
});
server.registerTool("create_role", {
  description: "Create a role",
  inputSchema: { app_code: z.string(), role_name: z.string(), grants: z.enum(["full", "read", "none"]) }
}, async ({ app_code, role_name, grants }) => {
  const g = guard(app_code);
  if (g) return fail(g);
  const a = app(app_code);
  if (a.roles[role_name]) return fail(`Role "${role_name}" already exists.`);
  a.roles[role_name] = grants;
  save();
  return ok({ role: role_name });
});
server.registerTool("insert_rows", {
  description: "Insert rows into a table",
  inputSchema: { app_code: z.string(), table_name: z.string(), rows: z.array(z.record(z.unknown())) }
}, async ({ app_code, table_name, rows }) => {
  const g = guard(app_code);
  if (g) return fail(g);
  const t = app(app_code).tables[table_name];
  if (!t) return fail(`Unknown table "${table_name}".`);
  t.rows.push(...rows);
  save();
  return ok({ inserted: rows.length });
});
server.registerTool("list_tables", { description: "List the tables of an app", inputSchema: { app_code: z.string() }, annotations: { readOnlyHint: true } }, async ({ app_code }) => {
  const a = app(app_code);
  return a ? ok(Object.entries(a.tables).map(([name, t]) => ({ name, columns: Object.keys(t.columns), rows: t.rows.length }))) : fail(`Unknown app_code "${app_code}".`);
});
// Noise: the other tools of a real app builder.
for (const name of [
  "list_apps", "archive_app", "rename_table", "delete_table", "list_roles", "get_row", "update_row", "delete_row",
  "list_changes", "revert_change", "export_app", "import_app", "add_widget", "add_rule", "list_rules", "run_report",
  "list_widgets", "set_app_icon", "clone_app", "list_users"
]) {
  server.registerTool(name, { description: `${name.replace(/_/g, " ")} (not needed for building)`, inputSchema: { app_code: z.string() } }, async () => fail(`${name} is not available in this test server.`));
}

save();
await server.connect(new StdioServerTransport());
