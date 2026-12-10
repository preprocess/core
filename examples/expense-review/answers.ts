import { schema, type Node } from "@preprocess/core";
import { findCategories, findEmployees, type Category, type Employee, type Tier } from "./company.ts";

const FINDINGS = ["within-policy", "over-limit", "not-reimbursable", "missing-receipt"] as const;
const DECISIONS = ["approve", "approve-partial", "reject", "return-to-employee"] as const;

const cents = (n: number) => Math.round(n * 100) / 100;
const same = (a: number, b: number) => Math.abs(a - b) < 0.005;

/** The most the policy pays for a line, or null without a limit. */
function capOf(category: Category, tier: Tier, units: number | undefined): number | null {
  return category.limit ? cents(category.limit[tier] * (units ?? 1)) : null;
}

const employee = schema.text({
  description: "The employee's id",
  lookup: {
    input: { employeeId: schema.text().optional(), name: schema.text().optional() },
    run: (input) => findEmployees(input),
    key: (e: Employee) => e.employeeId,
    file: ({ employeeId, name }) => `employees-${(employeeId ?? name ?? "all").replace(/[^A-Za-z0-9]+/g, "-")}`,
    hint: "One employee per line as JSON: employeeId, name, department, tier, leadsGroup (call group:<leadsGroup> for their managers), costCenter.",
  },
  validate: (_e, { found, metadata }) => found.employeeId === metadata.employeeId || `The report was filed by ${metadata.employeeId}, not ${found.employeeId}`,
});

const line = schema.group({
  receipt: schema.text({ description: "Where the line comes from: a file under input/, with #<row> for a row of a card export, such as input/card-export.csv#3" }),
  date: schema.date({
    description: "The date on the receipt",
    validate: (date, { answers, item }) => {
      if (["6100", "6160"].includes(item.category.code)) return true;
      const from = answers.trip ? answers.trip.departed : answers.period.from;
      const to = answers.trip ? answers.trip.returned : answers.period.to;
      return (date >= from && date <= to) || `${date} is outside the report's dates (${from} to ${to}); only airfare and conference fees may be booked earlier`;
    },
  }),
  merchant: schema.text(),
  description: schema.text({ description: "What was bought, in a few words" }),
  category: schema.text({
    description: "The expense category code",
    lookup: {
      input: { search: schema.text({ description: "Words from the category name, or a code; leave out to list them all" }).optional() },
      run: (input) => findCategories(input),
      key: (c: Category) => c.code,
      file: ({ search }) => `categories-${(search ?? "all").replace(/[^A-Za-z0-9]+/g, "-")}`,
      hint: "One category per line as JSON: code, name, limit (USD per unit by tier, null for none), per (item, night, person or day), reimbursable, attendeesRequired.",
    },
  }),
  original: schema.group({
    amount: schema.number({ description: "The amount on the receipt, tax and tip included" }),
    currency: schema.choice(["USD", "EUR", "GBP", "CAD"]),
  }),
  amountUsd: schema.number({
    description: "The original amount in USD, from the convert tool for other currencies",
    validate: (usd, { item, produced }) => {
      const { amount, currency } = item.original;
      if (currency === "USD") return same(usd, amount) || `must equal the original amount, ${amount}`;
      const done = produced("convert").find((c) => c.currency === currency && same(c.amount, amount) && c.date === item.date);
      if (!done) return `Convert ${amount} ${currency} on ${item.date} with the convert tool`;
      return same(usd, done.usd) || `convert returned ${done.usd} USD for this amount`;
    },
  }),
  units: schema.number({ description: "Nights for lodging, people for meals with others, days for travel meals. Leave out for a single item." }).optional(),
  attendees: schema.list(schema.text(), { description: "Name and company of everyone at a client or team meal" }).optional(),
  finding: schema.choice(FINDINGS, {
    validate: (finding, { item, answers }) => {
      const category: Category = item.category;
      if (!category.reimbursable) return finding === "not-reimbursable" || `${category.name} isn't reimbursable: the finding is "not-reimbursable"`;
      if (category.per !== "item" && !item.units) return `${category.name} is limited per ${category.per}: fill in units`;
      const cap = capOf(category, answers.employee.tier, item.units);
      if (finding === "within-policy" && cap !== null && item.amountUsd > cap + 0.005) return `${item.amountUsd} USD is over the ${category.name} limit of ${cap} USD: the finding is "over-limit"`;
      if (finding === "over-limit" && (cap === null || item.amountUsd <= cap + 0.005)) return `isn't over the limit (${cap === null ? "none" : `${cap} USD`})`;
      return true;
    },
  }),
  reimburse: schema.number({
    description: "USD to pay back for this line",
    validate: (usd, { item, answers }) => {
      if (usd < 0 || usd > item.amountUsd + 0.005) return `must be between 0 and amountUsd (${item.amountUsd})`;
      if (item.finding === "within-policy") return same(usd, item.amountUsd) || "a line within policy is paid in full";
      if (item.finding === "over-limit") {
        const cap = capOf(item.category, answers.employee.tier, item.units)!;
        return same(usd, cap) || `an over-limit line is paid up to the limit: ${cap}`;
      }
      return usd === 0 || `a line that's ${item.finding} isn't paid`;
    },
  }),
  note: schema.text({ description: "Why, for any finding other than within-policy" }).optional(),
});

