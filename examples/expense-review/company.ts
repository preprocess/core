// Stands in for the company's HR system, chart of accounts, FX feed and payroll. A real agent would call their APIs here.
export type Tier = "standard" | "executive";

export interface Employee {
  employeeId: string;
  name: string;
  department: string;
  tier: Tier;
  /** The group of people who manage the employee's team, for the call tool: group:<leadsGroup>. */
  leadsGroup: string;
  costCenter: string;
}

export interface Category {
  code: string;
  name: string;
  /** USD per unit by tier; null means no limit. */
  limit: Record<Tier, number> | null;
  /** What one unit is: the whole item, a night, a person or a day. */
  per: "item" | "night" | "person" | "day";
  reimbursable: boolean;
  attendeesRequired: boolean;
}

const EMPLOYEES: Employee[] = [
  { employeeId: "E-1001", name: "Maya Chen", department: "Sales", tier: "standard", leadsGroup: "leads-sales", costCenter: "CC-410" },
  { employeeId: "E-1002", name: "Jonas Weber", department: "Engineering", tier: "standard", leadsGroup: "leads-engineering", costCenter: "CC-220" },
  { employeeId: "E-1003", name: "Daniel Park", department: "Sales", tier: "standard", leadsGroup: "leads-sales", costCenter: "CC-410" },
  { employeeId: "E-1004", name: "Michael Chen", department: "Finance", tier: "executive", leadsGroup: "leads-finance", costCenter: "CC-100" },
];

const CATEGORIES: Category[] = [
  { code: "6100", name: "Airfare", limit: null, per: "item", reimbursable: true, attendeesRequired: false },
  { code: "6110", name: "Lodging", limit: { standard: 250, executive: 400 }, per: "night", reimbursable: true, attendeesRequired: false },
  { code: "6115", name: "Lodging taxes and fees", limit: null, per: "item", reimbursable: true, attendeesRequired: false },
  { code: "6120", name: "Ground transport (taxi, rideshare, train, parking)", limit: { standard: 150, executive: 250 }, per: "item", reimbursable: true, attendeesRequired: false },
  { code: "6130", name: "Meals while travelling", limit: { standard: 75, executive: 120 }, per: "day", reimbursable: true, attendeesRequired: false },
  { code: "6140", name: "Client entertainment", limit: { standard: 120, executive: 200 }, per: "person", reimbursable: true, attendeesRequired: true },
  { code: "6145", name: "Team meals", limit: { standard: 60, executive: 60 }, per: "person", reimbursable: true, attendeesRequired: true },
  { code: "6150", name: "Office supplies and equipment", limit: { standard: 200, executive: 500 }, per: "item", reimbursable: true, attendeesRequired: false },
  { code: "6160", name: "Conference and training fees", limit: null, per: "item", reimbursable: true, attendeesRequired: false },
  { code: "6170", name: "Internet and phone", limit: { standard: 80, executive: 150 }, per: "item", reimbursable: true, attendeesRequired: false },
  { code: "6190", name: "Personal (minibar, alcohol alone, in-room entertainment, fines)", limit: null, per: "item", reimbursable: false, attendeesRequired: false },
];

/** USD per unit of the currency, by month. */
const RATES: Record<string, Record<string, number>> = {
  EUR: { "2026-10": 1.152, "2026-11": 1.161 },
  GBP: { "2026-10": 1.338, "2026-11": 1.344 },
  CAD: { "2026-10": 0.731, "2026-11": 0.728 },
};

export async function findEmployees(query: { employeeId?: string; name?: string }): Promise<Employee[]> {
  const name = query.name?.toLowerCase();
  return EMPLOYEES.filter((e) => (!query.employeeId || e.employeeId === query.employeeId) && (!name || e.name.toLowerCase().includes(name)));
}

export async function findCategories(query: { search?: string }): Promise<Category[]> {
  const words = (query.search ?? "").toLowerCase().split(/\W+/).filter(Boolean);
  if (words.length === 0) return CATEGORIES;
  return CATEGORIES.filter((c) => words.some((w) => c.name.toLowerCase().includes(w) || c.code === w));
}

export async function convertToUsd(amount: number, currency: string, date: string): Promise<{ amount: number; currency: string; date: string; rate: number; usd: number }> {
  if (currency === "USD") return { amount, currency, date, rate: 1, usd: amount };
  const rate = RATES[currency]?.[date.slice(0, 7)];
  if (!rate) throw new Error(`No ${currency} rate for ${date}`);
  return { amount, currency, date, rate, usd: Math.round(amount * rate * 100) / 100 };
}

export async function payReimbursement(employeeId: string, reportId: string, amountUsd: number): Promise<{ id: string; employeeId: string; reportId: string; amountUsd: number }> {
  return { id: `RB-${reportId}-${Math.round(amountUsd * 100)}`, employeeId, reportId, amountUsd };
}
