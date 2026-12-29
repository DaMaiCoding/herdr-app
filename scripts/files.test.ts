import { test, expect } from "bun:test";
import { readFile, mkdtemp, mkdir, writeFile, rm, readdir, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const source = await readFile(new URL("../defaults/mods/files/main.js", import.meta.url), "utf8");
const directorySource = source.slice(source.indexOf("async function directory("), source.indexOf("\nexport default class"));
const loadDirectory = (exec: Function, listDirectory: Function, platform: string, settings = {}) =>
  new Function("exec", "listDirectory", "window", "settings", `${directorySource}; return directory;`)(
    exec, listDirectory, () => ({ platform }), () => settings,
  );
// The host's native listing, as list_dir implements it: names with their kind,
// a link counted as what it points at one level, `.git` skipped, 501 entries.
const nativeListDirectory = async (path: string) => {
  const out: { name: string; dir: boolean }[] = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const dir = entry.isSymbolicLink()
      ? await stat(join(path, entry.name)).then((s) => s.isDirectory()).catch(() => false)
      : entry.isDirectory();
    out.push({ name: entry.name, dir });
    if (out.length >= 501) break;
  }
  return out;
};
const directory = loadDirectory(
  async (command: string, args: string[]) => {
    // Hidden like the app's spawns: a visible console would give PowerShell UTF-8 and hide code page bugs.
    const p = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "pipe", windowsHide: true });
    const [code, stdout, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code, stdout, stderr };
  },
  nativeListDirectory,
  process.platform === "win32" ? "windows" : process.platform,
);
const neverNative = async () => { throw new Error("listDirectory must not run for another machine"); };

test("Files previews guest files under / without constructing a UNC path", async () => {
  const reads: string[] = [];
  const Files = new Function("View", "readTextFile", `${source.replace(/^import .*;$/gm, "").replace("export default class", "class")}; return Files;`)(
    class {}, async (path: string) => { reads.push(path); return null; },
  );
  const files = new Files();
  files.root = "/";
  files.current = () => true;
  let pending: Promise<void> | undefined;
  files.show("etc/hosts", { spawn: (f: (cx: { notify(): void }) => Promise<void>) => { pending = f({ notify() {} }); } });
  await pending;
  expect(reads).toEqual(["/etc/hosts"]);
});

test("Files retries a remote Windows directory with PowerShell on that machine", async () => {
  const calls: { command: string; args: string[]; on: string }[] = [];
  const list = loadDirectory(async (command: string, args: string[], options: { on: string }) => {
    calls.push({ command, args, on: options.on });
    if (command === "sh") throw new Error("herdr.exec: cannot start sh: program not found");
    return { code: 0, stdout: '{"name":"中文.txt","dir":false}', stderr: "" };
  }, neverNative, "linux");
  const path = "C:/O’Brien's $folder";
  expect(await list(path, "winvm")).toEqual([{ name: "中文.txt", dir: false }]);
  expect(calls.map(c => [c.command, c.on])).toEqual([["sh", "winvm"], ["powershell", "winvm"]]);
  expect(calls[0].args.at(-1)).toBe(path);
  expect(calls[1].args.at(-1)).toContain("'C:/O’’Brien''s $folder'");
  expect(calls[1].args.at(-1)).toContain("[Console]::OutputEncoding");
});

test("Files does not mask remote command failures with PowerShell", async () => {
  for (const failure of [new Error("connection lost"), new Error("cannot start sh: permission denied"), { code: 1, stdout: "", stderr: "folder denied" }]) {
    const calls: string[] = [];
    const list = loadDirectory(async (command: string) => {
      calls.push(command);
      if (failure instanceof Error) throw failure;
      return failure;
    }, neverNative, "linux");
    await expect(list("/folder", "linuxvm")).rejects.toThrow(failure instanceof Error ? failure.message : failure.stderr);
    expect(calls).toEqual(["sh"]);
  }
});

test("Files keeps remote POSIX directory listings on sh", async () => {
  const calls: string[] = [];
  const list = loadDirectory(async (command: string) => {
    calls.push(command);
    return { code: 0, stdout: "d\0folder\0f\0file.txt\0", stderr: "" };
  }, neverNative, "windows");
  expect(await list("/folder", "linuxvm")).toEqual([{ name: "folder", dir: true }, { name: "file.txt", dir: false }]);
  expect(calls).toEqual(["sh"]);
});