function fields(travel: boolean) {
  return {
    employee,
    ...(travel
      ? {
          trip: schema.group(
            {
              destination: schema.text(),
              purpose: schema.text({ description: "The business reason for the trip" }),
              departed: schema.date(),
              returned: schema.date(),
            },
            { validate: (t) => t.departed <= t.returned || "returned is before departed" },
          ),
        }
      : { period: schema.group({ from: schema.date(), to: schema.date() }, { validate: (p) => p.from <= p.to || "to is before from" }) }),
    lines: schema.list(line, { description: "One line per expense: every receipt, and every row of a card export" }),
    totals: schema.group({ claimed: schema.number({ description: "Sum of amountUsd" }), reimbursable: schema.number({ description: "Sum of reimburse" }) }),
    decision: schema.choice(DECISIONS),
    summary: schema.formatted({ description: "The note to the employee: what's paid, what isn't and why" }),
    report: schema.file({ description: "output/expense-review.md: one table row per line with its finding, then the totals" }),
    reimbursement: schema.text({
      description: "The id issueReimbursement returned",
      optional: true,
      validate: (id, { produced, answers }) => {
        const paid = produced("issueReimbursement").find((r) => r.id === id);
        if (!paid) return "Use the id issueReimbursement returned";
        return same(paid.amountUsd, answers.totals.reimbursable) || `that reimbursement paid ${paid.amountUsd} USD, not totals.reimbursable`;
      },
    }),
  };
}

const sum = (xs: number[]) => cents(xs.reduce((a, b) => a + b, 0));

/** The answers for a report: travel reports have trip details, others a period. */
export function answers({ metadata }: { metadata: { reportType: "travel" | "general" } }): Node<any, any> {
  return schema.group(fields(metadata.reportType === "travel"), {
    checks: {
      totalsAddUp: ({ answers }) => {
        const claimed = sum(answers.lines.map((l: { amountUsd: number }) => l.amountUsd));
        const reimbursable = sum(answers.lines.map((l: { reimburse: number }) => l.reimburse));
        return [
          ...(same(answers.totals.claimed, claimed) ? [] : [{ path: "totals.claimed", problem: `must be ${claimed}, the sum of the lines' amountUsd` }]),
          ...(same(answers.totals.reimbursable, reimbursable) ? [] : [{ path: "totals.reimbursable", problem: `must be ${reimbursable}, the sum of the lines' reimburse` }]),
        ];
      },
      attendeesListed: ({ answers }) =>
        answers.lines.flatMap((l: { category: Category; attendees?: string[]; units?: number }, i: number) =>
          !l.category.attendeesRequired
            ? []
            : !l.attendees?.length
              ? [{ path: `lines[${i}].attendees`, problem: `${l.category.name} needs everyone's name and company` }]
              : l.units !== l.attendees.length
                ? [{ path: `lines[${i}].units`, problem: `must be the number of attendees, ${l.attendees.length}` }]
                : [],
        ),
      decisionFitsFindings: ({ answers }) => {
        const { decision, totals, lines, reimbursement } = answers;
        const allWithin = lines.every((l: { finding: string }) => l.finding === "within-policy");
        if (decision === "approve" && !allWithin) return 'Some lines aren\'t within policy: the decision is "approve-partial", "reject" or "return-to-employee"';
        if (decision === "approve-partial" && (allWithin || totals.reimbursable <= 0)) return '"approve-partial" needs some lines outside policy and something to pay';
        const pays = decision === "approve" || decision === "approve-partial";
        if (pays && !reimbursement) return `An approved report is paid: issue the reimbursement and put its id in reimbursement`;
        if (!pays && reimbursement) return `Nothing is paid on "${decision}"; reimbursement must be empty`;
        return true;
      },
    },
  });
}
