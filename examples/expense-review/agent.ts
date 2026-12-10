import { anyone, defineAgent, group, manager, schema, signOff, tool } from "@preprocess/core";
import { skill } from "@preprocess/core/node";
import { answers } from "./answers.ts";
import { convertToUsd, payReimbursement } from "./company.ts";

export default defineAgent({
  name: "expense-review",
  model: process.env.PREPROCESS_MODEL ?? "anthropic/claude-sonnet-5-5",
  instructions:
    "Review the employee's expense report in input/ against the company's expense policy (skills/expense-policy). " +
    "Make one line per expense, check each against the policy, pay back what the policy allows, write the review to " +
    "output/expense-review.md and fill in the answers.",
  metadata: {
    employeeId: schema.text({ description: "The employee who filed the report" }),
    reportId: schema.text(),
    reportType: schema.choice(["travel", "general"]),
  },
  answers,
  tools: {
    convert: tool({
      description: "Convert an amount to USD at the company's rate for the month of the date",
      input: { amount: schema.number(), currency: schema.choice(["USD", "EUR", "GBP", "CAD"]), date: schema.date() },
      run: ({ amount, currency, date }) => convertToUsd(amount, currency, date),
    }),
    issueReimbursement: tool({
      description: "Pay the employee back through payroll. Call it once per report, with the total to reimburse.",
      input: { employeeId: schema.text(), reportId: schema.text(), amountUsd: schema.number() },
      approval: ({ amountUsd }) => (amountUsd > 1000 ? group("finance") : undefined),
      run: ({ employeeId, reportId, amountUsd }) => payReimbursement(employeeId, reportId, amountUsd),
    }),
  },
  completion: ({ answers }) => (answers.decision === "reject" || answers.totals.reimbursable > 2500 ? signOff(manager()) : signOff(anyone())),
  turnLimit: { turns: Number(process.env.EXPENSE_TURN_LIMIT ?? 60), continue: { adds: 20 } },
  skills: [await skill(new URL("./skills/expense-policy", import.meta.url))],
  sandbox: { size: "small", network: "default" },
});