test("Files lists local folders through the host, not a shell", async () => {
  const root = await mkdtemp(join(process.platform === "linux" ? "/var/tmp" : tmpdir(), "herdr-files-"));
  try {
    for (const name of ["Test Folder (ACME)", "O'Brien $folder; (ACME)", "O’Brien ‘quoted’ ‚low‛"]) {
      const folder = join(root, name);
      await mkdir(join(folder, "child"), { recursive: true });
      await writeFile(join(folder, "hello.txt"), "hello");
      const entries = await directory(folder, null);
      expect(entries.sort((a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name))).toEqual([
        { name: "child", dir: true }, { name: "hello.txt", dir: false },
      ]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Files preserves Unicode names when listing and expanding folders", async () => {
  const root = await mkdtemp(join(tmpdir(), "herdr-files-unicode-"));
  try {
    const folder = "中文目录 O'Brien (测试)", file = "项目说明.txt", child = "子文件.txt";
    await mkdir(join(root, folder));
    await writeFile(join(root, file), "hello");
    await writeFile(join(root, folder, child), "hello");
    const entries = await directory(root, null);
    expect(entries).toHaveLength(2);
    expect(entries).toContainEqual({ name: folder, dir: true });
    expect(entries).toContainEqual({ name: file, dir: false });
    expect(await directory(join(root, folder), null)).toEqual([{ name: child, dir: false }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Files follows directory links one level at a time", async () => {
  const root = await mkdtemp(join(tmpdir(), "herdr-files-links-"));
  try {
    const target = join(root, "versions");
    await mkdir(target);
    for (let minor = 1; minor <= 9; minor++) {
      await mkdir(join(target, `0.${minor}.0`));
    }
    await writeFile(join(target, "0.9.0", "STORY.md"), "story preview");
    await mkdir(join(root, ".hidden"));
    await writeFile(join(root, "ordinary.txt"), "ordinary");
    await symlink("versions", join(root, ".kb"), "dir");
    if (process.platform === "win32") await symlink(target, join(root, "junction"), "junction");
    await symlink(join(root, "ordinary.txt"), join(root, "file-link"), "file");
    await symlink(join(root, "missing"), join(root, "dangling"), "dir");
    // A cycle must be listed without recursively walking it.
    await symlink(target, join(target, "loop"), "dir");

    const entries = await directory(root, null);
    expect(entries).toHaveLength(process.platform === "win32" ? 7 : 6);
    if (process.platform === "win32") expect(entries).toContainEqual({ name: "junction", dir: true });
    expect(entries).toContainEqual({ name: ".kb", dir: true });
    expect(entries).toContainEqual({ name: "versions", dir: true });
    expect(entries).toContainEqual({ name: ".hidden", dir: true });
    expect(entries).toContainEqual({ name: "ordinary.txt", dir: false });
    expect(entries).toContainEqual({ name: "file-link", dir: false });
    expect(entries).toContainEqual({ name: "dangling", dir: false });
    const versions = await directory(join(root, ".kb"), null);
    expect(versions).toHaveLength(10);
    for (let minor = 1; minor <= 9; minor++) {
      expect(versions).toContainEqual({ name: `0.${minor}.0`, dir: true });
    }
    expect(versions).toContainEqual({ name: "loop", dir: true });
    expect(await directory(join(root, ".kb", "0.9.0"), null)).toEqual([{ name: "STORY.md", dir: false }]);
    expect(await readFile(join(root, ".kb", "0.9.0", "STORY.md"), "utf8")).toBe("story preview");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Files lists natively on this machine and shells out only for WSL or remote folders", async () => {
  for (const [platform, wsl, on, native] of [
    ["windows", null, null, true],
    ["windows", "Ubuntu", null, false],
    ["windows", null, "remote", false],
    ["linux", null, null, true],
    ["macos", null, null, true],
  ]) {
    const calls: [string, string[], unknown][] = [];
    const listed: string[] = [];
    const list = loadDirectory(
      async (name: string, args: string[], options: unknown) => {
        calls.push([name, args, options]);
        return { code: 0, stdout: name === "sh" ? "f\0note.txt\0" : '[{"name":"note.txt","dir":false}]', stderr: "" };
      },
      async (path: string) => { listed.push(path); return [{ name: "note.txt", dir: false }]; },
      platform as string, { wsl },
    );
    const path = "/home/O'Brien [literal]/中文";
    expect(await list(path, on)).toEqual([{ name: "note.txt", dir: false }]);
    if (native) {
      expect(calls).toEqual([]);
      expect(listed).toEqual([path]);
    } else {
      expect(listed).toEqual([]);
      expect(calls[0][0]).toBe("sh");
      expect(calls[0][1].at(-1)).toBe(path);
      expect(calls[0][2]).toEqual({ on });
    }
  }
});

test("Files surfaces a local listing error instead of masking it", async () => {
  const list = loadDirectory(async () => { throw new Error("must not spawn"); },
    async () => { throw new Error("cannot list `E:/gone`: Access is denied. (os error 5)"); }, "windows");
  await expect(list("E:/gone", null)).rejects.toThrow("Access is denied");
});
