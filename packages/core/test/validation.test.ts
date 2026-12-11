import { describe, expect, it } from "vitest";
import { declarations, schema } from "../src/index.ts";
import { Validator } from "../src/validation.ts";

const opts = (extra: Partial<ConstructorParameters<typeof Validator>[1]> = {}) => ({
  metadata: {},
  found: async () => undefined,
  produced: () => [],
  secret: () => "",
  fileExists: async () => true,
  ...extra,
});

const policies: Record<string, { number: string; start: string; end: string; status: string; deductible: number }> = {
  "P-1": { number: "P-1", start: "2026-06-01", end: "2027-05-31", status: "active", deductible: 100 },
  "P-2": { number: "P-2", start: "2026-01-01", end: "2026-12-31", status: "cancelled", deductible: 0 },
};

const claim = () => {
  let calls = 0;
  const root = schema.group(
    {
      policy: schema.text({
        description: "The policy number",
        lookup: { input: { number: schema.text() }, run: async () => [], key: (p: { number: string }) => p.number },
        validate: (_n, { found }) => found.status === "active" || `Policy is ${found.status}`,
      }),
      incidentDate: schema.date({
        validate: (d, { answers }) => {
          calls++;
          return (d >= answers.policy.start && d <= answers.policy.end) || "Outside the policy period";
        },
      }),
      damage: schema.list(
        schema.group({
          description: schema.text(),
          price: schema.number({ validate: (p, { item }) => p > 0 || `${item.description} needs a price above 0` }),
        }),
      ),
      decision: schema.choice(["approve", "deny"]),
      denialReason: schema.formatted().optional(),
      ticket: schema.text({ optional: true, validate: (id, { produced }) => produced("createTicket").some((t: { id: string }) => t.id === id) || "Use the id createTicket returned" }),
      payout: schema.number(),
    },
    {
      checks: {
        denialHasReason: ({ answers }) => answers.decision !== "deny" || !!answers.denialReason || "Give a denial reason",
        payoutAddsUp: ({ answers }) =>
          answers.payout === answers.damage.reduce((s: number, d: { price: number }) => s + d.price, 0) - answers.policy.deductible || "payout = damage total minus the deductible",
      },
    },
  );
  return { root, calls: () => calls };
};
const found = async (pattern: string, key: string | number) => (pattern === "policy" ? policies[String(key)] : undefined);

