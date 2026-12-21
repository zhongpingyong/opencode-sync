import { test, expect, afterEach } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile, readFile, symlink, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { backupFile, restoreFilesAdditive } from "../../src/core/restore"

/** Real temp dirs, all cleaned up after each test (same pattern as sessionFiles.test.ts). */
const created: string[] = []
async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `ocsync-restore-${label}-`))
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

/** src/dest/backup triple under one base dir, so `..` escapes have a real target. */
async function triple(): Promise<{ base: string; src: string; dest: string; backup: string }> {
  const base = await tempDir("base")
  return {
    base,
    src: path.join(base, "src"),
    dest: path.join(base, "dest"),
    backup: path.join(base, "backup"),
  }
}

// --- backupFile -------------------------------------------------------------

test("backupFile: copies an existing file into backupDir, mirroring its absolute layout", async () => {
  const { backup } = await triple()
  const file = await putFile(path.join(await tempDir("proj"), "sub", "a.txt"), "CONTENT")

  const backupPath = await backupFile(file, backup)

  expect(backupPath).not.toBeNull()
  expect(backupPath!.startsWith(backup + path.sep)).toBe(true)
  // Mirrored layout keeps the trailing components (native separators).
  expect(backupPath!.endsWith(path.join("sub", "a.txt"))).toBe(true)
  expect(await readFile(backupPath!, "utf8")).toBe("CONTENT")
})

test("backupFile: absent file returns null; a directory returns null", async () => {
  const { backup } = await triple()
  const dir = await tempDir("adir")

  expect(await backupFile(path.join(dir, "missing.txt"), backup)).toBeNull()
  expect(await backupFile(dir, backup)).toBeNull()
})

test("backupFile: repeat backup never clobbers earlier version", async () => {
  const { backup } = await triple()
  const file = await putFile(path.join(await tempDir("proj"), "a.txt"), "V1")

  const first = await backupFile(file, backup)
  await writeFile(file, "V2", "utf8")
  const second = await backupFile(file, backup)

  // Never clobber an earlier backup: the second copy lands beside the first
  // under the distinct `.bak-N` suffix.
  expect(first).not.toBeNull()
  expect(second).not.toBeNull()
  expect(second).not.toBe(first)
  expect(second!.endsWith(".bak-1")).toBe(true)
  expect(await readFile(first!, "utf8")).toBe("V1")
  expect(await readFile(second!, "utf8")).toBe("V2")
})

test("backupFile: `.bak-N` never aliases a genuine sibling named a.txt.1", async () => {
  const { backup } = await triple()
  const proj = await tempDir("alias-proj")
  const a = await putFile(path.join(proj, "a.txt"), "A1")
  const sibling = await putFile(path.join(proj, "a.txt.1"), "SIBLING")

  const first = await backupFile(a, backup)
  await writeFile(a, "A2", "utf8")
  const second = await backupFile(a, backup)
  const siblingBackup = await backupFile(sibling, backup)

  // Three DISTINCT paths: the repeat backup uses .bak-1, while the genuine
  // a.txt.1 file mirrors to its own name — no aliasing, no clobber.
  expect(new Set([first, second, siblingBackup]).size).toBe(3)
  expect(second!.endsWith(".bak-1")).toBe(true)
  expect(siblingBackup!.endsWith("a.txt.1")).toBe(true)
  expect(await readFile(first!, "utf8")).toBe("A1")
  expect(await readFile(second!, "utf8")).toBe("A2")
  expect(await readFile(siblingBackup!, "utf8")).toBe("SIBLING")
})

// --- restoreFilesAdditive: backup-before-overwrite --------------------------

test("restore: overwriting an existing dest backs up the ORIGINAL content first", async () => {
  const { src, dest, backup } = await triple()
  await putFile(path.join(src, "a.txt"), "NEW")
  await putFile(path.join(dest, "a.txt"), "OLD")

  const result = await restoreFilesAdditive(["a.txt"], src, dest, backup)

  expect(result.restored).toEqual(["a.txt"])
  expect(result.backedUp).toEqual(["a.txt"])
  expect(await readFile(path.join(dest, "a.txt"), "utf8")).toBe("NEW")
  const backups = await listFiles(backup)
  expect(backups.length).toBe(1)
  expect(await readFile(path.join(backup, backups[0]!), "utf8")).toBe("OLD")
})

test("restore: a new file is added without creating any backup", async () => {
  const { src, dest, backup } = await triple()
  await putFile(path.join(src, "a.txt"), "NEW")

  const result = await restoreFilesAdditive(["a.txt"], src, dest, backup)

  expect(result.restored).toEqual(["a.txt"])
  expect(result.backedUp).toEqual([])
  expect(await readFile(path.join(dest, "a.txt"), "utf8")).toBe("NEW")
  expect(await listFiles(backup)).toEqual([])
})

