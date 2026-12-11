// Opens a Gondolin sandbox, starts its VM, says "ready" and waits to be killed.
import { gondolinSandbox } from "../../src/node/index.ts";

const sandbox = await gondolinSandbox(process.argv[2]!).open({ caseId: "c_left.1", size: "small", network: "default", input: [] });
await sandbox.env.exec("true", {}, {} as never);
console.log("ready");
setInterval(() => {}, 1000);
