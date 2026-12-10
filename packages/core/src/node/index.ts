/**
 * Local defaults for running the core on one machine with Node. Everything here is a plug; a host can replace any of it.
 */
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, writeFile } from "node:fs/promises";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { createModels, type MutableModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { ExecutionError, FileError, err, ok, type ExecutionEnv, type ShellExecOptions } from "@earendil-works/pi-durable/env";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { SANDBOX_SIZES, type Image, type Network, type Skill } from "../agent.ts";
import { vmEnv } from "./vm-env.ts";
import { SqliteDialect, type Dialect } from "kysely";
import { DatabaseSync } from "node:sqlite";
import type { FilesPlug, Plugs, Sandbox, SandboxPlug, SandboxSpec, SecretsPlug, StoragePlug } from "../plugs.ts";

/** One SQLite file per case under `dir`. */
export function sqliteStorage(dir: string): StoragePlug {
  return {
    async open(caseId) {
      await mkdir(dir, { recursive: true });
      return openNodeSqliteStorage(join(dir, `${safe(caseId)}.sqlite`));
    },
    async list() {
      if (!existsSync(dir)) return [];
      return (await readdir(dir)).filter((n) => n.endsWith(".sqlite")).map((n) => n.slice(0, -".sqlite".length)).sort().reverse();
    },
  };
}

/** Case files in a folder per case under `dir`. */
export function localFiles(dir: string): FilesPlug {
  const at = (caseId: string, path: string) => {
    const full = resolve(dir, safe(caseId), path);
    if (!full.startsWith(resolve(dir, safe(caseId)) + sep)) throw new Error(`Bad file path "${path}"`);
    return full;
  };
  return {
    async put(caseId, path, data) {
      const full = at(caseId, path);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, data);
    },
    async get(caseId, path) {
      const full = at(caseId, path);
      return existsSync(full) ? new Uint8Array(await readFile(full)) : undefined;
    },
    async list(caseId) {
      const root = resolve(dir, safe(caseId));
      if (!existsSync(root)) return [];
      const out: string[] = [];
      const walk = async (d: string) => {
        for (const e of await readdir(d, { withFileTypes: true })) {
          if (e.isDirectory()) await walk(join(d, e.name));
          else out.push(relative(root, join(d, e.name)).split(sep).join("/"));
        }
      };
      await walk(root);
      return out.sort();
    },
  };
}

/** Secrets from environment variables, by the name the agent's code uses. */
export function envSecrets(env: Record<string, string | undefined> = process.env): SecretsPlug {
  return { get: async (_agent, name) => env[name] };
}

/** pi-ai with the providers whose keys are set: ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY. */
export function envModels(): MutableModels {
  const models = createModels();
  models.setProvider(anthropicProvider());
  models.setProvider(openaiProvider());
  models.setProvider(googleProvider());
  models.setProvider(openrouterProvider());
  return models;
}

/** Hosts allowed when an agent's network is "default". */
export const SANITY_HOSTS: readonly string[] = [
  "pypi.org",
  "files.pythonhosted.org",
  "registry.npmjs.org",
  "github.com",
  "*.github.com",
  "*.githubusercontent.com",
];

/**
 * Runs tools directly on this machine, in a folder per case, without isolation.
 * The network setting is not enforced.
 */
export function bareSandbox(dir: string): SandboxPlug {
  return {
    name: "bare",
    async open(spec) {
      if (spec.image) throw new Error("The bare sandbox runs on this machine and can't use the agent's image; use the gondolin sandbox");
      const root = await prepareRoot(dir, spec);
      const env = guardedEnv(root, new NodeExecutionEnv({ cwd: root }), undefined);
      return folderSandbox(root, env, async () => {});
    },
  };
}

/**
 * Gondolin micro-VMs (https://github.com/earendil-works/gondolin). The case folder is mounted into the VM at the same
 * path; `input/`, `case/`, `results/` and `skills/` are mounted read-only. File tools and commands both run in the VM.
 * The network setting is enforced by Gondolin's host-side HTTP policy.
 */
