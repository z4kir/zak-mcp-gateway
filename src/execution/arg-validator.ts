import { DownstreamTool, ToolParameterProperty } from "../types/tool.js";

export interface ArgCheck {
  args: Record<string, unknown>;
  /** Automatic, meaning-preserving repairs that were applied (reported to the model). */
  fixes: string[];
  /** Problems that block the call. */
  errors: string[];
}

const norm = (s: string) => s.toLowerCase().replace(/[_\-\s]/g, "");

/**
 * Validate-before-dispatch:
 * Catches the common LLM argument mistakes locally instead of paying for a downstream
 * round trip (or, worse, a silently ignored parameter):
 *   - arguments sent as a JSON string
 *   - near-miss names: per_page vs perPage, Owner vs owner
 *   - numbers / booleans sent as strings
 *   - missing required parameters and unknown parameters (when the schema forbids extras)
 */
export function validateArgs(tool: DownstreamTool, input: unknown, opts: { strict?: boolean } = {}): ArgCheck {
  const fixes: string[] = [];
  const errors: string[] = [];

  let args: Record<string, unknown> = {};
  if (typeof input === "string") {
    try {
      args = JSON.parse(input);
      fixes.push("parsed arguments from a JSON string");
    } catch {
      return { args: {}, fixes, errors: ["arguments must be an object"] };
    }
  } else if (input && typeof input === "object" && !Array.isArray(input)) {
    args = { ...(input as Record<string, unknown>) };
  }

  const props = tool.inputSchema?.properties ?? {};
  const propNames = Object.keys(props);
  const byNorm = new Map(propNames.map(p => [norm(p), p]));
  // Strict (the default): a name the tool does not declare is almost always a guess (code for
  // app_code, operations for ops). Reject it unless the schema explicitly allows extras.
  const closed =
    tool.inputSchema?.additionalProperties === false ||
    (opts.strict !== false && tool.inputSchema?.additionalProperties !== true);

  for (const key of Object.keys(args)) {
    if (key in props) continue;
    const target = byNorm.get(norm(key));
    if (target && !(target in args)) {
      args[target] = args[key];
      delete args[key];
      fixes.push(`renamed "${key}" to "${target}"`);
    } else if (closed && propNames.length > 0) {
      const near = closestName(key, propNames.filter(p => !(p in args)));
      errors.push(`unknown "${key}"${near ? ` (did you mean "${near}"?)` : ""}`);
    }
  }

  for (const [key, value] of Object.entries(args)) {
    const coerced = coerce(value, props[key]);
    if (coerced !== value) {
      args[key] = coerced;
      fixes.push(`converted "${key}" to ${typeof coerced}`);
    }
  }

  for (const req of tool.inputSchema?.required ?? []) {
    if (args[req] === undefined || args[req] === null) errors.push(`missing required "${req}"`);
  }

  return { args, fixes, errors };
}

function coerce(value: unknown, prop: ToolParameterProperty | undefined): unknown {
  if (!prop || typeof value !== "string") return value;
  const types = Array.isArray(prop.type) ? prop.type : [prop.type];
  if (types.includes("string")) return value;
  if ((types.includes("number") || types.includes("integer")) && /^-?\d+(\.\d+)?$/.test(value.trim())) {
    return Number(value);
  }
  if (types.includes("boolean") && /^(true|false)$/i.test(value.trim())) {
    return value.trim().toLowerCase() === "true";
  }
  if ((types.includes("array") || types.includes("object")) && /^[[{]/.test(value.trim())) {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

/**
 * The declared parameter a guessed name most likely meant: one contains the other
 * (code / app_code), a shared prefix of 3+ letters, an abbreviation (ops / operations), or at most 2 edits.
 */
export function closestName(guess: string, names: string[]): string | undefined {
  const g = norm(guess);
  let best: { name: string; score: number } | undefined;
  for (const name of names) {
    const n = norm(name);
    let score = 0;
    if (n.includes(g) || g.includes(n)) score = 3;
    else if (commonPrefix(g, n) >= 3 || isAbbreviation(g, n) || isAbbreviation(n, g)) score = 2;
    else if (editDistance(g, n) <= 2) score = 1;
    if (score > (best?.score ?? 0)) best = { name, score };
  }
  return best?.name;
}

function commonPrefix(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length];
}

/** "ops" abbreviates "operations": same first letter, every letter of the short one in order in the long one. */
function isAbbreviation(short: string, long: string): boolean {
  if (short.length < 2 || short.length >= long.length || short[0] !== long[0]) return false;
  let i = 0;
  for (const ch of long) if (ch === short[i]) i++;
  return i === short.length;
}
