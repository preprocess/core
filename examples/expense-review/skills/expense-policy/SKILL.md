---
name: expense-policy
description: The company's expense policy and how to review an expense report against it. Use for every expense report.
---

# Reviewing an expense report

1. Look up the employee with the lookup tool. Their `tier` sets the limits; their `leadsGroup` is who to call with questions.
2. Read every file in input/. Receipts come as text, PDF and card exports (CSV, one row per charge). See references/reading-receipts.md for PDFs.
3. Make one line per expense. A card export row and a receipt for the same charge are one line: use the receipt, and don't count the charge twice.
4. Find each line's category with the lookup tool (`search` takes words from the category name). Limits are in USD per unit, by tier.
5. Convert every amount that isn't in USD with the convert tool, on the receipt's date. Use the USD amount it returns, as is.
6. Decide each line's finding and what to pay back, following the policy below.
7. Total the lines, decide the report, pay it if anything is paid, and write output/expense-review.md.

## Policy

- **Within policy** lines are paid in full.
- **Over the limit:** pay up to the limit (limit × units) and say so in the line's note. Lodging is limited per night: `units` is the nights stayed. Travel meals are limited per day.
- **Not reimbursable:** minibar, alcohol bought on its own (a hotel bar tab with no food), in-room films, laundry for trips under five nights, traffic and parking fines, upgrades to business class. Use category 6190 and pay nothing.
- **Missing receipt:** any expense over 75 USD needs an itemised receipt. A card export row is not a receipt. Pay nothing and ask for the receipt in the summary.
- **Client entertainment** and **team meals** need every attendee's name and company. If the receipt or the employee's note doesn't name them, or it's unclear whether a meal was with a client, don't guess: call the employee's leads (`group:<leadsGroup>`) with a short question, and stop until they answer.
- City and tourist taxes on a hotel bill are lodging taxes (6115), not part of the nightly rate.
- Airfare and conference fees are often booked before the trip; their date may fall before the trip starts.

## The decision

- **approve**: every line is within policy. Pay the total.
- **approve-partial**: some lines are over the limit, not reimbursable or missing a receipt, and something is still paid. Pay what's reimbursable.
- **return-to-employee**: the report can't be judged as filed (receipts missing for most of it, the wrong employee's receipts). Pay nothing.
- **reject**: nothing in it is reimbursable. Pay nothing.

Pay with issueReimbursement, once, for totals.reimbursable. Payments over 1,000 USD wait for finance to approve. If finance refuses, don't retry: decide "return-to-employee", leave reimbursement empty and say why in the summary.

## The review file

output/expense-review.md: a heading with the report id and the employee, one table row per line (date, merchant, category, amount in USD, finding, paid), the totals, and the notes for anything not paid in full.