test("restore: dest files NOT listed are left untouched (no deletion propagation)", async () => {
  const { src, dest, backup } = await triple()
  await putFile(path.join(src, "a.txt"), "NEW")
  await putFile(path.join(dest, "keep.txt"), "KEEP")
  await putFile(path.join(dest, "sub", "deep.txt"), "DEEP")

  const result = await restoreFilesAdditive(["a.txt"], src, dest, backup)

  expect(result.restored).toEqual(["a.txt"])
  expect(await listFiles(dest)).toEqual(["a.txt", "keep.txt", "sub/deep.txt"])
  expect(await readFile(path.join(dest, "keep.txt"), "utf8")).toBe("KEEP")
  expect(await readFile(path.join(dest, "sub", "deep.txt"), "utf8")).toBe("DEEP")
  expect(await listFiles(backup)).toEqual([])
})

test("restore: `/`-normalized nested paths land at the native-separator dest", async () => {
  const { src, dest, backup } = await triple()
  await putFile(path.join(src, "src", "a.ts"), "export {}")

  const result = await restoreFilesAdditive(["src/a.ts"], src, dest, backup)

  expect(result.restored).toEqual(["src/a.ts"])
  expect(await readFile(path.join(dest, "src", "a.ts"), "utf8")).toBe("export {}")
  expect(await listFiles(dest)).toEqual(["src/a.ts"])
})

test("restore: entries whose src is missing are skipped", async () => {
  const { src, dest, backup } = await triple()
  await putFile(path.join(src, "a.txt"), "A")

  const result = await restoreFilesAdditive(["gone.txt", "a.txt"], src, dest, backup)

  expect(result.restored).toEqual(["a.txt"])
  expect(result.backedUp).toEqual([])
  expect(await listFiles(dest)).toEqual(["a.txt"])
})

test("restore: empty relPaths writes nothing", async () => {
  const { src, dest, backup } = await triple()
  await putFile(path.join(dest, "keep.txt"), "KEEP")

  const result = await restoreFilesAdditive([], src, dest, backup)

  expect(result).toEqual({ restored: [], backedUp: [] })
  expect(await listFiles(dest)).toEqual(["keep.txt"])
})

// --- Review Focus 3: containment + component sanitization -------------------

test("restore: `..` escape is rejected even when the escaped src exists", async () => {
  const { base, src, dest, backup } = await triple()
  // srcDir/../outside.txt exists, so an unguarded copy would clobber the canary.
  const canary = await putFile(path.join(base, "outside.txt"), "CANARY")

  const result = await restoreFilesAdditive(["../outside.txt"], src, dest, backup)

  expect(result.restored).toEqual([])
  expect(result.backedUp).toEqual([])
  expect(await readFile(canary, "utf8")).toBe("CANARY")
  expect(await listFiles(dest)).toEqual([])
})

test("restore: normalizer-escape components (`.. `, `foo.`, `bar `) are rejected", async () => {
  const { base, src, dest, backup } = await triple()
  const before = await listFiles(base)

  const result = await restoreFilesAdditive(
    [".. /inner.txt", "foo./x.txt", "bar /y.txt", "a/../../out.txt", "..", ".", ""],
    src,
    dest,
    backup,
  )

  expect(result.restored).toEqual([])
  expect(result.backedUp).toEqual([])
  expect(await listFiles(dest)).toEqual([])
  expect(await listFiles(base)).toEqual(before)
})

test("restore: absolute relPaths are rejected (native, posix and drive forms)", async () => {
  const { base, src, dest, backup } = await triple()
  const canary = await putFile(path.join(base, "canary.txt"), "CANARY")

  const result = await restoreFilesAdditive(
    [canary, "/etc/passwd", "C:/canary.txt", "\\\\server\\share\\x"],
    src,
    dest,
    backup,
  )

  expect(result.restored).toEqual([])
  expect(await readFile(canary, "utf8")).toBe("CANARY")
  expect(await listFiles(dest)).toEqual([])
})

test("restore: a pre-existing dest DIRECTORY at the relPath is never deleted or replaced", async () => {
  const { src, dest, backup } = await triple()
  await putFile(path.join(src, "slot"), "FILE")
  await putFile(path.join(dest, "slot", "inner.txt"), "INNER")

  const result = await restoreFilesAdditive(["slot"], src, dest, backup)

  expect(result.restored).toEqual([])
  expect(await listFiles(dest)).toEqual(["slot/inner.txt"])
  expect(await readFile(path.join(dest, "slot", "inner.txt"), "utf8")).toBe("INNER")
})

test.skipIf(process.platform === "win32")(
  "restore: a symlinked dest dir pointing outside destDir is not written through",
  async () => {
    const { src, dest, backup } = await triple()
    const foreign = await tempDir("foreign")
    await putFile(path.join(src, "link", "pwn.txt"), "PWN")
    await mkdir(dest, { recursive: true })
    await symlink(foreign, path.join(dest, "link"))

    const result = await restoreFilesAdditive(["link/pwn.txt"], src, dest, backup)

    expect(result.restored).toEqual([])
    expect(await listFiles(foreign)).toEqual([])
  },
)