describe("progressive validation", () => {
  it("doesn't count empty fields as problems while the agent works", async () => {
    const v = new Validator(claim().root, opts({ found }));
    const pass = await v.pass(JSON.stringify({ policy: null, incidentDate: null }));
    expect(pass.kind === "checked" && pass.statuses).toEqual({});
  });

  it("checks types and choices, and lists unknown fields", async () => {
    const v = new Validator(claim().root, opts({ found }));
    const pass = await v.pass(JSON.stringify({ payout: "12", decision: "maybe", extra: 1, incidentDate: "11/03/2026" }));
    if (pass.kind !== "checked") throw new Error();
    expect(pass.statuses.payout?.message).toBe("must be a number");
    expect(pass.statuses.decision?.message).toMatch(/must be one of "approve", "deny"/);
    expect(pass.statuses.extra?.message).toMatch(/isn't a field/);
    expect(pass.statuses.incidentDate?.message).toMatch(/YYYY-MM-DD/);
  });

  it("only accepts lookup values a lookup found, and gives rules the found item", async () => {
    const v = new Validator(claim().root, opts({ found }));
    let pass = await v.pass(JSON.stringify({ policy: "P-9" }));
    if (pass.kind !== "checked") throw new Error();
    expect(pass.statuses.policy?.message).toMatch(/isn't among the values a lookup returned/);
    pass = await v.pass(JSON.stringify({ policy: "P-2" }));
    if (pass.kind !== "checked") throw new Error();
    expect(pass.statuses.policy?.message).toBe("Policy is cancelled");
    pass = await v.pass(JSON.stringify({ policy: "P-1" }));
    if (pass.kind !== "checked") throw new Error();
    expect(pass.statuses.policy).toBeUndefined();
    expect(pass.found.policy).toEqual(policies["P-1"]);
  });

  it("blocks a field whose rule reads an invalid field, then unblocks it", async () => {
    const v = new Validator(claim().root, opts({ found }));
    let pass = await v.pass(JSON.stringify({ policy: "P-9", incidentDate: "2026-07-01" }));
    if (pass.kind !== "checked") throw new Error();
    expect(pass.statuses.incidentDate).toEqual({ state: "blocked", message: "needs a valid policy first" });
    pass = await v.pass(JSON.stringify({ policy: "P-1", incidentDate: "2026-07-01" }));
    if (pass.kind !== "checked") throw new Error();
    expect(pass.statuses).toEqual({});
    expect(pass.report).toEqual(expect.arrayContaining(["policy: ok now", "incidentDate: ok now"]));
  });

  it("doesn't call a rule that read an empty field a crash: silent while working, blocked at the end", async () => {
    const v = new Validator(claim().root, opts({ found }));
    let pass = await v.pass(JSON.stringify({ incidentDate: "2026-07-01" }));
    if (pass.kind !== "checked") throw new Error();
    expect(pass.statuses.incidentDate).toBeUndefined();
    pass = await v.pass(JSON.stringify({ incidentDate: "2026-07-01" }), { final: true });
    if (pass.kind !== "checked") throw new Error();
    expect(pass.statuses.incidentDate).toEqual({ state: "blocked", message: "needs policy first" });
    expect(pass.statuses.policy?.state).toBe("required");
  });

  it("re-runs a rule only when its value or something it read changed", async () => {
    const c = claim();
    const v = new Validator(c.root, opts({ found }));
    await v.pass(JSON.stringify({ policy: "P-1", incidentDate: "2026-07-01" }));
    await v.pass(JSON.stringify({ policy: "P-1", incidentDate: "2026-07-01", payout: 5 }));
    expect(c.calls()).toBe(1);
    const pass = await v.pass(JSON.stringify({ policy: "P-2", incidentDate: "2026-07-01" }));
    expect(c.calls()).toBe(2);
    if (pass.kind !== "checked") throw new Error();
    expect(pass.statuses.incidentDate?.state).toBe("blocked");
  });

  it("validates list items with their item, and points problems at their path", async () => {
    const v = new Validator(claim().root, opts({ found }));
    const pass = await v.pass(JSON.stringify({ damage: [{ description: "bumper", price: 10 }, { description: "door", price: 0 }] }));
    if (pass.kind !== "checked") throw new Error();
    expect(pass.statuses["damage[1].price"]?.message).toBe("door needs a price above 0");
    expect(pass.statuses["damage[0].price"]).toBeUndefined();
  });

  it("runs checks across fields and requires every non-optional field at the end", async () => {
    const v = new Validator(claim().root, opts({ found }));
    const answers = { policy: "P-1", incidentDate: "2026-07-01", damage: [{ description: "bumper", price: 300 }], decision: "deny", payout: 100 };
    let pass = await v.pass(JSON.stringify(answers), { final: true });
    if (pass.kind !== "checked") throw new Error();
    expect(pass.statuses["checks.denialHasReason"]?.message).toBe("Give a denial reason");
    expect(pass.statuses["checks.payoutAddsUp"]?.message).toMatch(/payout/);
    expect(pass.complete).toBe(false);
    pass = await v.pass(JSON.stringify({ ...answers, denialReason: "Not covered", payout: 200 }), { final: true });
    if (pass.kind !== "checked") throw new Error();
    expect(pass.statuses).toEqual({});
    expect(pass.complete).toBe(true);
    pass = await v.pass(JSON.stringify({ policy: "P-1" }), { final: true });
    if (pass.kind !== "checked") throw new Error();
    expect(pass.statuses.payout).toEqual({ state: "required", message: "is required" });
    expect(pass.statuses.denialReason).toBeUndefined();
  });

  it("checks values against what a tool produced", async () => {
    const v = new Validator(claim().root, opts({ found, produced: (t) => (t === "createTicket" ? [{ id: "T-1" }] : []) }));
    let pass = await v.pass(JSON.stringify({ ticket: "T-9" }));
    if (pass.kind !== "checked") throw new Error();
    expect(pass.statuses.ticket?.message).toBe("Use the id createTicket returned");
    pass = await v.pass(JSON.stringify({ ticket: "T-1" }));
    if (pass.kind !== "checked") throw new Error();
    expect(pass.statuses.ticket).toBeUndefined();
  });

  it("reports a crash in validation code that read nothing empty or invalid", async () => {
    const root = schema.group({ a: schema.text({ validate: () => { throw new Error("boom"); } }) });
    const pass = await new Validator(root, opts()).pass(JSON.stringify({ a: "x" }));
    expect(pass.kind).toBe("crashed");
  });

  it("treats a timeout as couldn't validate", async () => {
    const root = schema.group({ a: schema.text({ validate: () => new Promise(() => {}) }) });
    const pass = await new Validator(root, opts({ timeoutMs: 50 })).pass(JSON.stringify({ a: "x" }));
    if (pass.kind !== "checked") throw new Error();
    expect(pass.statuses.a?.state).toBe("couldnt");
  });
});

describe("answers.d.ts", () => {
  it("renders the schema as a TypeScript interface", () => {
    const d = declarations(claim().root);
    expect(d).toContain("export interface Answers {");
    expect(d).toContain('/** The policy number. Fill with: lookup({ field: "policy", number }) */');
    expect(d).toContain("incidentDate: string;");
    expect(d).toContain('decision: "approve" | "deny";');
    expect(d).toContain("denialReason?: string;");
    expect(d).toContain("damage: Array<{");
  });
});

describe("fixes from PLAT-280", () => {
  it("doesn't block a check on paths it reported itself", async () => {
    const root = schema.group({ a: schema.number(), b: schema.number() }, { checks: { sum: ({ answers }) => answers.a + answers.b === 10 || [{ path: "b", problem: "a + b must be 10" }] } });
    const pass = await new Validator(root, opts()).pass(JSON.stringify({ a: 3, b: 3 }));
    if (pass.kind !== "checked") throw new Error();
    expect(pass.statuses.b).toEqual({ state: "invalid", message: "a + b must be 10" });
  });

  it("re-runs a rule that reads produced() when the tool produces more", async () => {
    const quotes: { price: number }[] = [];
    const root = schema.group({ price: schema.number({ validate: (p, { produced }) => produced("quote").some((q: { price: number }) => q.price === p) || "Get a quote first" }) });
    const v = new Validator(root, opts({ produced: () => quotes }));
    let pass = await v.pass(JSON.stringify({ price: 7 }));
    if (pass.kind !== "checked") throw new Error();
    expect(pass.statuses.price?.message).toBe("Get a quote first");
    quotes.push({ price: 7 });
    pass = await v.pass(JSON.stringify({ price: 7 }));
    if (pass.kind !== "checked") throw new Error();
    expect(pass.statuses.price).toBeUndefined();
  });
});

describe("empty groups", () => {
  it("reports an empty required group once, not each field inside it", async () => {
    const root = schema.group({ vendor: schema.group({ name: schema.text(), address: schema.text(), taxId: schema.text() }), total: schema.number() });
    const pass = await new Validator(root, opts()).pass(JSON.stringify({ vendor: null, total: 5 }), { final: true });
    expect(pass.kind === "checked" && pass.statuses).toEqual({ vendor: { state: "required", message: "is required" } });
  });
});
