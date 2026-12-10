import type { ToolContext } from "./agent.ts";

export type Kind = "group" | "list" | "text" | "number" | "boolean" | "date" | "file" | "formatted" | "structured" | "choice";

/** What a field's `validate` returns: `true`, a message, or problems pointed at paths under the field. */
export type ValidateResult = true | string | readonly { path?: string; problem: string }[];

export interface RuleContext<A = any, I = any> {
  /** The whole answer. A lookup field's value here is the item its lookup found. */
  readonly answers: A;
  /** The list item this field sits in, for fields inside a list. */
  readonly item: I;
  /** The item a lookup found for this field's value, for lookup fields. */
  readonly found: any;
  /** Everything the named tool returned in this case, oldest first. */
  produced(tool: string): any[];
  readonly metadata: Readonly<Record<string, unknown>>;
  secret(name: string): string;
}

export interface Lookup<I extends Record<string, Node> = Record<string, Node>, T = any> {
  /** The lookup's inputs, which the agent passes to the lookup tool. */
  readonly input: I;
  readonly run: (input: Values<I>, ctx: ToolContext & { answers: any }) => T[] | Promise<T[]>;
  /** The value the agent writes into the answers for an item. */
  readonly key: (item: T) => string | number;
  /** Name of the results file under results/. Default: the field path and a counter. */
  readonly file?: (input: Values<I>) => string;
  /** How results are written. Default: one JSON object per line. */
  readonly format?: (items: T[]) => string;
  /** Text returned to the agent with the file's path. */
  readonly hint?: string | ((input: Values<I>, items: T[]) => string);
}

export interface Node<T = unknown, R = T> {
  readonly kind: Kind;
  readonly description?: string;
  readonly isOptional: boolean;
  readonly choices?: readonly string[];
  readonly fields?: Record<string, Node>;
  readonly item?: Node;
  readonly lookup?: Lookup<any, any>;
  /** For lookup fields: only values the lookup found in this case are valid. Default true. */
  readonly strict: boolean;
  readonly validate?: (value: any, ctx: RuleContext) => ValidateResult | Promise<ValidateResult>;
  /** Named rules across fields. Root group only. */
  readonly checks?: Record<string, (ctx: RuleContext) => ValidateResult | Promise<ValidateResult>>;
  /** Type-only: the value in answers.json (`T`) and in rules (`R`). */
  readonly __types?: { file: T; rule: R };
  optional(): Node<T | undefined, R | undefined>;
  describe(description: string): Node<T, R>;
}

export type Fields = Record<string, Node<any, any>>;
/** Values as written in answers.json. */
export type Values<F extends Fields> = { [K in keyof F]: F[K] extends Node<infer T, any> ? T : never };
/** Values as rules see them: lookup fields hold the found item. */
export type RuleValues<F extends Fields> = { [K in keyof F]: F[K] extends Node<any, infer R> ? R : never };
export type RuleOf<N> = N extends Node<any, infer R> ? R : never;

interface Options<T, R> {
  readonly description?: string;
  readonly optional?: boolean;
  readonly validate?: (value: R, ctx: RuleContext) => ValidateResult | Promise<ValidateResult>;
}

function make<T, R>(kind: Kind, props: Record<string, unknown>): Node<T, R> {
  const { optional, describe: _d, ...rest } = props;
  const data = { kind, isOptional: false, strict: true, ...rest, ...(optional === true ? { isOptional: true } : {}) };
  return {
    ...data,
    optional() {
      return make(kind, { ...data, isOptional: true }) as never;
    },
    describe(description: string) {
      return make(kind, { ...data, description }) as never;
    },
  } as unknown as Node<T, R>;
}

type Scalar<T> = <L = never, I extends Fields = Fields>(
  opts?: Options<T, [L] extends [never] ? T : L> & { lookup?: Lookup<I, L>; strict?: boolean },
) => Node<T, [L] extends [never] ? T : L>;

const scalar =
  <T>(kind: Kind): Scalar<T> =>
  (opts = {}) =>
    make(kind, opts as never);

export const schema = {
  group: <F extends Fields>(
    fields: F,
    opts: Options<Values<F>, RuleValues<F>> & { checks?: Record<string, (ctx: RuleContext<RuleValues<F>>) => ValidateResult | Promise<ValidateResult>> } = {},
  ): Node<Values<F>, RuleValues<F>> => make("group", { ...opts, fields } as never),
  list: <N extends Node<any, any>>(item: N, opts: Options<any, any> = {}): Node<(N extends Node<infer T, any> ? T : never)[], RuleOf<N>[]> =>
    make("list", { ...opts, item } as never),
  text: scalar<string>("text"),
  number: scalar<number>("number"),
  boolean: scalar<boolean>("boolean"),
  /** YYYY-MM-DD. */
  date: scalar<string>("date"),
  /** A path under output/ to a file the agent made. */
  file: scalar<string>("file"),
  /** Markdown. */
  formatted: scalar<string>("formatted"),
  structured: scalar<unknown>("structured"),
  choice: <const C extends readonly string[]>(choices: C, opts: Options<C[number], C[number]> = {}): Node<C[number], C[number]> =>
    make("choice", { ...opts, choices } as never),
};

