import { defineConfig } from "vitest/config";
// Files run one at a time, so Gondolin VMs from different files don't boot at the same time.
export default defineConfig({ test: { testTimeout: 60_000, include: ["test/**/*.test.ts"], fileParallelism: false } });
