import type { Node, RuleContext, ValidateResult } from "./schema.ts";
import { patternOf } from "./schema.ts";

export type State = "invalid" | "blocked" | "couldnt" | "required";
export interface Status {
  readonly state: State;
  readonly message: string;
}

export interface ValidatorOptions {
  readonly metadata: Record<string, unknown>;
  /** The item a lookup of this field pattern found for this key in this case, if any. */
  readonly found: (pattern: string, key: string | number) => Promise<unknown>;
  readonly produced: (tool: string) => unknown[];
  readonly secret: (name: string) => string;
  /** Whether a file exists at this path relative to the case folder. */
  readonly fileExists: (path: string) => Promise<boolean>;
  readonly timeoutMs?: number;
}

export type Pass =
  | {
      readonly kind: "checked";
      readonly answers: Record<string, unknown>;
      /** Problems by path. Paths of checks are `checks.<name>`. */
      readonly statuses: Record<string, Status>;
      /** Lookup items behind lookup field values, by path. */
      readonly found: Record<string, unknown>;
      /** Lines for the agent: problems that are new or changed since the last pass, and ones now fixed. */
      readonly report: string[];
      readonly complete: boolean;
    }
  | { readonly kind: "crashed"; readonly path: string; readonly error: string };

interface Cached {
  readonly value: string;
  readonly reads: Map<string, string>;
  /** How many results each tool had when the rule read them with `produced`. */
  readonly produced: Map<string, number>;
  readonly outcome: Outcome;
}

type Outcome =
  | { kind: "ok" }
  | { kind: "problems"; problems: { path: string; problem: string }[] }
  | { kind: "threw"; error: unknown }
  | { kind: "timeout" };

const EMPTY = (v: unknown) => v === null || v === undefined;
const hash = (v: unknown) => JSON.stringify(v ?? null);

/**
 * Validates answers against a schema, progressively: a rule re-runs only when its own value or a value it read
 * changed; a rule that read an invalid value is blocked rather than trusted.
 */
export class Validator {
  private cache = new Map<string, Cached>();
  private last: Record<string, Status> = {};

  constructor(
    private readonly root: Node,
    private readonly options: ValidatorOptions,
  ) {}

  /** `held`: paths that are blocked for a reason outside the answers; rules that read them are blocked too. */
  async pass(text: string, opts: { final?: boolean; fresh?: boolean; held?: Readonly<Record<string, string>> } = {}): Promise<Pass> {
    let answers: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("must hold one JSON object");
      answers = parsed as Record<string, unknown>;
    } catch (error) {
      const statuses = { "answers.json": { state: "invalid" as const, message: `isn't valid JSON: ${(error as Error).message}` } };
      return this.finish({}, statuses, {}, false);
    }
    if (opts.fresh) this.cache.clear();

    // 1. Shape: types, choices, unknown fields, files.
    const statuses: Record<string, Status> = {};
    const present: { path: string; node: Node; value: unknown }[] = [];
    const empties: { path: string; node: Node }[] = [];
    const walk = async (node: Node, value: unknown, path: string) => {
      if (EMPTY(value)) {
        if (path) empties.push({ path, node });
        if (node.kind === "group") for (const [name, child] of Object.entries(node.fields ?? {})) await walk(child, undefined, join(path, name));
        return;
      }
      const problem = await this.shapeProblem(node, value);
      if (problem) {
        statuses[path || "answers.json"] = { state: "invalid", message: problem };
        return;
      }
      if (path) present.push({ path, node, value });
      if (node.kind === "group") {
        const obj = value as Record<string, unknown>;
        for (const key of Object.keys(obj)) if (!node.fields?.[key]) statuses[join(path, key)] = { state: "invalid", message: "isn't a field of the answer" };
        for (const [name, child] of Object.entries(node.fields ?? {})) await walk(child, obj[name], join(path, name));
      }
      if (node.kind === "list") {
        const arr = value as unknown[];
        for (let i = 0; i < arr.length; i++) await walk(node.item!, arr[i], `${path}[${i}]`);
      }
    };
    await walk(this.root, answers, "");
    for (const [path, message] of Object.entries(opts.held ?? {})) statuses[path] = { state: "blocked", message };

