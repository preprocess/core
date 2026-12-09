import { defineConfig } from "@preprocess/core";

export default defineConfig({
  people: {
    agents: { "invoice-check": { operators: ["sam"], managers: ["chip"] } },
    groups: { finance: ["chip"] },
  },
});