test.skipIf(process.platform === "win32")(
  "restore: a pre-existing dest symlink pointing outside destDir is not written through",
  async () => {
    const { src, dest, backup } = await triple()
    const foreign = await tempDir("foreign")
    const secret = await putFile(path.join(foreign, "secret.txt"), "SECRET")
    await putFile(path.join(src, "escape.txt"), "PWN")
    await mkdir(dest, { recursive: true })
    await symlink(secret, path.join(dest, "escape.txt"))

    const result = await restoreFilesAdditive(["escape.txt"], src, dest, backup)

    expect(result.restored).toEqual([])
    expect(await readFile(secret, "utf8")).toBe("SECRET")
  },
)

test.skipIf(process.platform === "win32")(
  "restore: a DANGLING dest symlink pointing outside destDir is not written through",
  async () => {
    const { src, dest, backup } = await triple()
    const foreign = await tempDir("foreign")
    await putFile(path.join(src, "dangling.txt"), "PWN")
    await mkdir(dest, { recursive: true })
    await symlink(path.join(foreign, "created.txt"), path.join(dest, "dangling.txt"))

    const result = await restoreFilesAdditive(["dangling.txt"], src, dest, backup)

    expect(result.restored).toEqual([])
    expect(await listFiles(foreign)).toEqual([])
  },
)

test.skipIf(process.platform !== "win32")(
  "restore: case-variant duplicates on a case-insensitive dest back up only ONCE",
  async () => {
    const { src, dest, backup } = await triple()
    await putFile(path.join(src, "a.txt"), "FINAL")
    await putFile(path.join(dest, "a.txt"), "ORIGINAL")

    const result = await restoreFilesAdditive(["a.txt", "A.TXT"], src, dest, backup)

    expect(result.backedUp).toEqual(["a.txt"])
    expect(await readFile(path.join(dest, "a.txt"), "utf8")).toBe("FINAL")
    const backups = await listFiles(backup)
    expect(backups.length).toBe(1)
    expect(await readFile(path.join(backup, backups[0]!), "utf8")).toBe("ORIGINAL")
  },
)

// --- Review Focus 5: last-wins dedup, backup once ---------------------------

test("restore: duplicate entries — last copy wins, pre-existing dest backed up ONCE", async () => {
  const { src, dest, backup } = await triple()
  await putFile(path.join(src, "dup.txt"), "FINAL")
  await putFile(path.join(dest, "dup.txt"), "ORIGINAL")

  const result = await restoreFilesAdditive(["dup.txt", "dup.txt"], src, dest, backup)

  expect(result.restored).toEqual(["dup.txt"])
  expect(result.backedUp).toEqual(["dup.txt"])
  expect(await readFile(path.join(dest, "dup.txt"), "utf8")).toBe("FINAL")
  const backups = await listFiles(backup)
  expect(backups.length).toBe(1)
  // The single backup must hold the ORIGINAL, not the first restored copy.
  expect(await readFile(path.join(backup, backups[0]!), "utf8")).toBe("ORIGINAL")
})

test("restore: duplicate entries with no pre-existing dest create no backup", async () => {
  const { src, dest, backup } = await triple()
  await putFile(path.join(src, "dup.txt"), "FINAL")

  const result = await restoreFilesAdditive(["dup.txt", "dup.txt"], src, dest, backup)

  expect(result.restored).toEqual(["dup.txt"])
  expect(result.backedUp).toEqual([])
  expect(await listFiles(backup)).toEqual([])
  expect(await readFile(path.join(dest, "dup.txt"), "utf8")).toBe("FINAL")
})

test("restore: separator variants of one path hit one dest and back up once", async () => {
  const { src, dest, backup } = await triple()
  await putFile(path.join(src, "sub", "a.txt"), "FINAL")
  await putFile(path.join(dest, "sub", "a.txt"), "ORIGINAL")

  const result = await restoreFilesAdditive(["sub/a.txt", "sub\\a.txt"], src, dest, backup)

  expect(result.restored).toEqual(["sub/a.txt"])
  expect(result.backedUp).toEqual(["sub/a.txt"])
  expect(await listFiles(dest)).toEqual(["sub/a.txt"])
  const backups = await listFiles(backup)
  expect(backups.length).toBe(1)
  expect(await readFile(path.join(backup, backups[0]!), "utf8")).toBe("ORIGINAL")
})

// ---------------------------------------------------------------------------
// Task 11: win32 case-insensitive `restored` dedup
// ---------------------------------------------------------------------------

test("win32: case-variant spellings of one dest are reported once (first spelling wins)", async () => {
  const { src, dest, backup } = await triple()
  await putFile(path.join(src, "A.txt"), "NEW")

  const result = await restoreFilesAdditive(["A.txt", "a.txt"], src, dest, backup, "win32")

  expect(result.restored).toEqual(["A.txt"])
  expect(await readFile(path.join(dest, "A.txt"), "utf8")).toBe("NEW")
})

test.skipIf(process.platform !== "win32")(
  "posix semantics keep case-variants distinct in `restored` (platform override)",
  async () => {
    const { src, dest, backup } = await triple()
    await putFile(path.join(src, "A.txt"), "NEW")

    const result = await restoreFilesAdditive(["A.txt", "a.txt"], src, dest, backup, "linux")

    // On NTFS both spellings hit the same file; posix semantics report both.
    expect(result.restored).toEqual(["A.txt", "a.txt"])
  },
)
