import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { copyFile, mkdir, readdir, realpath, rename, rmdir, stat, unlink } from "node:fs/promises"
import path from "node:path"
import type { ExportBundle } from "./types"

/**
 * Session file extraction + collection.
 *
 * `extractWrittenPaths` reads the verified export shape: assistant messages
 * carry `content` parts; a tool part is `{ type:"tool", name, state, ... }`
 * and `write`/`edit` tools keep the file path in `state.input.path` (absolute
 * on the source machine). All other tool names are ignored.
 *
 * Returned relative paths always use `/` separators so manifests stay stable
 * across machines; filesystem operations use native paths internally.
 */

/** Only these tools produce files worth collecting. */
const FILE_TOOLS = new Set(["write", "edit"])

/**
 * Unique `state.input.path` values from `write`/`edit` tool parts, in
 * first-seen order, exactly as found (absolute). `filePath` is accepted as a
 * fallback field. Non-tool parts, other tools and missing/non-string paths
 * are ignored. Relativization happens in `collectFiles`.
 */
export function extractWrittenPaths(bundle: ExportBundle): string[] {
  const seen = new Set<string>()
  const paths: string[] = []
  for (const message of bundle.messages ?? []) {
    for (const part of message.content ?? []) {
      if (part.type !== "tool" || !FILE_TOOLS.has(part.name ?? "")) continue
      const input = part.state?.input
      const raw = input?.path ?? input?.filePath
      if (typeof raw !== "string" || raw.length === 0) continue
      if (seen.has(raw)) continue
      seen.add(raw)
      paths.push(raw)
    }
  }
  return paths
}

/**
 * Lexical containment: `candidate` must be strictly inside `root` (both
 * absolute and normalized). Rejects `..` escapes, the root itself, and
 * foreign absolute paths (`path.relative` yields `..`-prefixed or, across
 * Windows drives, an absolute result). Shared with restore.ts (single rule,
 * no drift).
 */
export function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)
}

/**
 * Place `src` at `target` under `destRoot`: copy to a TEMP file in destRoot
 * first, then create the target's parent dirs and rename into place. A late
 * failure (copy or rename) removes the temp file and any dirs this call
 * created, bottom-up and empty-only — no empty-dir residue, and an existing
 * file at `target` is replaced atomically (rename), never left half-written.
 */
