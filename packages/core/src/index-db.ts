import { Kysely, sql, type Dialect } from "kysely";
import { Migrator, type Migration } from "kysely/migration";
import type { Approver } from "./agent.ts";
import type { Recipient } from "./plugs.ts";

/** The cross-case tables the core owns. */
export interface IndexTables {
  cases: {
    id: string;
    agent: string;
    status: string;
    waiting_reason: string | null;
    waiting_detail: string | null;
    /** When a case waiting on time wakes, in ms. */
    wake_at: number | null;
    /** JSON: who the case waits on — approvers of pending approvals and sign-off, recipients of open calls. */
    waiting_on: string;
    started_by: string;
    started_at: number;
    updated_at: number;
    answers: string;
    answers_version: number;
    /** Lower-cased text for search: metadata and answers. */
    search: string;
  };
  case_metadata: { case_id: string; key: string; value: string };
  team_messages: {
    id: string;
    case_id: string;
    by_id: string;
    by_name: string | null;
    text: string;
    /** JSON list of Recipients. */
    mentions: string;
    at: number;
  };
  memories: {
    id: string;
    agent: string;
    text: string;
    why: string;
    /** proposed, approved, refused or removed. */
    status: string;
    case_id: string;
    proposed_at: number;
    /** Who approved, refused or removed it: a person's id, or "automatic". */
    decided_by: string | null;
    decided_at: number | null;
  };
}

export type WaitingOn = Approver | Recipient;

const migrations: Record<string, Migration> = {
  "001_cases": {
    async up(db: Kysely<any>) {
      await db.schema
        .createTable("cases")
        .addColumn("id", "text", (c) => c.primaryKey())
        .addColumn("agent", "text", (c) => c.notNull())
        .addColumn("status", "text", (c) => c.notNull())
        .addColumn("waiting_reason", "text")
        .addColumn("waiting_detail", "text")
        .addColumn("waiting_on", "text", (c) => c.notNull())
        .addColumn("started_by", "text", (c) => c.notNull())
        .addColumn("started_at", "bigint", (c) => c.notNull())
        .addColumn("updated_at", "bigint", (c) => c.notNull())
        .addColumn("answers", "text", (c) => c.notNull())
        .addColumn("answers_version", "integer", (c) => c.notNull())
        .addColumn("search", "text", (c) => c.notNull())
        .execute();
      await db.schema.createIndex("cases_agent_status").on("cases").columns(["agent", "status"]).execute();
      await db.schema.createIndex("cases_updated").on("cases").column("updated_at").execute();
      await db.schema
        .createTable("case_metadata")
        .addColumn("case_id", "text", (c) => c.notNull())
        .addColumn("key", "text", (c) => c.notNull())
        .addColumn("value", "text", (c) => c.notNull())
        .addPrimaryKeyConstraint("case_metadata_pk", ["case_id", "key"])
        .execute();
      await db.schema.createIndex("case_metadata_kv").on("case_metadata").columns(["key", "value"]).execute();
    },
  },
  "002_memories": {
    async up(db: Kysely<any>) {
      await db.schema
        .createTable("memories")
        .addColumn("id", "text", (c) => c.primaryKey())
        .addColumn("agent", "text", (c) => c.notNull())
        .addColumn("text", "text", (c) => c.notNull())
        .addColumn("why", "text", (c) => c.notNull())
        .addColumn("status", "text", (c) => c.notNull())
        .addColumn("case_id", "text", (c) => c.notNull())
        .addColumn("proposed_at", "bigint", (c) => c.notNull())
        .addColumn("decided_by", "text")
        .addColumn("decided_at", "bigint")
        .execute();
      await db.schema.createIndex("memories_agent_status").on("memories").columns(["agent", "status"]).execute();
    },
  },
  "003_team_chat": {
    async up(db: Kysely<any>) {
      await db.schema
        .createTable("team_messages")
        .addColumn("id", "text", (c) => c.primaryKey())
        .addColumn("case_id", "text", (c) => c.notNull())
        .addColumn("by_id", "text", (c) => c.notNull())
        .addColumn("by_name", "text")
        .addColumn("text", "text", (c) => c.notNull())
        .addColumn("mentions", "text", (c) => c.notNull())
        .addColumn("at", "bigint", (c) => c.notNull())
        .execute();
      await db.schema.createIndex("team_messages_case").on("team_messages").columns(["case_id", "at"]).execute();
    },
  },
  "004_wake_at": {
    async up(db: Kysely<any>) {
      await db.schema.alterTable("cases").addColumn("wake_at", "bigint").execute();
      await db.schema.createIndex("cases_wake_at").on("cases").column("wake_at").execute();
    },
  },
};

/** Opens the index on a dialect and brings its tables up to date. */
export async function openIndex(dialect: Dialect): Promise<Kysely<IndexTables>> {
  const db = new Kysely<IndexTables>({ dialect });
  const migrator = new Migrator({
    db,
    provider: { getMigrations: async () => migrations },
    migrationTableName: "preprocess_migrations",
    migrationLockTableName: "preprocess_migrations_lock",
  });
  const { error } = await migrator.migrateToLatest();
  if (error) throw error;
  return db;
}

export interface CaseRow {
  readonly id: string;
  readonly agent: string;
  readonly status: string;
  readonly waiting?: { readonly reason: string; readonly detail?: string; readonly until?: number };
  readonly waitingOn: readonly WaitingOn[];
  readonly startedBy: string;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly metadata: Record<string, unknown>;
  readonly answers: Record<string, unknown>;
  readonly answersVersion: number;
}

