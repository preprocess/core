import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { localPlugs } from "../src/node/index.ts";

export function setup(sandbox: "bare" | "gondolin" = "bare") {
  const dir = mkdtempSync(join(tmpdir(), "core-test-"));
  const faux = fauxProvider({ provider: "faux", models: [{ id: "m", contextWindow: 200_000 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const plugs = localPlugs({ dir, sandbox, models });
  return { dir, faux, plugs };
}

export const say = (text: string) => fauxAssistantMessage(text);
export const call = (name: string, args: Record<string, unknown>) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
export const writeAnswers = (answers: Record<string, unknown>) => call("write", { path: "answers.json", content: JSON.stringify(answers) });
export type Step = FauxResponseStep;
