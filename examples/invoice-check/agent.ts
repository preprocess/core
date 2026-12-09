import { defineAgent, field, tool } from "@preprocess/core";

// Contract terms the lookup tool returns. A real agent would call a CRM here.
const CONTRACTS: Record<string, { name: string; unitPrice: number; discount: number }> = {
  "42": { name: "Acme Ltd", unitPrice: 12, discount: 0.1 },
  "7": { name: "Globex", unitPrice: 20, discount: 0 },
};

export default defineAgent({
  name: "invoice-check",
  model: process.env.PREPROCESS_MODEL ?? "anthropic/claude-sonnet-5-5",
  instructions:
    "Check the invoice in input/ against the customer's contract. Work out what the invoice should total, " +
    "write a short report to output/report.md, and fill in the answers.",
  metadata: { customerId: field.text({ description: "The customer the invoice is for" }) },
  answers: {
    summary: field.text({ description: "One or two sentences: is the invoice right, and if not, what's wrong" }),
    invoiced: field.number({ description: "The total on the invoice" }),
    expected: field.number({ description: "What the total should be under the contract" }),
    report: field.file({ description: "output/report.md" }),
  },
  checks: ({ answers }) => [
    ...(answers.invoiced !== null && answers.invoiced < 0 ? [{ field: "invoiced", problem: "Can't be negative" }] : []),
    ...(answers.expected !== null && answers.expected < 0 ? [{ field: "expected", problem: "Can't be negative" }] : []),
  ],
  tools: {
    lookupCustomer: tool({
      description: "Get a customer's contract terms: unit price and discount",
      input: { id: field.text() },
      run: async ({ id }) => CONTRACTS[id] ?? { error: `No customer ${id}` },
    }),
  },
  sandbox: { size: "small", network: "default" },
});