    // 2. Lookup fields: find the item behind each value.
    const found: Record<string, unknown> = {};
    for (const { path, node, value } of present) {
      if (!node.lookup || statuses[path]) continue;
      const item = await this.options.found(patternOf(path), value as string | number);
      if (item !== undefined) found[path] = item;
      else if (node.strict)
        statuses[path] = { state: "invalid", message: `${JSON.stringify(value)} isn't among the values a lookup returned in this case. Pick a value from a results/ file, or call someone if the right one isn't there` };
    }

    // 3. The answers as rules see them.
    const ruleView = structuredClone(answers);
    for (const [path, item] of Object.entries(found)) setAt(ruleView, path, item);

    // 4. Run field rules and checks.
    const rules: { key: string; value: string; run: (ctx: RuleContext) => ValidateResult | Promise<ValidateResult>; base: string }[] = [];
    for (const { path, node, value } of present) {
      if (!node.validate || statuses[path]) continue;
      const fieldValue = found[path] ?? getAt(ruleView, path);
      rules.push({ key: path, value: hash(value), base: path, run: (ctx) => node.validate!(fieldValue, ctx) });
    }
    for (const [name, check] of Object.entries(this.root.checks ?? {})) rules.push({ key: `checks.${name}`, value: "", base: "", run: check });

    const outcomes = new Map<string, { outcome: Outcome; reads: Map<string, string> }>();
    for (const rule of rules) {
      const cached = this.cache.get(rule.key);
      if (
        cached &&
        cached.value === rule.value &&
        [...cached.reads].every(([p, h]) => hash(getAt(ruleView, p)) === h) &&
        [...cached.produced].every(([tool, count]) => this.options.produced(tool).length === count)
      ) {
        outcomes.set(rule.key, { outcome: cached.outcome, reads: cached.reads });
        continue;
      }
      const reads = new Map<string, string>();
      const producedReads = new Map<string, number>();
      const itemPath = rule.base.includes("[") ? rule.base.slice(0, rule.base.lastIndexOf("]") + 1) : "";
      const ctx: RuleContext = {
        answers: track(ruleView, "", reads),
        item: itemPath ? track(getAt(ruleView, itemPath), itemPath, reads) : undefined,
        found: found[rule.base],
        produced: (tool) => {
          const results = this.options.produced(tool);
          producedReads.set(tool, results.length);
          return results;
        },
        metadata: this.options.metadata,
        secret: this.options.secret,
      };
      const outcome = await this.run(() => rule.run(ctx), rule.base);
      outcomes.set(rule.key, { outcome, reads });
      if (outcome.kind !== "timeout") this.cache.set(rule.key, { value: rule.value, reads, produced: producedReads, outcome });
    }

