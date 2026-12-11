import { defineAgent, group, manager, schema, tool } from "@preprocess/core";
import { skill } from "@preprocess/core/node";
import { answers } from "./answers.ts";
import { issueCreditNote } from "./credits.ts";

export default defineAgent({
  name: "invoice-check",
  model: process.env.PREPROCESS_MODEL ?? "anthropic/claude-sonnet-5-5",
  instructions:
    "Check the invoice in input/ against the customer's contract. Work out what the invoice should total, " +
    "write a short report to output/report.md, and fill in the answers.",
  metadata: { customerId: schema.text({ description: "The customer the invoice is for" }) },
  answers,
  tools: {
    issueCreditNote: tool({
      description: "Issue a credit note to a customer",
      input: { customerId: schema.text(), amount: schema.number() },
      output: { id: schema.text(), customerId: schema.text(), amount: schema.number() },
      approval: group("finance"),
      run: ({ customerId, amount }) => issueCreditNote(customerId, amount),
    }),
  },
  memories: { approval: manager() },
  skills: [await skill(new URL("./skills/invoice-rules", import.meta.url))],
  sandbox: { size: "small", network: "default" },
});
