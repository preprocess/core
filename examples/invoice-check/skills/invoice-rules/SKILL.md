---
name: invoice-rules
description: How to check an invoice against a contract. Use when checking invoice totals or discounts.
---

# Checking an invoice

1. Find the customer's contract with the lookup tool.
2. Recompute the total: quantity × the contract's unit price, minus the contract's discount.
3. Compare with the invoice's total. Any difference is an overcharge or an undercharge.
4. Write the report to output/report.md: the invoice number, what was billed, what the contract says, and the difference.
5. For an overcharge, issue a credit note for the difference.
