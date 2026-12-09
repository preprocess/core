// Stands in for the customer's billing system.
export async function issueCreditNote(customerId: string, amount: number): Promise<{ id: string; customerId: string; amount: number }> {
  return { id: `CN-${customerId}-${Math.round(amount * 100)}`, customerId, amount };
}