export function gondolinSandbox(dir: string): SandboxPlug {
  return {
    name: "gondolin",
    async open(spec) {
      if (!onPath("qemu-img")) {
        throw new Error(
          "The Gondolin sandbox needs QEMU and qemu-img isn't on PATH. Install it (macOS: `brew install qemu`; Debian or Ubuntu: `apt install qemu-utils qemu-system`), or run tools unisolated with the bare sandbox.",
        );
      }
      const root = await prepareRoot(dir, spec);
      const pidFile = join(resolve(dir), `${safe(spec.caseId)}.vm.pid`);
      await stopLeftoverVm(pidFile);
      const { VM, RealFSProvider, ReadonlyProvider, createHttpHooks } = await import("@earendil-works/gondolin");
      const { httpHooks } = createHttpHooks(networkPolicy(spec.network));
      const size = SANDBOX_SIZES[spec.size];
      const imagePath = spec.image ? await buildImage(join(dir, "..", "images"), spec.image) : undefined;
      let vm: InstanceType<typeof VM> | undefined;
      let starting: Promise<InstanceType<typeof VM>> | undefined;
      const start = () =>
        (starting ??= VM.create({
          httpHooks,
          ...(imagePath ? { sandbox: { imagePath } } : {}),
          cpus: size.cpus,
          memory: `${size.memoryGb}G`,
          vfs: {
            mounts: {
              [root]: new RealFSProvider(root),
              [join(root, "input")]: new ReadonlyProvider(new RealFSProvider(join(root, "input"))),
              [join(root, "case")]: new ReadonlyProvider(new RealFSProvider(join(root, "case"))),
              [join(root, "results")]: new ReadonlyProvider(new RealFSProvider(join(root, "results"))),
              [join(root, "skills")]: new ReadonlyProvider(new RealFSProvider(join(root, "skills"))),
            },
          },
        } as never).then(async (v: InstanceType<typeof VM>) => {
          await (v as unknown as { start(): Promise<void> }).start();
          const pid = claimQemuChild();
          if (pid) await writeFile(pidFile, String(pid));
          return (vm = v);
        }));
      const exec: ExecutionEnv["exec"] = async (command, options, context) => {
        const machine = await start();
        return runInVm(machine as never, root, command, options, context) as ReturnType<ExecutionEnv["exec"]>;
      };
      const env = vmEnv(root, async () => (await start()).fs as never, exec);
      return folderSandbox(root, env, async () => {
        const v = vm ?? (starting ? await starting.catch(() => undefined) : undefined);
        vm = undefined;
        starting = undefined;
        await v?.close();
        await rm(pidFile, { force: true });
      });
    },
  };
}

/** A SQLite file for the sql plug, through Node's built-in SQLite. */
export function sqliteDatabase(path: string): Dialect {
  return new SqliteDialect({
    database: async () => {
      await mkdir(dirname(path), { recursive: true });
      const db = new DatabaseSync(path);
      db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
      return {
        close: () => db.close(),
        prepare: (sqlText: string) => {
          const st = db.prepare(sqlText);
          return {
            reader: st.columns().length > 0,
            all: (params: readonly unknown[]) => st.all(...(params as never[])),
            run: (params: readonly unknown[]) => st.run(...(params as never[])) as { changes: number | bigint; lastInsertRowid: number | bigint },
            iterate: (params: readonly unknown[]) => st.iterate(...(params as never[])) as IterableIterator<unknown>,
          };
        },
      };
    },
  });
}

/** The local defaults: everything under `dir` (by default `.preprocess` in the current folder). */
export function localPlugs(options: { dir?: string; sandbox?: "gondolin" | "bare"; models?: MutableModels } = {}): Plugs {
  const dir = resolve(options.dir ?? ".preprocess");
  return {
    storage: sqliteStorage(join(dir, "cases")),
    files: localFiles(join(dir, "files")),
    secrets: envSecrets(),
    sandbox: (options.sandbox ?? "gondolin") === "gondolin" ? gondolinSandbox(join(dir, "sandboxes")) : bareSandbox(join(dir, "sandboxes")),
    models: options.models ?? envModels(),
    codemode: new CodemodeSandbox(),
    sql: sqliteDatabase(join(dir, "index.sqlite")),
  };
}

const claimed = new Set<number>();

