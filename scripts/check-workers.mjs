// Bundles @preprocess/core's main entry the way Cloudflare Workers would, and fails on any Node-only import.
import { build } from "esbuild";
const result = await build({
  entryPoints: ["packages/core/dist/index.js"],
  bundle: true,
  write: false,
  format: "esm",
  platform: "neutral",
  conditions: ["workerd", "worker", "browser"],
  mainFields: ["module", "main"],
  logLevel: "silent",
}).catch((error) => {
  console.error("The main entry doesn't bundle for Workers:\n" + error.message);
  process.exit(1);
});
const text = result.outputFiles[0].text;
const nodeImports = [...new Set(text.match(/(?:from|import\(|require\()\s*["']node:[^"']+["']/g) ?? [])];
if (nodeImports.length > 0) {
  console.error("The main entry pulls in Node-only modules:\n" + nodeImports.join("\n"));
  process.exit(1);
}
console.log(`Main entry bundles for Workers (${Math.round(text.length / 1024)} KiB).`);
