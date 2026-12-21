import { constants, copyFile, lstat, mkdir, realpath, stat } from "node:fs/promises"
import path from "node:path"
import { isInside, isSafeRelPath } from "./sessionFiles"

/**
 * Additive restore + backup (v1 safety net).
 *
 * Restore is ADDITIVE: files are added or overwritten, never deleted. A
 * pre-existing destination file is backed up BEFORE it is overwritten, and
 * only once per destination per call. relPaths arrive `/`-normalized (Task 5 /
 * manifest form); they are converted to native separators for filesystem work
 * and returned in `/`-normalized form again.
 *
 * Backup layout (deterministic): the source file's ABSOLUTE path is mirrored
 * under `backupDir`. The path root becomes one encoded directory component
 * (`encodeURIComponent`: `C:\` → `C%3A%5C`, `/` → `%2F`, UNC roots likewise),
 * followed by the remaining components as nested dirs. The mapping is
 * collision-free and keeps provenance. An existing backup is NEVER clobbered:
 * if the mirrored target already exists (earlier call), the copy lands at
 * `<target>.bak-1`, `<target>.bak-2`, … — a distinct suffix so it can never
 * alias a genuine sibling file actually named `a.txt.1`.
 */

/**
 * Copy `filePath` into `backupDir` under the deterministic mirrored layout
 * (see module doc). Returns the backup path, or null when `filePath` is
 * absent or not a regular file. Creates `backupDir` (and the mirrored parent
 * dirs) recursively. Never overwrites an existing backup file.
 */
export async function backupFile(filePath: string, backupDir: string): Promise<string | null> {
  const abs = path.resolve(filePath)
  let info
  try {
    info = await stat(abs)
  } catch {
    return null
  }
  if (!info.isFile()) return null

  const { root } = path.parse(abs)
  const components = abs.slice(root.length).split(path.sep).filter((c) => c.length > 0)
  const base = path.join(path.resolve(backupDir), encodeURIComponent(root), ...components)
  await mkdir(path.dirname(base), { recursive: true })

  // COPYFILE_EXCL + counter: keep every earlier backup, race-safe. The `.bak-N`
  // suffix cannot alias a genuine sibling file named `<file>.1`.
  let target = base
  for (let n = 1; ; n++) {
    try {
      await copyFile(abs, target, constants.COPYFILE_EXCL)
      return target
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        target = `${base}.bak-${n}`
        continue
      }
      throw err
    }
  }
}

/**
 * Symlink containment: walk up from `target` to its deepest EXISTING ancestor
 * (the target itself may not exist yet), resolve it, and require it to be the
 * dest root or strictly inside it. A symlinked dir/file pointing outside would
 * otherwise let a copy write outside `destDir`. `realRoot` must be the
 * realpath of the (existing) dest root.
 */
async function staysInside(realRoot: string, target: string): Promise<boolean> {
  // Inspect the target itself first: a DANGLING symlink must be rejected —
  // copyFile would follow it and create the link's (possibly foreign) target.
  let exists = false
  try {
    const link = await lstat(target)
    exists = true
    if (link.isSymbolicLink()) {
      const real = await realpath(target) // throws when dangling → rejected below
      return real === realRoot || isInside(realRoot, real)
    }
  } catch {
    if (exists) return false // dangling symlink: never write through it
  }
  let cur = target
  for (;;) {
    try {
      const real = await realpath(cur)
      return real === realRoot || isInside(realRoot, real)
    } catch {
      const parent = path.dirname(cur)
      if (parent === cur) return false
      cur = parent
    }
  }
}

