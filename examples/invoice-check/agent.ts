import { defineAgent, schema } from "@preprocess/core";

// Contracts the lookup searches. A real agent would query a CRM here.
const CONTRACTS = [
  { customerId: "42", name: "Acme Ltd", unitPrice: 12, discount: 0.1 },
  { customerId: "7", name: "Globex", unitPrice: 20, discount: 0 },
];

export default defineAgent({
  name: "invoice-check",
  model: process.env.PREPROCESS_MODEL ?? "anthropic/claude-sonnet-5-5",
  instructions:
    "Check the invoice in input/ against the customer's contract. Work out what the invoice should total, " +
    "write a short report to output/report.md, and fill in the answers.",
  metadata: { customerId: schema.text({ description: "The customer the invoice is for" }) },
  answers: schema.group(
    {
      contract: schema.text({
        description: "The customer id of the contract the invoice is checked against",
        lookup: {
          input: { name: schema.text().optional(), customerId: schema.text().optional() },
          run: async ({ name, customerId }) =>
            CONTRACTS.filter((c) => (!customerId || c.customerId === customerId) && (!name || c.name.toLowerCase().includes(name.toLowerCase()))),
          key: (c) => c.customerId,
          file: ({ name, customerId }) => `contracts-${customerId ?? name ?? "all"}`,
          hint: "One contract per line as JSON: customerId, name, unitPrice, discount (a fraction).",
        },
      }),
      invoiced: schema.number({ description: "The total on the invoice", validate: (n) => n >= 0 || "Can't be negative" }),
      expected: schema.number({ description: "What the total should be under the contract" }),
      summary: schema.text({ description: "One or two sentences: is the invoice right, and if not, what's wrong" }),
      report: schema.file({ description: "output/report.md" }),
    },
    {
      checks: {
        expectedUsesContractDiscount: ({ answers }) =>
          answers.expected <= answers.invoiced / (1 - answers.contract.discount) + 0.01 || "expected is more than the undiscounted invoice",
      },
    },
  ),
  sandbox: { size: "small", network: "default" },
});
