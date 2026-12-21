import { test, expect, afterEach } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile, readFile, symlink, readdir, chmod } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { extractWrittenPaths, collectFiles, collectDirectory, isSafeRelPath } from "../../src/core/sessionFiles"
import type { ExportBundle } from "../../src/core/types"

/** Placeholder absolute project dir used inside the fixture (rebased per test). */
const FIXTURE_PROJECT = "/home/tester/projects/demo"

function loadFixture(): ExportBundle {
  const text = readFileSync(path.join(import.meta.dir, "..", "fixtures", "session-with-tools.json"), "utf8")
  return JSON.parse(text) as ExportBundle
}

/** Real temp dirs, all cleaned up after each test (same pattern as git.test.ts). */
const created: string[] = []
async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `ocsync-files-${label}-`))
  created.push(dir)
  return dir
}
afterEach(async () => {
  while (created.length > 0) {
    const dir = created.pop()!
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

/** Write a file, creating parent dirs. Returns its absolute path. */
async function putFile(file: string, content: string): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content, "utf8")
  return file
}

/** All files under dir as sorted posix relative paths; [] when dir is absent. */
async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  async function walk(d: string): Promise<void> {
    let entries
    try {
      entries = await readdir(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = path.join(d, e.name)
      if (e.isDirectory()) await walk(full)
      else if (e.isFile()) out.push(path.relative(dir, full).split(path.sep).join("/"))
    }
  }
  await walk(dir)
  return out.sort()
}

// ---------------------------------------------------------------------------
// extractWrittenPaths
// ---------------------------------------------------------------------------

test("extractWrittenPaths: unique write/edit paths from the fixture, other tools ignored", () => {
  const paths = extractWrittenPaths(loadFixture())
  expect(paths).toEqual([`${FIXTURE_PROJECT}/src/a.ts`, `${FIXTURE_PROJECT}/src/b.ts`])
})

test("extractWrittenPaths: ignores non-tool parts, bad input, other tool names; filePath fallback", () => {
  const bundle: ExportBundle = {
    info: { id: "ses_x", title: "edge cases" },
    messages: [
      { id: "m1", type: "user", text: "no content array at all" },
      {
        id: "m2",
        type: "assistant",
        content: [
          { type: "text", name: "write", text: "not a tool part" },
          { type: "tool", name: "write", state: { status: "completed" } },
          { type: "tool", name: "edit", state: { input: { path: 42 } } },
          { type: "tool", name: "write", state: { input: { path: "" } } },
          { type: "tool", name: "grep", state: { input: { path: "/ignored/g.ts" } } },
          { type: "tool", name: "write", state: { input: { filePath: "/fallback/f.ts" } } },
        ],
      },
    ],
  }
  expect(extractWrittenPaths(bundle)).toEqual(["/fallback/f.ts"])
})

test("extractWrittenPaths: returns [] when no tool parts exist", () => {
  const bundle: ExportBundle = {
    info: { id: "ses_plain", title: "plain" },
    messages: [
      { id: "m1", type: "user", text: "hi" },
      { id: "m2", type: "assistant", content: [{ type: "text", text: "hello" }] },
    ],
  }
  expect(extractWrittenPaths(bundle)).toEqual([])
})

// ---------------------------------------------------------------------------
// collectFiles
// ---------------------------------------------------------------------------

test("collectFiles: copies existing files preserving layout, returns posix relative paths", async () => {
  const project = await tempDir("proj")
  const dest = await tempDir("dest")
  const a = await putFile(path.join(project, "src", "a.ts"), "A")
  const deep = await putFile(path.join(project, "src", "nested", "deep.txt"), "D")
  const top = await putFile(path.join(project, "top.md"), "T")

  const copied = await collectFiles([a, deep, top], project, dest)

  expect(copied).toEqual(["src/a.ts", "src/nested/deep.txt", "top.md"])
  expect(await listFiles(dest)).toEqual(["src/a.ts", "src/nested/deep.txt", "top.md"])
  expect(await readFile(path.join(dest, "src", "a.ts"), "utf8")).toBe("A")
  expect(await readFile(path.join(dest, "src", "nested", "deep.txt"), "utf8")).toBe("D")
  expect(await readFile(path.join(dest, "top.md"), "utf8")).toBe("T")
})

test("collectFiles: relative paths resolve against projectDir", async () => {
  const project = await tempDir("proj")
  const dest = await tempDir("dest")
  await putFile(path.join(project, "src", "a.ts"), "A")
  await putFile(path.join(project, "top.md"), "T")

  const copied = await collectFiles(["src/a.ts", "top.md"], project, dest)

  expect(copied).toEqual(["src/a.ts", "top.md"])
  expect(await listFiles(dest)).toEqual(["src/a.ts", "top.md"])
})

test("collectFiles: skips a path that does not exist on disk", async () => {
  const project = await tempDir("proj")
  const dest = await tempDir("dest")
  const a = await putFile(path.join(project, "src", "a.ts"), "A")

  const copied = await collectFiles([a, path.join(project, "src", "missing.ts")], project, dest)

  expect(copied).toEqual(["src/a.ts"])
  expect(await listFiles(dest)).toEqual(["src/a.ts"])
})

test("collectFiles: deduplicates repeated paths", async () => {
  const project = await tempDir("proj")
  const dest = await tempDir("dest")
  const a = await putFile(path.join(project, "src", "a.ts"), "A")

  const copied = await collectFiles([a, a, "src/a.ts"], project, dest)

  expect(copied).toEqual(["src/a.ts"])
  expect(await listFiles(dest)).toEqual(["src/a.ts"])
})

test("collectFiles: fixture paths rebased onto a real projectDir are collected", async () => {
  const project = await tempDir("proj")
  const dest = await tempDir("dest")
  await putFile(path.join(project, "src", "a.ts"), "export const a = 2\n")
  await putFile(path.join(project, "src", "b.ts"), "export const b = 2\n")
  const paths = extractWrittenPaths(loadFixture()).map((p) => p.replace(FIXTURE_PROJECT, project))

  const copied = await collectFiles(paths, project, dest)

  expect(copied).toEqual(["src/a.ts", "src/b.ts"])
  expect(await readFile(path.join(dest, "src", "b.ts"), "utf8")).toBe("export const b = 2\n")
})

// Review Focus 3: hostile/foreign paths must never write outside the mapped dir.

test("collectFiles: rejects a `..` escape; nothing is written outside destDir", async () => {
  const parent = await tempDir("parent")
  const project = path.join(parent, "proj")
  const dest = await tempDir("dest")
  const secret = await putFile(path.join(parent, "secret.txt"), "SECRET")
  const ok = await putFile(path.join(project, "ok.txt"), "OK")
  const escape = path.join(project, "..", "secret.txt")

  const copied = await collectFiles([escape, ok], project, dest)

  expect(copied).toEqual(["ok.txt"])
  expect(await listFiles(dest)).toEqual(["ok.txt"])
  expect(await readFile(secret, "utf8")).toBe("SECRET")
})

test("collectFiles: rejects a foreign absolute path outside projectDir", async () => {
  const project = await tempDir("proj")
  const foreign = await tempDir("foreign")
  const dest = await tempDir("dest")
  const secret = await putFile(path.join(foreign, "secret.ts"), "FOREIGN")
  const ok = await putFile(path.join(project, "ok.txt"), "OK")

  const copied = await collectFiles([secret, ok], project, dest)

  expect(copied).toEqual(["ok.txt"])
  expect(await listFiles(dest)).toEqual(["ok.txt"])
  expect(await readFile(secret, "utf8")).toBe("FOREIGN")
})

test.skipIf(process.platform !== "win32")(
  "collectFiles: rejects an absolute path on another drive (foreign machine)",
  async () => {
    const project = await tempDir("proj")
    const dest = await tempDir("dest")
    const ok = await putFile(path.join(project, "ok.txt"), "OK")

    const copied = await collectFiles(["Z:\\ocsync-nonexistent\\evil.ts", ok], project, dest)

    expect(copied).toEqual(["ok.txt"])
    expect(await listFiles(dest)).toEqual(["ok.txt"])
  },
)

test("collectFiles: skips projectDir itself and directories", async () => {
  const project = await tempDir("proj")
  const dest = await tempDir("dest")
  const a = await putFile(path.join(project, "src", "a.ts"), "A")

  const copied = await collectFiles([project, path.join(project, "src"), a], project, dest)

  expect(copied).toEqual(["src/a.ts"])
  expect(await listFiles(dest)).toEqual(["src/a.ts"])
})

test("collectFiles: one bad path never aborts the whole collection", async () => {
  const parent = await tempDir("parent")
  const project = path.join(parent, "proj")
  const dest = await tempDir("dest")
  await putFile(path.join(parent, "secret.txt"), "SECRET")
  const ok = await putFile(path.join(project, "ok.txt"), "OK")

  const copied = await collectFiles(
    [
      path.join(project, "..", "secret.txt"),
      path.join(project, "missing.txt"),
      path.join(project, "..", "..", "etc", "passwd"),
      ok,
    ],
    project,
    dest,
  )

  expect(copied).toEqual(["ok.txt"])
  expect(await listFiles(dest)).toEqual(["ok.txt"])
})

test("collectFiles: returns [] when projectDir does not exist", async () => {
  const parent = await tempDir("parent")
  const dest = await tempDir("dest")

  const copied = await collectFiles([path.join(parent, "absent", "a.ts")], path.join(parent, "absent"), dest)

  expect(copied).toEqual([])
  expect(await listFiles(dest)).toEqual([])
})

test.skipIf(process.platform === "win32")(
  "collectFiles: a symlink pointing outside projectDir is not copied",
  async () => {
    const project = await tempDir("proj")
    const foreign = await tempDir("foreign")
    const dest = await tempDir("dest")
    const secret = await putFile(path.join(foreign, "secret.ts"), "FOREIGN")
    const ok = await putFile(path.join(project, "ok.txt"), "OK")
    await symlink(secret, path.join(project, "link.ts"))

    const copied = await collectFiles([path.join(project, "link.ts"), ok], project, dest)

    expect(copied).toEqual(["ok.txt"])
    expect(await listFiles(dest)).toEqual(["ok.txt"])
  },
)

// ---------------------------------------------------------------------------
// collectDirectory
// ---------------------------------------------------------------------------

test("collectDirectory: copies the tree honoring ignores, returns posix relative paths", async () => {
  const project = await tempDir("proj")
  const dest = await tempDir("dest")
  await putFile(path.join(project, "src", "a.ts"), "A")
  await putFile(path.join(project, "src", "nested", "b.txt"), "B")
  await putFile(path.join(project, "README.md"), "R")
  await putFile(path.join(project, "node_modules", "pkg", "index.js"), "N")
  await putFile(path.join(project, ".git", "config"), "G")
  await putFile(path.join(project, "dist", "out.js"), "O")

  const copied = await collectDirectory(project, dest, ["node_modules", ".git", "dist"])

  expect(copied).toEqual(["README.md", "src/a.ts", "src/nested/b.txt"])
  expect(await listFiles(dest)).toEqual(["README.md", "src/a.ts", "src/nested/b.txt"])
  expect(await readFile(path.join(dest, "src", "nested", "b.txt"), "utf8")).toBe("B")
})

test("collectDirectory: ignores match at any depth and by project-relative path", async () => {
  const project = await tempDir("proj")
  const dest = await tempDir("dest")
  await putFile(path.join(project, "keep.ts"), "K")
  await putFile(path.join(project, "a", "node_modules", "x.js"), "X")
  await putFile(path.join(project, "src", "generated", "g.ts"), "G")
  await putFile(path.join(project, "src", "main.ts"), "M")

  const copied = await collectDirectory(project, dest, ["node_modules", "src/generated"])

  expect(copied).toEqual(["keep.ts", "src/main.ts"])
  expect(await listFiles(dest)).toEqual(["keep.ts", "src/main.ts"])
})

test("collectDirectory: empty ignores copies everything", async () => {
  const project = await tempDir("proj")
  const dest = await tempDir("dest")
  await putFile(path.join(project, "a.ts"), "A")
  await putFile(path.join(project, "node_modules", "x.js"), "X")

  const copied = await collectDirectory(project, dest, [])

  expect(copied).toEqual(["a.ts", "node_modules/x.js"])
  expect(await listFiles(dest)).toEqual(["a.ts", "node_modules/x.js"])
})

test("collectDirectory: returns [] for an empty projectDir", async () => {
  const project = await tempDir("proj")
  const dest = await tempDir("dest")

  const copied = await collectDirectory(project, dest, ["node_modules"])

  expect(copied).toEqual([])
  expect(await listFiles(dest)).toEqual([])
})

test.skipIf(process.platform === "win32")(
  "collectDirectory: skips symlinks (no foreign content, no cycles)",
  async () => {
    const project = await tempDir("proj")
    const foreign = await tempDir("foreign")
    const dest = await tempDir("dest")
    await putFile(path.join(project, "real.txt"), "R")
    const secret = await putFile(path.join(foreign, "secret.ts"), "FOREIGN")
    await symlink(secret, path.join(project, "link.ts"))
    await symlink(project, path.join(project, "loop"))

    const copied = await collectDirectory(project, dest, [])

    expect(copied).toEqual(["real.txt"])
    expect(await listFiles(dest)).toEqual(["real.txt"])
  },
)

// --- Regression: normalizer-escape component names (Review Focus 3 hardening) ---
// A literal ".. " directory (legal on POSIX, creatable via \\?\ on Windows) passes
// the lexical containment check, but downstream normalizers (git-for-Windows,
// shells, Task 6's restore writer) collapse ".. " -> ".." and escape the mapped
// dir. Components ending in "." or " " are Windows-forbidden the same way. Such
// paths must be skipped: never returned as copied, never written.

test("collectFiles: skips normalizer-escape components (.. , foo., bar )", async () => {
  const project = await tempDir("proj")
  const dest = await tempDir("dest")
  const evil = await putFile(path.join(project, ".. ", "inner.txt"), "EVIL")
  const dot = await putFile(path.join(project, "foo.", "x.txt"), "DOT")
  const space = await putFile(path.join(project, "bar ", "y.txt"), "SPACE")
  const ok = await putFile(path.join(project, "src", "ok.ts"), "OK")

  const copied = await collectFiles([evil, dot, space, ok], project, dest)

  expect(copied).toEqual(["src/ok.ts"])
  expect(await listFiles(dest)).toEqual(["src/ok.ts"])
})

test("collectDirectory: skips normalizer-escape entries, keeps normal nested files", async () => {
  const project = await tempDir("proj")
  const dest = await tempDir("dest")
  await putFile(path.join(project, ".. ", "inner.txt"), "EVIL")
  await putFile(path.join(project, "foo.", "x.txt"), "DOT")
  await putFile(path.join(project, "bar ", "y.txt"), "SPACE")
  await putFile(path.join(project, "src", "nested", "ok.ts"), "OK")

  const copied = await collectDirectory(project, dest, [])

  expect(copied).toEqual(["src/nested/ok.ts"])
  expect(await listFiles(dest)).toEqual(["src/nested/ok.ts"])
})

test("isSafeRelPath: rejects escape components, accepts normal nested paths", () => {
  // Exactly "." / ".." components.
  expect(isSafeRelPath("a/./b")).toBe(false)
  expect(isSafeRelPath("a/../b")).toBe(false)
  expect(isSafeRelPath(".")).toBe(false)
  expect(isSafeRelPath("..")).toBe(false)
  // Trailing dot / space (Windows-forbidden, normalizer-escape).
  expect(isSafeRelPath(".. /inner.txt")).toBe(false)
  expect(isSafeRelPath("foo./x.txt")).toBe(false)
  expect(isSafeRelPath("bar /y.txt")).toBe(false)
  expect(isSafeRelPath("file.")).toBe(false)
  expect(isSafeRelPath("dir /f")).toBe(false)
  expect(isSafeRelPath("...")).toBe(false)
  // Backslash-separated variants are caught too (host-independent).
  expect(isSafeRelPath(".. \\inner.txt")).toBe(false)
  expect(isSafeRelPath("foo.\\x.txt")).toBe(false)
  // Empty / malformed.
  expect(isSafeRelPath("")).toBe(false)
  expect(isSafeRelPath("a//b")).toBe(false)
  // Normal nested paths, including interior dots/spaces, are fine.
  expect(isSafeRelPath("src/ok.ts")).toBe(true)
  expect(isSafeRelPath("src/nested/deep.txt")).toBe(true)
  expect(isSafeRelPath("a.b/c")).toBe(true)
  expect(isSafeRelPath("a/b c/d")).toBe(true)
  expect(isSafeRelPath("my.dir/some file.txt")).toBe(true)
  expect(isSafeRelPath("top.md")).toBe(true)
})

// Item 3: one failing entry must not abort the whole walk (matches collectFiles).
// Cross-platform trigger: pre-create dest/sub as a FILE so copying sub/b.txt hits
// mkdir-on-file (EEXIST) for that one entry while its siblings still copy.
test("collectDirectory: one failing entry does not abort the walk", async () => {
  const project = await tempDir("proj")
  const dest = await tempDir("dest")
  await putFile(path.join(project, "a.txt"), "A")
  await putFile(path.join(project, "sub", "b.txt"), "B")
  await writeFile(path.join(dest, "sub"), "blocker")

  const copied = await collectDirectory(project, dest, [])

  expect(copied).toEqual(["a.txt"])
  expect(await readFile(path.join(dest, "a.txt"), "utf8")).toBe("A")
})

// Literal unreadable source (POSIX; root bypasses mode bits, so skip there too).
test.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))(
  "collectDirectory: skips an unreadable source file and continues",
  async () => {
    const project = await tempDir("proj")
    const dest = await tempDir("dest")
    await putFile(path.join(project, "good.txt"), "G")
    const bad = await putFile(path.join(project, "bad.txt"), "B")
    await chmod(bad, 0o000)
    try {
      const copied = await collectDirectory(project, dest, [])
      expect(copied).toEqual(["good.txt"])
      expect(await readFile(path.join(dest, "good.txt"), "utf8")).toBe("G")
    } finally {
      await chmod(bad, 0o644) // restore so cleanup can remove it
    }
  },
)