/**
 * Restore `relPaths` (in order) from `srcDir` into `destDir`, additively.
 *
 * Per entry: reject absolute paths (posix AND win32 forms) and anything failing
 * `isSafeRelPath` (Task 5: `.`/`..`/empty components, components ending with
 * `.`/space — normalizer-escape guards); skip missing/non-file sources; verify
 * the destination stays inside `destDir` lexically AND after symlink
 * resolution. A pre-existing dest FILE is backed up once per call before the
 * first overwrite; a pre-existing dest DIRECTORY is never deleted or replaced
 * (entry skipped). Later duplicates overwrite earlier copies (last listed
 * wins) but never trigger a second backup — and a dest created by this call
 * itself is never backed up (backups capture PRE-CALL content only). Nothing
 * outside `destDir` is written and no unlisted file is ever deleted. One
 * failing entry is skipped, never aborting the restore; a failed backup means
 * no overwrite happens.
 *
 * Returns `/`-normalized relPaths: `restored` (deduplicated, first-restored
 * order; on case-insensitive filesystems — win32 — case-variant spellings of
 * one path are deduplicated case-insensitively, first spelling wins) and
 * `backedUp` (once per pre-existing dest that was backed up).
 *
 * NOTE: a src entry that is a symlink pointing OUTSIDE srcDir is followed for
 * READ (its content is copied in); this is safe because every WRITE still
 * lands inside destDir (lexical + symlink containment checks below).
 */
export async function restoreFilesAdditive(
  relPaths: string[],
  srcDir: string,
  destDir: string,
  backupDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{ restored: string[]; backedUp: string[] }> {
  const srcRoot = path.resolve(srcDir)
  const destRoot = path.resolve(destDir)
  await mkdir(destRoot, { recursive: true })
  // Compare realpaths so a symlinked destDir (e.g. macOS /tmp) still matches.
  const realRoot = await realpath(destRoot)

  const restored: string[] = []
  const backedUp: string[] = []
  const restoredSeen = new Set<string>()
  // Dests this call already handled: either backed up (pre-existing content)
  // or created by our own earlier copy. Neither may trigger another backup —
  // a backup must capture PRE-CALL content, never an intermediate restore.
  const processedDests = new Set<string>()

  for (const rel of relPaths) {
    if (typeof rel !== "string" || rel.length === 0) continue
    if (path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel)) continue
    if (!isSafeRelPath(rel)) continue
    // Split on both separators (matches isSafeRelPath) so `/`- and `\`-spelled
    // variants of one path map to the same native dest; rejoin with `/` for
    // the returned manifest form.
    const components = rel.split(/[\\/]/)
    const norm = components.join("/")
    const src = path.join(srcRoot, ...components)
    const dest = path.join(destRoot, ...components)
    if (!isInside(destRoot, dest)) continue // defense in depth
    try {
      const srcInfo = await stat(src)
      if (!srcInfo.isFile()) continue
      if (!(await staysInside(realRoot, dest))) continue
      let destInfo
      try {
        destInfo = await stat(dest)
      } catch {
        // dest absent: plain add, no backup.
      }
      if (destInfo) {
        // Never delete a directory (or other non-file) to make room for a file.
        if (!destInfo.isFile()) continue
        // Key on the canonical real path so case-variant spellings on
        // case-insensitive filesystems (Windows) still back up only ONCE.
        const key = await realpath(dest).catch(() => dest)
        if (!processedDests.has(key)) {
          const backupPath = await backupFile(dest, backupDir)
          processedDests.add(key)
          if (backupPath !== null) backedUp.push(norm)
        }
      }
      await mkdir(path.dirname(dest), { recursive: true })
      await copyFile(src, dest)
      // Mark dests we created ourselves so later duplicates don't back them up.
      processedDests.add(await realpath(dest).catch(() => dest))
      // win32: `A.txt` and `a.txt` name one file — report it once.
      const restoredKey = platform === "win32" ? norm.toLowerCase() : norm
      if (!restoredSeen.has(restoredKey)) {
        restoredSeen.add(restoredKey)
        restored.push(norm)
      }
    } catch {
      // One failing entry never aborts the restore; dest is only written
      // after its backup succeeded, so nothing is silently lost.
    }
  }
  return { restored, backedUp }
}
