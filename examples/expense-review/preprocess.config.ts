import { defineConfig } from "@preprocess/core";

// sam reviews expenses in accounts payable, priya runs accounts payable, omar and priya are finance.
// dana and lee lead teams: they work cases so they can answer the agent's calls.
export default defineConfig({
  people: {
    agents: { "expense-review": { operators: ["sam", "dana", "lee"], managers: ["priya"] } },
    groups: { finance: ["priya", "omar"], "leads-sales": ["dana"], "leads-engineering": ["lee"], "leads-finance": ["priya"] },
  },
});
