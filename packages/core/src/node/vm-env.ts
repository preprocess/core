import { posix } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { err, FileError, LineScanner, ok, type BinaryReader, type ExecutionEnv, type FileInfo, type Result, type TextLine } from "@earendil-works/pi-durable/env";

/** The parts of Gondolin's `vm.fs` this environment uses. */
export interface VmFs {
  access(path: string): Promise<void>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  listDir(path: string): Promise<string[]>;
  stat(path: string): Promise<{ isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean; size: number; mtimeMs: number }>;
  rename(from: string, to: string): Promise<void>;
  readFile(path: string): Promise<Buffer>;
  writeFile(path: string, data: string | Uint8Array): Promise<void>;
  deleteFile(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
}

/**
 * pi-durable's file-system interface done entirely inside the VM: every path is resolved, and every link followed,
 * by the VM's kernel, so nothing the agent does in the VM reaches files on the host. `exec` runs commands there too.
 */
export function vmEnv(root: string, fs: () => Promise<VmFs>, exec: ExecutionEnv["exec"]): ExecutionEnv {
  const abs = (path: string) => posix.resolve(root, path);
  const run = async <T>(path: string, fn: (f: VmFs, p: string) => Promise<T>): Promise<Result<T, FileError>> => {
    const p = abs(path);
    try {
      return ok(await fn(await fs(), p));
    } catch (error) {
      return err(toFileError(error, p));
    }
  };
  const info = async (f: VmFs, p: string): Promise<FileInfo> => {
    const st = await f.stat(p);
    return { name: posix.basename(p), path: p, kind: st.isDirectory() ? "directory" : st.isSymbolicLink() ? "symlink" : "file", size: st.size, mtimeMs: st.mtimeMs };
  };
  const list = async (f: VmFs, p: string) => {
    const out: FileInfo[] = [];
    for (const name of await f.listDir(p)) {
      try {
        out.push(await info(f, posix.join(p, name)));
      } catch {
        // gone between the listing and the stat
      }
    }
    return out;
  };
  const text = async (f: VmFs, p: string) => new TextDecoder().decode(await f.readFile(p));
  const tempName = (prefix = "tmp", suffix = "") => posix.join(root, ".tmp", `${prefix}${Math.random().toString(36).slice(2, 10)}${suffix}`);

  const env: ExecutionEnv = {
    id: `vm:${root}`,
    cwd: root,
    absolutePath: async (path) => ok(abs(path)),
    joinPath: async (parts) => ok(posix.join(...parts)),
    canonicalPath: async (path, context) => {
      let out = "";
      const r = await exec(["realpath", "-m", "--", abs(path)], { onOutput: (t) => void (out += t) }, context);
      if (!r.ok) return err(new FileError("unknown", r.error.message, abs(path)));
      return r.value.exitCode === 0 ? ok(out.trim()) : err(new FileError("not_found", `${path} doesn't resolve`, abs(path)));
    },
    readTextFile: (path) => run(path, text),
    readBinaryFile: (path) => run(path, async (f, p) => new Uint8Array(await f.readFile(p))),
    readTextLines: (path, options) =>
      run(path, async (f, p) => {
        const lines = (await text(f, p)).split("\n");
        return options?.maxLines === undefined ? lines : lines.slice(0, options.maxLines);
      }),
    openTextLineReader: (path) =>
      run(path, async (f, p) => {
        const content = await text(f, p);
        const lines = content.split("\n");
        let i = 0;
        return {
          readLine: async () => {
            if (i >= lines.length || (i === lines.length - 1 && lines[i] === "")) return ok<TextLine | undefined, FileError>(undefined);
            const line: TextLine = { text: lines[i]!, terminated: i < lines.length - 1 };
            i++;
            return ok<TextLine | undefined, FileError>(line);
          },
          close: async () => {},
        };
      }),
    openBinaryReader: (path) =>
      run(path, async (f, p) => {
        const data = new Uint8Array(await f.readFile(p));
        const meta = await info(f, p);
        const reader: BinaryReader = {
          info: async () => ok(meta),
          read: async (offset, length) => ok(data.subarray(offset, offset + length)),
          scanLines: async (options) => {
            const scanner = new LineScanner(options.startLine, options.endLine);
            scanner.push(data);
            return ok(scanner.finish());
          },
          close: async () => {},
        };
        return reader;
      }),
    writeFile: (path, content) =>
      run(path, async (f, p) => {
        const parent = posix.dirname(p);
        if (!(await f.access(parent).then(() => true, () => false))) await f.mkdir(parent, { recursive: true });
        await f.writeFile(p, content);
      }),
    appendFile: (path, content) =>
      run(path, async (f, p) => {
        const before = await f.readFile(p).catch(() => Buffer.alloc(0));
        const add = typeof content === "string" ? new TextEncoder().encode(content) : content;
        await f.writeFile(p, Buffer.concat([before, add]));
      }),
    truncateFile: (path, size) => run(path, async (f, p) => f.writeFile(p, (await f.readFile(p)).subarray(0, size))),
    flushFile: async () => ok(undefined),
    flushDir: async () => ok(undefined),
    renameFile: (from, to) => run(from, (f, p) => f.rename(p, abs(to))),
    fileInfo: (path) => run(path, info),
    listDir: (path) => run(path, list),
    openDirReader: (path) =>
      run(path, async (f, p) => {
        const all = await list(f, p);
        let at = 0;
        return {
          next: async (max: number) => {
            const entries = all.slice(at, at + max);
            at += entries.length;
            return ok({ entries, done: at >= all.length });
          },
          close: async () => {},
        };
      }),
    watch: async (targets) => err(new FileError("not_supported", "Watching files isn't supported in the VM", targets[0]?.path)),
    exists: (path) =>
      run(path, async (f, p) => {
        try {
          await f.access(p);
          return true;
        } catch {
          return false;
        }
      }),
    createDir: (path, options) => run(path, (f, p) => f.mkdir(p, { recursive: options?.recursive ?? false })),
    remove: (path, options) => run(path, (f, p) => f.deleteFile(p, { recursive: options?.recursive, force: options?.force })),
    createTempDir: (prefix) =>
      run(tempName(prefix), async (f, p) => {
        await f.mkdir(p, { recursive: true });
        return p;
      }),
    createTempFile: (options) =>
      run(tempName(options?.prefix, options?.suffix), async (f, p) => {
        await f.mkdir(posix.dirname(p), { recursive: true });
        await f.writeFile(p, "");
        return p;
      }),
    exec,
    cleanup: async () => {},
  };
  return env;
}

function toFileError(error: unknown, path: string): FileError {
  const e = error as NodeJS.ErrnoException;
  const message = String(e?.message ?? error);
  if (e?.code === "EROFS" || /ERRNO_30\b|EROFS|read-only file system/i.test(message)) {
    return new FileError("permission_denied", `${path}: read-only file system`, path, error instanceof Error ? error : undefined);
  }
  const code =
    e?.code === "ENOENT"
      ? "not_found"
      : e?.code === "EACCES" || e?.code === "EPERM" || e?.code === "EROFS"
        ? "permission_denied"
        : e?.code === "EISDIR"
          ? "is_directory"
          : e?.code === "ENOTDIR"
            ? "not_directory"
            : "unknown";
  const reason = e?.code === "EROFS" ? "read-only file system" : (e?.message ?? String(error));
  return new FileError(code, `${path}: ${reason}`, path, error instanceof Error ? error : undefined);
}
