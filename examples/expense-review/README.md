# expense-review

Reviews an employee's expense report against the company policy in `skills/expense-policy`: one line per receipt or card row, a category and limit for each, conversion to USD, a finding, what to pay back, a payment (finance approves over 1,000 USD) and a review file. `company.ts` stands in for HR, the chart of accounts, FX and payroll; `preprocess.config.ts` names the people.

From the repository root, after `pnpm install && pnpm build`:

```sh
S=examples/expense-review/samples
# A clean report
pnpm preprocess dev examples/expense-review/agent.ts --as sam --meta employeeId=E-1002 --meta reportId=R-1107 --meta reportType=general \
  --file $S/clean/train-ticket.txt --file $S/clean/usb-dock.txt --file $S/clean/mobile-data.txt --file $S/clean/note.txt
# A trip with a PDF hotel bill, a card export and policy violations; the payment needs finance (priya or omar)
pnpm preprocess dev examples/expense-review/agent.ts --as priya --meta employeeId=E-1001 --meta reportId=R-1121 --meta reportType=travel \
  --file $S/travel/flight.txt --file $S/travel/hotel-folio.pdf --file $S/travel/card-export.csv --file $S/travel/note.txt
# A dinner the agent can't classify; it calls the employee's leads (dana answers)
pnpm preprocess dev examples/expense-review/agent.ts --as dana --meta employeeId=E-1003 --meta reportId=R-1130 --meta reportType=general \
  --file $S/unclear/dinner-receipt.txt --file $S/unclear/parking.txt --file $S/unclear/rideshare.txt --file $S/unclear/note.txt
```

`EXPENSE_TURN_LIMIT` lowers the turn limit (default 60) to try continuing past it.
