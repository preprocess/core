// Bundles the core's main entry and the server the way Cloudflare Workers would, and fails on any Node-only import.
import { build } from "esbuild";
for (const [name, entry] of [["@preprocess/core", "packages/core/dist/index.js"], ["@preprocess/server", "packages/server/dist/index.js"]]) {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    metafile: true,
    format: "esm",
    platform: "neutral",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["module", "main"],
    external: ["node:*"],
    logLevel: "silent",
  }).catch((error) => {
    console.error(`${name} doesn't bundle for Workers:\n` + error.message);
    process.exit(1);
  });
  const nodeImports = Object.entries(result.metafile.inputs).flatMap(([file, input]) =>
    input.imports.filter((i) => i.path.startsWith("node:")).map((i) => `${file} -> ${i.path}`),
  );
  if (nodeImports.length > 0) {
    console.error(`${name} pulls in Node-only modules:\n` + nodeImports.join("\n"));
    process.exit(1);
  }
  console.log(`${name} bundles for Workers (${Math.round(result.outputFiles[0].text.length / 1024)} KiB).`);
}