export async function upsertCase(db: Kysely<IndexTables>, row: CaseRow): Promise<void> {
  const values = {
    id: row.id,
    agent: row.agent,
    status: row.status,
    waiting_reason: row.waiting?.reason ?? null,
    waiting_detail: row.waiting?.detail ?? null,
    wake_at: row.waiting?.until ?? null,
    waiting_on: JSON.stringify(row.waitingOn),
    started_by: row.startedBy,
    started_at: row.startedAt,
    updated_at: row.updatedAt,
    answers: JSON.stringify(row.answers),
    answers_version: row.answersVersion,
    search: `${JSON.stringify(row.metadata)} ${JSON.stringify(row.answers)}`.toLowerCase(),
  };
  await db.transaction().execute(async (tx) => {
    await tx
      .insertInto("cases")
      .values(values)
      .onConflict((oc) => oc.column("id").doUpdateSet({ ...values, started_at: sql`cases.started_at` as never }))
      .execute();
    await tx.deleteFrom("case_metadata").where("case_id", "=", row.id).execute();
    const meta = Object.entries(row.metadata).filter(([, v]) => v !== null && typeof v !== "object");
    if (meta.length > 0) await tx.insertInto("case_metadata").values(meta.map(([key, v]) => ({ case_id: row.id, key, value: JSON.stringify(v) }))).execute();
  });
}

export interface CaseQuery {
  readonly id?: string;
  readonly agent?: string;
  readonly status?: string;
  readonly waitingReason?: string;
  readonly startedBy?: string;
  /** Metadata fields that must equal these values. A number or boolean also matches the same text, so 42 finds "42". */
  readonly metadata?: Record<string, string | number | boolean>;
  /** Text that must appear in the metadata or answers. */
  readonly text?: string;
  readonly limit?: number;
  /** `updatedAt` of the last row of the previous page. */
  readonly before?: number;
}

export async function queryCases(db: Kysely<IndexTables>, q: CaseQuery): Promise<CaseRow[]> {
  let query = db.selectFrom("cases").selectAll("cases");
  if (q.id) query = query.where("cases.id", "=", q.id);
  if (q.agent) query = query.where("cases.agent", "=", q.agent);
  if (q.status) query = query.where("cases.status", "=", q.status);
  if (q.waitingReason) query = query.where("cases.waiting_reason", "=", q.waitingReason);
  if (q.startedBy) query = query.where("cases.started_by", "=", q.startedBy);
  if (q.text) query = query.where("cases.search", "like", `%${q.text.toLowerCase().replace(/[%_]/g, "")}%`);
  if (q.before !== undefined) query = query.where("cases.updated_at", "<", q.before);
  for (const [key, value] of Object.entries(q.metadata ?? {})) {
    query = query.where(({ exists, selectFrom }) =>
      exists(selectFrom("case_metadata").select("case_metadata.case_id").whereRef("case_metadata.case_id", "=", "cases.id").where("case_metadata.key", "=", key).where("case_metadata.value", "in", [...new Set([JSON.stringify(value), JSON.stringify(String(value))])])),
    );
  }
  const rows = await query.orderBy("cases.updated_at", "desc").limit(q.limit ?? 50).execute();
  const ids = rows.map((r) => r.id);
  const meta = ids.length ? await db.selectFrom("case_metadata").selectAll().where("case_id", "in", ids).execute() : [];
  return rows.map((r) => ({
    id: r.id,
    agent: r.agent,
    status: r.status,
    ...(r.waiting_reason ? { waiting: { reason: r.waiting_reason, ...(r.waiting_detail ? { detail: r.waiting_detail } : {}) } } : {}),
    waitingOn: JSON.parse(r.waiting_on),
    startedBy: r.started_by,
    startedAt: Number(r.started_at),
    updatedAt: Number(r.updated_at),
    metadata: Object.fromEntries(meta.filter((m) => m.case_id === r.id).map((m) => [m.key, JSON.parse(m.value)])),
    answers: JSON.parse(r.answers),
    answersVersion: Number(r.answers_version),
  }));
}

export interface Memory {
  readonly id: string;
  readonly agent: string;
  readonly text: string;
  readonly why: string;
  readonly status: "proposed" | "approved" | "refused" | "removed";
  readonly caseId: string;
  readonly proposedAt: number;
  readonly decidedBy?: string;
  readonly decidedAt?: number;
}

export async function queryMemories(db: Kysely<IndexTables>, agent: string, status?: Memory["status"]): Promise<Memory[]> {
  let q = db.selectFrom("memories").selectAll().where("agent", "=", agent);
  if (status) q = q.where("status", "=", status);
  const rows = await q.orderBy("proposed_at", "asc").execute();
  return rows.map((r) => ({
    id: r.id,
    agent: r.agent,
    text: r.text,
    why: r.why,
    status: r.status as Memory["status"],
    caseId: r.case_id,
    proposedAt: Number(r.proposed_at),
    ...(r.decided_by ? { decidedBy: r.decided_by } : {}),
    ...(r.decided_at ? { decidedAt: Number(r.decided_at) } : {}),
  }));
}

export interface TeamMessage {
  readonly id: string;
  readonly by: { readonly id: string; readonly name?: string };
  readonly text: string;
  readonly mentions: readonly Recipient[];
  readonly at: number;
}

/** Cases waiting on time whose wake-up is due. */
export async function dueWakes(db: Kysely<IndexTables>, now: number): Promise<string[]> {
  const rows = await db.selectFrom("cases").select("id").where("waiting_reason", "=", "time").where("wake_at", "<=", now).execute();
  return rows.map((r) => r.id);
}
