import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import type { Manifest, ManifestEntry } from "./types"

const MANIFEST_FILE = "manifest.json"

function emptyManifest(): Manifest {
  return { version: 1, sessions: {} }
}

/**
 * Read `<repoDir>/manifest.json`. Missing or empty/whitespace-only file ->
 * empty manifest. Invalid JSON throws: never silently discard tracking data.
 */
export async function readManifest(repoDir: string): Promise<Manifest> {
  let text: string
  try {
    text = await readFile(path.join(repoDir, MANIFEST_FILE), "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptyManifest()
    throw err
  }
  if (text.trim() === "") return emptyManifest()
  return JSON.parse(text) as Manifest
}

/** Write the manifest as pretty JSON, creating `repoDir` if needed. */
export async function writeManifest(repoDir: string, m: Manifest): Promise<void> {
  await mkdir(repoDir, { recursive: true })
  await writeFile(path.join(repoDir, MANIFEST_FILE), JSON.stringify(m, null, 2) + "\n", "utf8")
}

/** Per-category sourceIds from comparing incoming entries against this machine. */
export type IncomingDiff = {
  fresh: string[]
  updated: string[]
  unchanged: string[]
  localNewer: string[]
}

/**
 * Classify incoming manifest entries (by sourceId) for this machine.
 *
 * Review Focus 1: the local side of the comparison is the LIVE local session's
 * current `updated` (`liveLocalUpdated`), NOT the manifest's stored timestamp,
 * so local unsynced newer work is never regressed.
 *
 * - No local copy on this machine (`localId[machineId]` absent) -> fresh.
 * - Local session vanished (`live` undefined) -> updated: re-import the
 *   incoming copy. Documented choice: restoring data beats skipping it, and
 *   import is id-preserving/dedup-safe, so re-import cannot duplicate.
 * - incoming.updated > live -> updated (replace via backup->delete->reimport).
 * - incoming.updated === live -> unchanged.
 * - incoming.updated < live -> localNewer (keep local, skip).
 */
export function diffIncoming(
  incoming: ManifestEntry[],
  local: Manifest,
  machineId: string,
  liveLocalUpdated: Record<string, number>,
): IncomingDiff {
  const diff: IncomingDiff = { fresh: [], updated: [], unchanged: [], localNewer: [] }
  for (const e of incoming) {
    const localId = local.sessions[e.sourceId]?.localId[machineId]
    if (localId === undefined) {
      diff.fresh.push(e.sourceId)
      continue
    }
    const live = liveLocalUpdated[e.sourceId]
    if (live === undefined || e.updated > live) diff.updated.push(e.sourceId)
    else if (e.updated === live) diff.unchanged.push(e.sourceId)
    else diff.localNewer.push(e.sourceId)
  }
  return diff
}