/** With no schema written, the answer is one text result. */
export const DEFAULT_ANSWERS = schema.group({ result: schema.text({ description: "The result" }) });

// ---- Walking a schema -----------------------------------------------------------------------

export interface FieldRef {
  /** Path with list indexes as `[]`, such as `damage[].part`. */
  readonly pattern: string;
  readonly node: Node;
}

/** Every field in the schema, depth first, with its path pattern. */
export function fieldsOf(root: Node, base = ""): FieldRef[] {
  const out: FieldRef[] = [];
  const visit = (node: Node, path: string) => {
    if (path) out.push({ pattern: path, node });
    if (node.kind === "group") for (const [name, child] of Object.entries(node.fields ?? {})) visit(child, path ? `${path}.${name}` : name);
    if (node.kind === "list" && node.item) visit(node.item, `${path}[]`);
  };
  visit(root, base);
  return out;
}

export function nodeAt(root: Node, pattern: string): Node | undefined {
  return fieldsOf(root).find((f) => f.pattern === pattern)?.node;
}

/** `damage[2].part` → `damage[].part`. */
export function patternOf(path: string): string {
  return path.replace(/\[\d+\]/g, "[]");
}

// ---- answers.d.ts ------------------------------------------------------------------------------

/** The schema as a TypeScript interface, for the agent to read. */
export function declarations(root: Node): string {
  const lines = ["// The answers to fill in, in answers.json. Generated from the agent's schema. Read-only.", ""];
  const doc = (node: Node, path: string, indent: string): string[] => {
    const notes: string[] = [];
    if (node.description) notes.push(node.description);
    if (node.kind === "date") notes.push("YYYY-MM-DD");
    if (node.kind === "file") notes.push("A path to a file under output/");
    if (node.kind === "formatted") notes.push("Markdown");
    if (node.lookup) {
      const inputs = Object.entries(node.lookup.input as Fields).map(([k, n]) => `${k}${n.isOptional ? "?" : ""}`);
      notes.push(`Fill with: lookup({ field: "${path}"${inputs.length ? `, ${inputs.join(", ")}` : ""} })`);
    }
    return notes.length ? [`${indent}/** ${notes.join(". ")} */`] : [];
  };
  const type = (node: Node, path: string, indent: string): string => {
    switch (node.kind) {
      case "group": {
        const inner = Object.entries(node.fields ?? {}).flatMap(([name, child]) => {
          const p = path ? `${path}.${name}` : name;
          return [...doc(child, p, indent + "  "), `${indent}  ${name}${child.isOptional ? "?" : ""}: ${type(child, p, indent + "  ")};`];
        });
        return `{\n${inner.join("\n")}\n${indent}}`;
      }
      case "list":
        return `Array<${type(node.item!, `${path}[]`, indent)}>`;
      case "number":
        return "number";
      case "boolean":
        return "boolean";
      case "structured":
        return "unknown";
      case "choice":
        return (node.choices ?? []).map((c) => JSON.stringify(c)).join(" | ");
      default:
        return "string";
    }
  };
  lines.push(`export interface Answers ${type(root, "", "")}`);
  return lines.join("\n") + "\n";
}

/** JSON Schema of a node, for tool parameters. */
export function jsonSchema(node: Node): Record<string, unknown> {
  const d = node.description ? { description: node.description } : {};
  switch (node.kind) {
    case "group": {
      const fields = Object.entries(node.fields ?? {});
      return {
        type: "object",
        ...d,
        properties: Object.fromEntries(fields.map(([k, n]) => [k, jsonSchema(n)])),
        required: fields.filter(([, n]) => !n.isOptional).map(([k]) => k),
        additionalProperties: false,
      };
    }
    case "list":
      return { type: "array", ...d, items: jsonSchema(node.item!) };
    case "number":
      return { type: "number", ...d };
    case "boolean":
      return { type: "boolean", ...d };
    case "choice":
      return { type: "string", enum: [...(node.choices ?? [])], ...d };
    case "structured":
      return { ...d };
    case "date":
      return { type: "string", format: "date", ...d };
    default:
      return { type: "string", ...d };
  }
}