// ---------------------------------------------------------------------------
// Task 11: win32 case-insensitive dedup + no residue on late copy failure
// ---------------------------------------------------------------------------

test("win32: case-variant spellings of ONE file are deduplicated (first spelling wins)", async () => {
  const project = await tempDir("case-proj")
  const dest = await tempDir("case-dest")
  const a = await putFile(path.join(project, "src", "A.ts"), "A")
  const variant = path.join(project, "src", "a.ts")
  const copied = await collectFiles([a, variant], project, dest, "win32")
  expect(copied).toEqual(["src/A.ts"])
  expect(await listFiles(dest)).toEqual(["src/A.ts"])
})

test.skipIf(process.platform !== "win32")(
  "posix semantics keep case-variants distinct (platform override)",
  async () => {
    const project = await tempDir("case-proj2")
    const dest = await tempDir("case-dest2")
    const a = await putFile(path.join(project, "src", "A.ts"), "A")
    // On NTFS both spellings name the same file; with posix semantics they are
    // two entries and both are reported (the host FS still stores one file).
    const copied = await collectFiles([a, path.join(project, "src", "a.ts")], project, dest, "linux")
    expect(copied).toEqual(["src/A.ts", "src/a.ts"])
  },
)

test("a blocked target (pre-existing dir) fails cleanly: no temp residue, others still collected", async () => {
  const project = await tempDir("block-proj")
  const dest = await tempDir("block-dest")
  const blocked = await putFile(path.join(project, "sub", "a.txt"), "A")
  const good = await putFile(path.join(project, "good.txt"), "G")
  // A DIRECTORY at the target path makes the final rename fail.
  await mkdir(path.join(dest, "sub", "a.txt"), { recursive: true })
  const copied = await collectFiles([blocked, good], project, dest)
  expect(copied).toEqual(["good.txt"])
  // The blocking directory is untouched; no `.ocsync-copy-*` temp file remains.
  expect(await listFiles(dest)).toEqual(["good.txt"])
  const entries = await readdir(path.join(dest, "sub"), { withFileTypes: true })
  expect(entries.map((e) => e.name)).toEqual(["a.txt"])
  expect(entries[0]!.isDirectory()).toBe(true)
})

test.skipIf(process.platform === "win32")(
  "an unreadable source leaves NO empty-dir residue (dirs created only for a successful copy)",
  async () => {
    const project = await tempDir("residue-proj")
    const dest = path.join(await tempDir("residue-base"), "dest") // does not exist yet
    const bad = await putFile(path.join(project, "deep", "nested", "bad.txt"), "B")
    await chmod(bad, 0o000)
    try {
      const copied = await collectFiles([bad], project, dest)
      expect(copied).toEqual([])
      // Neither dest nor any intermediate dir was left behind.
      expect(await listFiles(dest)).toEqual([])
      const { existsSync } = await import("node:fs")
      expect(existsSync(dest)).toBe(false)
    } finally {
      await chmod(bad, 0o644)
    }
  },
)
