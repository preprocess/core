// Stands in for the customer's CRM. A real agent would call its API here.
export interface Contract {
  customerId: string;
  name: string;
  unitPrice: number;
  /** A fraction: 0.1 is 10%. */
  discount: number;
}

const CONTRACTS: Contract[] = [
  { customerId: "42", name: "Acme Ltd", unitPrice: 12, discount: 0.1 },
  { customerId: "7", name: "Globex", unitPrice: 20, discount: 0 },
];

export async function findContracts(query: { customerId?: string; name?: string }): Promise<Contract[]> {
  return CONTRACTS.filter(
    (c) => (!query.customerId || c.customerId === query.customerId) && (!query.name || c.name.toLowerCase().includes(query.name.toLowerCase())),
  );
}