    // 5. Each rule's status. A rule that read an invalid value is blocked, whatever it returned. While the agent
    //    works, a rule that failed after reading an empty field reports nothing; at the end it is blocked.
    const emptyReadOf = (reads: Map<string, string>) => [...reads.keys()].find((r) => EMPTY(getAt(ruleView, r)) && isRequired(this.root, r));
    const ruleStatus = new Map<string, Record<string, Status>>();
    for (const [key, { outcome, reads }] of outcomes) {
      if (outcome.kind === "ok") continue;
      const emptyRead = emptyReadOf(reads);
      if (emptyRead && outcome.kind !== "timeout") {
        if (opts.final) ruleStatus.set(key, { [key]: { state: "blocked", message: `needs ${owner(this.root, emptyRead)} first` } });
        continue;
      }
      if (outcome.kind === "timeout") ruleStatus.set(key, { [key]: { state: "couldnt", message: "couldn't validate: timed out" } });
      else if (outcome.kind === "threw") return { kind: "crashed", path: key, error: stack(outcome.error) };
      else {
        const own: Record<string, Status> = {};
        for (const p of outcome.problems) own[p.path ? (key.startsWith("checks.") ? p.path : join(key, p.path)) : key] = { state: "invalid", message: p.problem };
        ruleStatus.set(key, own);
      }
    }
    const hits = (read: string, bad: string) => read === bad || read.startsWith(`${bad}.`) || read.startsWith(`${bad}[`);
    const inside = (path: string, key: string) => path === key || path.startsWith(`${key}.`) || path.startsWith(`${key}[`);
    for (let changed = true; changed; ) {
      changed = false;
      for (const [key, { reads }] of outcomes) {
        const current = ruleStatus.get(key);
        if (current && Object.values(current).every((st) => st.state === "blocked")) continue;
        // Paths this rule itself reported don't block it.
        const badPaths = [
          ...Object.keys(statuses),
          ...[...ruleStatus].filter(([k]) => k !== key).flatMap(([, r]) => Object.entries(r).filter(([, st]) => st.state !== "required").map(([p]) => p)),
        ];
        const badRead = [...reads.keys()].find((r) => badPaths.some((b) => !inside(b, key) && hits(r, b)));
        if (badRead) {
          ruleStatus.set(key, { [key]: { state: "blocked", message: `needs a valid ${owner(this.root, badRead)} first` } });
          changed = true;
        }
      }
    }
    for (const own of ruleStatus.values()) Object.assign(statuses, own);

    // 6. At the end, required fields that are empty.
    if (opts.final) {
      for (const { path, node } of empties) {
        if (node.isOptional || hasEmptyOptionalAncestor(this.root, path, answers)) continue;
        if (!statuses[path]) statuses[path] = { state: "required", message: "is required" };
      }
    }
    return this.finish(answers, statuses, found, Boolean(opts.final));
  }

  private finish(answers: Record<string, unknown>, statuses: Record<string, Status>, found: Record<string, unknown>, final: boolean): Pass {
    const report: string[] = [];
    for (const [path, s] of Object.entries(statuses)) {
      const before = this.last[path];
      if (!before || before.message !== s.message || before.state !== s.state) report.push(`${path}: ${label(s)}`);
    }
    for (const path of Object.keys(this.last)) if (!statuses[path] && this.last[path]!.state !== "required") report.push(`${path}: ok now`);
    this.last = statuses;
    const complete = final && Object.keys(statuses).length === 0;
    return { kind: "checked", answers, statuses, found, report, complete };
  }

  /** What is wrong with a value's type or form for this field, if anything. */
  async shapeProblem(node: Node, value: unknown): Promise<string | undefined> {
    switch (node.kind) {
      case "group":
        return typeof value === "object" && !Array.isArray(value) ? undefined : "must be an object";
      case "list":
        return Array.isArray(value) ? undefined : "must be a list";
      case "number":
        return typeof value === "number" && Number.isFinite(value) ? undefined : "must be a number";
      case "boolean":
        return typeof value === "boolean" ? undefined : "must be true or false";
      case "date":
        return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) ? undefined : "must be a date, YYYY-MM-DD";
      case "choice":
        return (node.choices ?? []).includes(value as string) ? undefined : `must be one of ${(node.choices ?? []).map((c) => JSON.stringify(c)).join(", ")}`;
      case "structured":
        return undefined;
      case "file": {
        if (typeof value !== "string") return "must be a file path";
        if (!value.startsWith("output/") || value.split("/").includes("..")) return "must be a path under output/";
        return (await this.options.fileExists(value)) ? undefined : `file ${value} doesn't exist`;
      }
      default:
        return typeof value === "string" || (node.lookup && typeof value === "number") ? undefined : "must be text";
    }
  }

  private async run(fn: () => ValidateResult | Promise<ValidateResult>, base: string): Promise<Outcome> {
    const timeoutMs = this.options.timeoutMs ?? 30_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        Promise.resolve().then(fn),
        new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), timeoutMs))),
      ]);
      if (result === "timeout") return { kind: "timeout" };
      if (result === true) return { kind: "ok" };
      if (typeof result === "string") return { kind: "problems", problems: [{ path: "", problem: result }] };
      if (Array.isArray(result)) return result.length === 0 ? { kind: "ok" } : { kind: "problems", problems: result.map((p) => ({ path: p.path ?? "", problem: p.problem })) };
      return { kind: "problems", problems: [{ path: "", problem: `validate returned ${JSON.stringify(result)}; expected true, a message or problems` }] };
    } catch (error) {
      void base;
      return { kind: "threw", error };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export function label(s: Status): string {
  return s.state === "invalid" ? s.message : s.state === "required" ? s.message : `${s.state === "couldnt" ? "" : `${s.state}: `}${s.message}`;
}

function join(base: string, key: string): string {
  return base ? `${base}.${key}` : key;
}

function stack(error: unknown): string {
  return (error as Error)?.stack ?? String(error);
}

function segments(path: string): (string | number)[] {
  const out: (string | number)[] = [];
  for (const part of path.split(".")) {
    const m = /^([^[]*)((?:\[\d+\])*)$/.exec(part);
    if (!m) continue;
    if (m[1]) out.push(m[1]);
    for (const idx of m[2]!.matchAll(/\[(\d+)\]/g)) out.push(Number(idx[1]));
  }
  return out;
}

export function getAt(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const s of segments(path)) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = (cur as Record<string | number, unknown>)[s];
  }
  return cur;
}

