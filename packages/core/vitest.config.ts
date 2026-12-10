import { defineConfig } from "vitest/config";
// Files run one at a time: two Gondolin VMs booting at once can miss the guest readiness deadline on small machines.
export default defineConfig({ test: { testTimeout: 60_000, include: ["test/**/*.test.ts"], fileParallelism: false } });