/** The qemu process this process started last and no sandbox has claimed yet. */
function claimQemuChild(): number | undefined {
  let listing = "";
  try {
    listing = execFileSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8" });
  } catch {
    return undefined;
  }
  const pids = listing
    .split("\n")
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null && Number(m[2]) === process.pid && /qemu-system/.test(m[3]!))
    .map((m) => Number(m[1]))
    .filter((pid) => !claimed.has(pid));
  const pid = pids.at(-1);
  if (pid) claimed.add(pid);
  return pid;
}

/** Stops a VM that a process that died left running for this sandbox, if its pid is still a qemu process. */
async function stopLeftoverVm(pidFile: string): Promise<void> {
  if (!existsSync(pidFile)) return;
  const pid = Number(await readFile(pidFile, "utf8"));
  await rm(pidFile, { force: true });
  if (!Number.isInteger(pid) || pid <= 0 || claimed.has(pid)) return;
  let command = "";
  try {
    command = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  } catch {
    return;
  }
  if (!/qemu-system/.test(command)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

/** Reads a Dockerfile into a sandbox image. Its folder is the build context. */
export async function dockerfile(path: string | URL): Promise<Image> {
  const file = typeof path === "string" ? resolve(path) : fileURLToPath(path);
  return { dockerfile: await readFile(file, "utf8"), context: dirname(file) };
}

const building = new Map<string, Promise<string>>();

/**
 * Builds an image into Gondolin guest assets once per Dockerfile, under `dir/<hash>`: `docker build`, then Gondolin's
 * builder turns the image into a VM root filesystem. Needs Docker, and on macOS e2fsprogs (`brew install e2fsprogs`).
 */
function buildImage(dir: string, image: Image): Promise<string> {
  const hash = createHash("sha256").update(image.dockerfile).update("\0").update(image.context ?? "").digest("hex").slice(0, 16);
  const out = join(dir, hash);
  let pending = building.get(hash);
  if (!pending) {
    pending = (async () => {
      if (existsSync(join(out, "manifest.json"))) return out;
      if (!onPath("docker")) throw new Error("The agent's image needs Docker to build, and docker isn't on PATH");
      const keg = ["/opt/homebrew/opt/e2fsprogs/sbin", "/usr/local/opt/e2fsprogs/sbin"].find((p) => existsSync(p));
      if (keg && !onPath("mke2fs")) process.env.PATH = `${keg}${delimiter}${process.env.PATH ?? ""}`;
      const tag = `preprocess-image:${hash}`;
      // Without a context, an empty folder, so docker doesn't send the current folder.
      const context = image.context ?? (await mkdtemp(join(tmpdir(), "preprocess-image-")));
      await new Promise<void>((done, fail) => {
        const child = spawn("docker", ["build", "-q", "-t", tag, "-f", "-", context], { stdio: ["pipe", "ignore", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (d) => (stderr += d));
        child.on("error", fail);
        child.on("close", (code) => (code === 0 ? done() : fail(new Error(`docker build failed:\n${stderr.trim().split("\n").slice(-15).join("\n")}`))));
        child.stdin.end(image.dockerfile);
      });
      const { buildAssets, getDefaultBuildConfig } = await import("@earendil-works/gondolin");
      const config = getDefaultBuildConfig();
      if (config.alpine) delete (config.alpine as { rootfsPackages?: string[] }).rootfsPackages;
      config.oci = { image: tag, pullPolicy: "never" };
      await rm(out, { recursive: true, force: true });
      await buildAssets(config, { outputDir: `${out}.tmp`, verbose: false });
      await rename(`${out}.tmp`, out);
      return out;
    })().finally(() => building.delete(hash));
    building.set(hash, pending);
  }
  return pending;
}

/** Reads an Agent Skill folder (with a SKILL.md) into a skill for `defineAgent`. Text files only. */
export async function skill(folder: string | URL): Promise<Skill> {
  const dir = typeof folder === "string" ? resolve(folder) : fileURLToPath(folder);
  if (!existsSync(join(dir, "SKILL.md"))) throw new Error(`${dir} has no SKILL.md`);
  const files: Record<string, string> = {};
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.isDirectory()) await walk(full);
      else files[relative(dir, full).split(sep).join("/")] = await readFile(full, "utf8");
    }
  };
  await walk(dir);
  const name = /^name:\s*(.+)$/m.exec(files["SKILL.md"] ?? "")?.[1]?.trim() ?? basename(dir);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(`Skill name "${name}" must be lowercase letters, digits and dashes`);
  return { name, files };
}

// -------------------------------------------------------------------------------------------------

function onPath(program: string): boolean {
  return (process.env.PATH ?? "").split(delimiter).some((d) => d && existsSync(join(d, program)));
}

function safe(id: string): string {
  if (!/^[A-Za-z0-9_-]+(\.\d+)?$/.test(id)) throw new Error(`Bad case id "${id}"`);
  return id;
}

function networkPolicy(network: Network): { allowedHosts?: string[] } {
  if (network === "open") return {};
  if (network === "closed") return { allowedHosts: [] };
  if (network === "default") return { allowedHosts: [...SANITY_HOSTS] };
  return { allowedHosts: [...network.allow] };
}

async function prepareRoot(dir: string, spec: SandboxSpec): Promise<string> {
  const root = join(resolve(dir), safe(spec.caseId));
  await mkdir(join(root, "input"), { recursive: true });
  await mkdir(join(root, "case"), { recursive: true });
  await mkdir(join(root, "results"), { recursive: true });
  await mkdir(join(root, "skills"), { recursive: true });
  await mkdir(join(root, "output"), { recursive: true });
  for (const f of spec.input) {
    const p = join(root, "input", f.name);
    if (!existsSync(p)) {
      await writeFile(p, f.data);
      await chmod(p, 0o444);
    }
  }
  return await realpath(root);
}

function folderSandbox(root: string, env: ExecutionEnv, stop: () => Promise<void>): Sandbox {
  return {
    root,
    env,
    async writeProtected(path, content) {
      const m = /^(case|results|skills)\/(.+)$/.exec(path);
      if (!m || m[2]!.split("/").some((part) => !part || part === "." || part === "..")) throw new Error(`Bad protected file path "${path}"`);
      const p = join(root, m[1]!, m[2]!);
      await mkdir(dirname(p), { recursive: true });
      if (existsSync(p)) await chmod(p, 0o644);
      await writeFile(p, content);
      await chmod(p, 0o444);
    },
    sleep: stop,
    async destroy() {
      await stop();
      await rm(root, { recursive: true, force: true });
    },
  };
}

const READ_ONLY = ["input", "case", "results", "skills"];
const WRITES = new Set(["writeFile", "appendFile", "truncateFile", "createDir", "remove"]);
const PATH_FIRST = new Set([
  "absolutePath", "readTextFile", "openTextLineReader", "readTextLines", "readBinaryFile", "openBinaryReader",
  "writeFile", "appendFile", "truncateFile", "flushFile", "flushDir", "fileInfo", "listDir", "listFiles",
  "openDirReader", "canonicalPath", "exists", "createDir", "remove",
]);

/**
 * pi-durable's Node environment, kept inside the case folder: every path must resolve, symlinks included, to a place
 * inside `root`, and nothing under `input/`, `case/`, `results/` or `skills/` may be written. Commands go to `exec` when given.
 */
function guardedEnv(root: string, inner: NodeExecutionEnv, exec: ExecutionEnv["exec"] | undefined): ExecutionEnv {
  const check = async (path: string, write: boolean): Promise<string> => {
    const full = isAbsolute(path) ? resolve(path) : resolve(root, path);
    const target = await resolveLinks(full);
    if (target !== root && !target.startsWith(root + sep)) throw new FileError("permission_denied", `${path} is outside the case folder`);
    const rel = relative(root, target).split(sep);
    if (write && READ_ONLY.includes(rel[0] ?? "")) throw new FileError("permission_denied", `${rel[0]}/ is read-only`);
    // Writes go to the resolved path, never through a link, so a link swapped in after this check isn't followed
    // at the last step.
    if (write && (await lstat(full).then((st) => st.isSymbolicLink()).catch(() => false))) {
      throw new FileError("permission_denied", `${path} is a symbolic link; write to ${relative(root, target)} instead`);
    }
    return target;
  };
  const wrap = (name: string) => async (...args: unknown[]) => {
    try {
      args[0] = await check(String(args[0]), WRITES.has(name));
    } catch (error) {
      return err(error instanceof FileError ? error : new FileError("permission_denied", String(error)));
    }
    return (inner as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!(...args);
  };
  const env: Record<string, unknown> = {
    get cwd() {
      return root;
    },
    joinPath: (parts: string[], context: Context) => inner.joinPath(parts, context),
    async renameFile(from: string, to: string, context: Context) {
      try {
        return inner.renameFile(await check(from, true), await check(to, true), context);
      } catch (error) {
        return err(error instanceof FileError ? error : new FileError("permission_denied", String(error)));
      }
    },
    async watch(targets: { path: string }[], onChange: never, context: Context) {
      try {
        const checked = [];
        for (const t of targets) checked.push({ ...t, path: await check(t.path, false) });
        return inner.watch(checked as never, onChange, context);
      } catch (error) {
        return err(error instanceof FileError ? error : new FileError("permission_denied", String(error)));
      }
    },
    async createTempDir(prefix: string | undefined, context: Context) {
      await mkdir(join(root, ".tmp"), { recursive: true });
      const p = join(root, ".tmp", `${prefix ?? "tmp"}${Math.random().toString(36).slice(2, 10)}`);
      const r = await inner.createDir(p, { recursive: true }, context);
      return r.ok ? ok(p) : r;
    },
    async createTempFile(options: { prefix?: string; suffix?: string } | undefined, context: Context) {
      await mkdir(join(root, ".tmp"), { recursive: true });
      const p = join(root, ".tmp", `${options?.prefix ?? "tmp"}${Math.random().toString(36).slice(2, 10)}${options?.suffix ?? ""}`);
      const r = await inner.writeFile(p, "", context);
      return r.ok ? ok(p) : r;
    },
    exec: exec ?? (((command: string | readonly string[], options: ShellExecOptions | undefined, context: Context) => inner.exec(command, { ...options, cwd: options?.cwd ?? root }, context)) as ExecutionEnv["exec"]),
    cleanup: (context: Context) => inner.cleanup(context),
  };
  for (const name of PATH_FIRST) env[name] = wrap(name);
  return env as unknown as ExecutionEnv;
}

/**
 * The real path `path` refers to, following every symbolic link on the way, including a last one whose target
 * doesn't exist yet. Components after the first missing one are appended as written.
 */
async function resolveLinks(path: string, hops = 0): Promise<string> {
  if (hops > 40) throw new FileError("permission_denied", `${path} has too many symbolic links`);
  const parts = path.split(sep).filter(Boolean);
  let current: string = sep;
  for (let i = 0; i < parts.length; i++) {
    const next = join(current, parts[i]!);
    const st = await lstat(next).catch(() => undefined);
    if (!st) return join(next, ...parts.slice(i + 1));
    if (st.isSymbolicLink()) {
      const linked = resolve(dirname(next), await readlink(next));
      current = await resolveLinks(linked, hops + 1);
    } else current = next;
  }
  return current;
}

async function runInVm(
  vm: { exec: (cmd: string[], o: Record<string, unknown>) => AsyncIterable<string> & PromiseLike<{ exitCode: number }> & { output(): AsyncIterable<{ stream: "stdout" | "stderr"; text: string }> } },
  root: string,
  command: string | readonly string[],
  options: ShellExecOptions | undefined,
  context: Context,
) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  context.abortSignal?.addEventListener("abort", onAbort, { once: true });
  let timedOut = false;
  const timer = options?.timeout ? setTimeout(() => ((timedOut = true), controller.abort()), options.timeout * 1000) : undefined;
  try {
    const argv = typeof command === "string" ? ["/bin/bash", "-lc", command] : [...command];
    const proc = vm.exec(argv, { cwd: options?.cwd ?? root, env: options?.env ?? {}, signal: controller.signal, stdout: "pipe", stderr: "pipe" });
    for await (const chunk of proc.output()) options?.onOutput?.(chunk.text, context, { stream: chunk.stream });
    const result = await proc;
    return ok({ exitCode: result.exitCode });
  } catch (error) {
    if (timedOut) return err(new ExecutionError("timeout", "Command timed out"));
    if (context.abortSignal?.aborted) return err(new ExecutionError("aborted", "Command aborted"));
    return err(new ExecutionError("spawn_error", String((error as Error)?.message ?? error)));
  } finally {
    if (timer) clearTimeout(timer);
    context.abortSignal?.removeEventListener("abort", onAbort);
  }
}
