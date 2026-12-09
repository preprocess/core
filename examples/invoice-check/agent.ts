import { defineAgent, schema } from "@preprocess/core";
import { answers } from "./answers.ts";

export default defineAgent({
  name: "invoice-check",
  model: process.env.PREPROCESS_MODEL ?? "anthropic/claude-sonnet-5-5",
  instructions:
    "Check the invoice in input/ against the customer's contract. Work out what the invoice should total, " +
    "write a short report to output/report.md, and fill in the answers.",
  metadata: { customerId: schema.text({ description: "The customer the invoice is for" }) },
  answers,
  sandbox: { size: "small", network: "default" },
});
