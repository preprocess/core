import { defineAgent, group, schema, tool } from "@preprocess/core";
import { answers } from "./answers.ts";
import { issueCreditNote } from "./credits.ts";

export default defineAgent({
  name: "invoice-check",
  model: process.env.PREPROCESS_MODEL ?? "anthropic/claude-sonnet-5-5",
  instructions:
    "Check the invoice in input/ against the customer's contract. Work out what the invoice should total, " +
    "write a short report to output/report.md, and fill in the answers. If the customer was overcharged, issue a credit note for the difference.",
  metadata: { customerId: schema.text({ description: "The customer the invoice is for" }) },
  answers,
  tools: {
    issueCreditNote: tool({
      description: "Issue a credit note to a customer",
      input: { customerId: schema.text(), amount: schema.number() },
      approval: group("finance"),
      run: ({ customerId, amount }) => issueCreditNote(customerId, amount),
    }),
  },
  sandbox: { size: "small", network: "default" },
});