export function setAt(obj: unknown, path: string, value: unknown): void {
  const segs = segments(path);
  let cur = obj as Record<string | number, unknown>;
  for (const [i, s] of segs.slice(0, -1).entries()) {
    if (cur[s] === null || typeof cur[s] !== "object") cur[s] = typeof segs[i + 1] === "number" ? [] : {};
    cur = cur[s] as Record<string | number, unknown>;
  }
  cur[segs.at(-1)!] = value;
}

/** A read-only view that records every path read. */
function track(value: unknown, path: string, reads: Map<string, string>): any {
  if (value === null || typeof value !== "object") return value;
  return new Proxy(value as object, {
    get(target, prop, receiver) {
      if (typeof prop === "symbol") return Reflect.get(target, prop, receiver);
      if (Array.isArray(target) && (prop === "length" || typeof (target as never)[prop] === "function" && !/^\d+$/.test(prop))) {
        if (prop === "length" && path) reads.set(path, hash(target));
        return Reflect.get(target, prop, receiver);
      }
      const child = Array.isArray(target) && /^\d+$/.test(prop) ? `${path}[${prop}]` : join(path, prop);
      const v = (target as Record<string, unknown>)[prop];
      reads.set(child, hash(v));
      return track(v, child, reads);
    },
    set() {
      throw new Error("answers are read-only in rules");
    },
  });
}

/** A field that isn't optional. */
function isRequired(root: Node, path: string): boolean {
  let node: Node | undefined = root;
  for (const s of segments(path)) node = typeof s === "number" ? node?.item : node?.kind === "group" ? node.fields?.[s] : undefined;
  return node !== undefined && !node.isOptional;
}

function isField(root: Node, path: string): boolean {
  const p = patternOf(path);
  const visit = (node: Node, at: string): boolean => {
    if (at === p) return true;
    if (node.kind === "group") return Object.entries(node.fields ?? {}).some(([n, c]) => visit(c, join(at, n)));
    if (node.kind === "list" && node.item) return visit(node.item, `${at}[]`);
    return false;
  };
  return visit(root, "");
}

/** The nearest field at or above a read path, for messages. */
function owner(root: Node, path: string): string {
  let p = path;
  while (p && !isField(root, p)) p = p.includes(".") ? p.slice(0, p.lastIndexOf(".")) : "";
  return p || path;
}

function hasEmptyOptionalAncestor(root: Node, path: string, answers: unknown): boolean {
  const segs = path.split(".");
  for (let i = 1; i < segs.length; i++) {
    const ancestor = segs.slice(0, i).join(".");
    if (EMPTY(getAt(answers, ancestor))) {
      let node: Node | undefined = root;
      for (const s of segments(ancestor)) node = typeof s === "number" ? node?.item : node?.fields?.[s];
      if (node?.isOptional) return true;
    }
  }
  return false;
}
