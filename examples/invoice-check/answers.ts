import { schema } from "@preprocess/core";
import { findContracts, type Contract } from "./contracts.ts";

export const answers = schema.group(
  {
    contract: schema.text({
      description: "The customer id of the contract the invoice is checked against",
      lookup: {
        input: { customerId: schema.text().optional(), name: schema.text().optional() },
        run: (input) => findContracts(input),
        key: (c: Contract) => c.customerId,
        file: ({ customerId, name }) => `contracts-${customerId ?? name ?? "all"}`,
        hint: "One contract per line as JSON: customerId, name, unitPrice, discount (a fraction).",
      },
    }),
    invoiced: schema.number({ description: "The total on the invoice", validate: (n) => n >= 0 || "Can't be negative" }),
    expected: schema.number({ description: "What the total should be under the contract" }),
    summary: schema.text({ description: "One or two sentences: is the invoice right, and if not, what's wrong" }),
    report: schema.file({ description: "output/report.md" }),
    creditNote: schema.text({
      description: "The id issueCreditNote returned, if a credit note was issued",
      optional: true,
      validate: (id, { produced }) => produced("issueCreditNote").some((c: { id: string }) => c.id === id) || "Use the id issueCreditNote returned",
    }),
  },
  {
    checks: {
      expectedUsesContractDiscount: ({ answers }) =>
        answers.expected <= answers.invoiced / (1 - answers.contract.discount) + 0.01 || "expected is more than the undiscounted invoice",
    },
  },
);