async function placeFile(src: string, target: string, destRoot: string): Promise<void> {
  // Dirs that do not exist yet, leaf-first: exactly what this call may create.
  const created: string[] = []
  let cur = path.dirname(target)
  for (;;) {
    if (existsSync(cur)) break
    created.push(cur)
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  const tmp = path.join(destRoot, `.ocsync-copy-${randomUUID()}`)
  try {
    await mkdir(destRoot, { recursive: true })
    await copyFile(src, tmp)
    await mkdir(path.dirname(target), { recursive: true })
    await rename(tmp, target)
  } catch (err) {
    await unlink(tmp).catch(() => {})
    // rmdir only removes EMPTY dirs: pre-existing content is never touched.
    for (const d of created) await rmdir(d).catch(() => {})
    throw err
  }
}

/**
 * Normalizer-escape guard for a relative path's components. A component that is
 * exactly `.`/`..`, or ends with `.` or a space, is legal on POSIX (and creatable
 * via `\\?\` on Windows) and libuv writes it literally — but downstream
 * normalizers (git-for-Windows, shells, restore writers) strip the trailing
 * dot/space or collapse `.. `, turning e.g. `.. /inner.txt` into an escape
 * outside the mapped dir. Reject such paths on every platform. Split on both
 * separators so the check is independent of the host's `path.sep`.
 */
export function isSafeRelPath(relPath: string): boolean {
  if (relPath.length === 0) return false
  for (const comp of relPath.split(/[\\/]/)) {
    if (comp === "" || comp === "." || comp === "..") return false
    if (comp.endsWith(".") || comp.endsWith(" ")) return false
  }
  return true
}

/**
 * Copy the given files into `destDir`, preserving their layout relative to
 * `projectDir`. Absolute paths are taken as-is, relative ones resolve against
 * `projectDir`. A path is copied only when it stays inside `projectDir`
 * (lexically AND after symlink resolution), has no normalizer-escape component
 * (see `isSafeRelPath`), and names an existing regular file; anything else is
 * skipped, never thrown. Returns the posix-style relative paths actually
 * copied, deduplicated, in first-copied order. On case-insensitive filesystems
 * (win32) `src/A.ts` and `src/a.ts` name ONE file and are deduplicated
 * case-insensitively (first spelling wins); pass `platform` to override the
 * host default in tests. Nothing is ever written outside `destDir`.
 */
export async function collectFiles(
  paths: string[],
  projectDir: string,
  destDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  const root = path.resolve(projectDir)
  const dest = path.resolve(destDir)
  // Compare realpaths so a symlinked projectDir (e.g. macOS /tmp) still matches.
  let realRoot = root
  try {
    realRoot = await realpath(root)
  } catch {
    // projectDir absent: nothing inside it can exist, every path will skip.
  }
  const copied = new Map<string, string>()
  for (const p of paths) {
    if (typeof p !== "string" || p.length === 0) continue
    try {
      const resolved = path.resolve(root, p)
      if (!isInside(root, resolved)) continue
      const info = await stat(resolved)
      if (!info.isFile()) continue
      // Defense in depth: a symlink inside the project may point outside it.
      const real = await realpath(resolved)
      if (!isInside(realRoot, real)) continue
      const relPath = path.relative(root, resolved)
      if (!isSafeRelPath(relPath)) continue
      const relPosix = relPath.split(path.sep).join("/")
      const key = platform === "win32" ? relPosix.toLowerCase() : relPosix
      if (copied.has(key)) continue
      const target = path.join(dest, relPath)
      await placeFile(resolved, target, dest)
      copied.set(key, relPosix)
    } catch {
      // One bad path (missing, unreadable, race) never aborts the collection.
    }
  }
  return [...copied.values()]
}

/** Normalize an ignore pattern to a bare posix-style name or project-relative path. */
function normalizePattern(pattern: string): string {
  return pattern.replaceAll("\\", "/").replace(/\/+$/, "")
}

/**
 * Ignore semantics (gitignore-lite, case-sensitive): a pattern matches an
 * entry's base name at any depth (`node_modules`), or its project-relative
 * path exactly or as a directory prefix (`src/generated`). Ignored directories
 * are pruned, so their contents are never visited.
 */
function isIgnored(relPosix: string, name: string, patterns: string[]): boolean {
  return patterns.some(
    (p) => name === p || relPosix === p || relPosix.startsWith(p + "/"),
  )
}

/**
 * Whole-directory fallback: copy every regular file under `projectDir` into
 * `destDir`, preserving layout, skipping `ignores` (e.g. `node_modules`,
 * `.git`), symlinks (avoids cycles and foreign content) and normalizer-escape
 * names (see `isSafeRelPath`). One unreadable/failing entry is skipped, never
 * aborting the walk (same tolerance as `collectFiles`). Returns the posix-style
 * relative paths copied, in deterministic walk order. Throws only if
 * `projectDir` itself cannot be read.
 */
export async function collectDirectory(
  projectDir: string,
  destDir: string,
  ignores: string[],
): Promise<string[]> {
  const root = path.resolve(projectDir)
  const dest = path.resolve(destDir)
  const patterns = ignores.map(normalizePattern).filter((p) => p.length > 0)
  const copied: string[] = []
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      try {
        const full = path.join(dir, entry.name)
        const rel = path.relative(root, full)
        if (!isSafeRelPath(rel)) continue
        if (isIgnored(rel.split(path.sep).join("/"), entry.name, patterns)) continue
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          await walk(full)
          continue
        }
        if (!entry.isFile()) continue
        const target = path.join(dest, rel)
        await placeFile(full, target, dest)
        copied.push(rel.split(path.sep).join("/"))
      } catch {
        // One unreadable/failing entry never aborts the walk (matches collectFiles).
      }
    }
  }
  await walk(root)
  return copied
}
