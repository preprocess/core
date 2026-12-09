import { arr, nullable, num, str, unknown, type Schema } from "@earendil-works/pi-schema";

/** The kinds of field an answer, a metadata shape or a tool input can hold. */
export type FieldKind = "text" | "number" | "file" | "list" | "formatted" | "structured";

/** One typed field. `T` is the value's TypeScript type. */
export interface Field<T = unknown> {
  readonly kind: FieldKind;
  /** JSON Schema of a value, as pi-schema builds it. */
  readonly schema: Schema<T>;
  readonly description?: string;
  /** For a list: the field each item is. */
  readonly item?: Field;
}

export type Fields = Record<string, Field>;

/** The value type of a set of fields. */
export type ValuesOf<F extends Fields> = { [K in keyof F]: F[K] extends Field<infer T> ? T : never };

type Opts = { description?: string };

function make<T>(kind: FieldKind, schema: Schema<T>, opts?: Opts, item?: Field): Field<T> {
  return { kind, schema, ...(opts?.description ? { description: opts.description } : {}), ...(item ? { item } : {}) };
}

/** Field builders. A file is a path relative to the case folder, such as `output/report.pdf`. */
export const field = {
  text: (opts?: Opts) => make<string>("text", str(opts), opts),
  number: (opts?: Opts) => make<number>("number", num(opts), opts),
  file: (opts?: Opts) => make<string>("file", str({ ...opts, description: opts?.description ?? "Path of a file the agent made, under output/" }), opts),
  list: <T>(item: Field<T>, opts?: Opts) => make<T[]>("list", arr(item.schema, opts), opts, item),
  formatted: (opts?: Opts) => make<string>("formatted", str({ ...opts, description: opts?.description ?? "Markdown" }), opts),
  structured: (opts?: Opts) => make<unknown>("structured", unknown(opts), opts),
};

/** The schema of a whole answers object while the agent works: every field may still be null. */
export function draftSchema(fields: Fields): Schema<Record<string, unknown>> {
  const props: Record<string, Schema> = {};
  for (const [name, f] of Object.entries(fields)) props[name] = nullable(f.schema as Schema<unknown>);
  return { type: "object", properties: props, required: Object.keys(props), additionalProperties: false } as unknown as Schema<Record<string, unknown>>;
}

/** A short description of the fields, for the agent and for people. */
export function describeFields(fields: Fields): Record<string, { kind: FieldKind; description?: string; item?: FieldKind }> {
  const out: Record<string, { kind: FieldKind; description?: string; item?: FieldKind }> = {};
  for (const [name, f] of Object.entries(fields)) {
    out[name] = { kind: f.kind, ...(f.description ? { description: f.description } : {}), ...(f.item ? { item: f.item.kind } : {}) };
  }
  return out;
}

/** With no schema written, the answer is one text result (plus any files in output/). */
export const DEFAULT_ANSWERS = { result: field.text({ description: "The result" }) } satisfies Fields;
