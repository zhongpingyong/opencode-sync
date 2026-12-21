import { mkdir, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { setProjectDir } from "./config"
import { NothingToCommitError } from "./git"
import { diffIncoming } from "./manifest"
import { isSafeRelPath } from "./sessionFiles"
import type {
  Manifest,
  ManifestEntry,
  PullInput,
  PushInput,
  SessionInfo,
  SyncDeps,
  SyncReport,
} from "./types"

/**
 * Sync engine (Task 8): pure orchestration over injected collaborators
 * (`SyncDeps`). No CLI/git is invoked directly — the server part wires real
 * implementations; tests wire fakes. Safety mechanics encoded here:
 *
 * - Conflicts compare the LIVE local `updated`, never the manifest timestamp
 *   (pull via `diffIncoming` + a sourceId-keyed live map; push via the
 *   remote-newer guard).
 * - Running sessions are never exported/replaced/deleted; a replacement is
 *   also blocked when any local descendant is running (delete cascades).
 * - Update = back up local copy -> deleteSession -> importSession, in that
 *   order (import dedups on ids, so it cannot update in place — verified
 *   v2.6.6). A vanished local is a fresh import: no backup/delete, no abort.
 * - `deleteSession` clears the whole local tree, so before any delete every
 *   local descendant (even unsynced ones) is exported + backed up, then
 *   re-imported: incoming version when it wins, the backed-up local copy for
 *   localNewer/unmapped/unsynced members. Nothing is silently lost.
 * - Unmapped project on pull -> skip; nothing is imported or written. Push
 *   auto-registers the project with the session's OWN directory (no guessing).
 * - Files restore additively with backup-before-overwrite; when two sessions
 *   touch one file the newer `updated` is applied last (last-listed wins).
 * - Push stages exports + files + manifest (+ config) and commits + pushes as
 *   ONE atomic unit. A failed push leaves the remote untouched; the pending
 *   local commit is delivered on retry (NothingToCommit still pushes, and an
 *   exported===0 push still delivers pending commits).
 * - Pull commits its manifest localId update locally and pushes it
 *   best-effort (a failed delivery is reported, never aborts the pull), so
 *   the working tree stays clean for the next git.pull in either direction.
 * - A re-push reuses the STORED projectKey (the local projectId is
 *   path-derived and may differ per machine; flipping it would break the
 *   source machine's mapping).
 *
 * Layout: `<repoDir>/manifest.json`, `<repoDir>/sync.config.json`,
 * `<repoDir>/projects/<projectKey>/sessions/<sourceId>.json`,
 * `<repoDir>/projects/<projectKey>/files/<relPath>`.
 * `projectKey` = the session's `projectId` (OpenCode's worktree-derived id).
 * Backups live under `deps.backupDir` (LOCAL, never inside repoDir):
 * `sessions/` replaced conversations, `files/` pre-overwrite file copies,
 * `scratch/` transient exports awaiting backup.
 */

function emptyReport(): SyncReport {
  return { pushed: [], pulled: [], skipped: [], errors: [] }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** One safe path component: no separators, no `.`/`..`/normalizer escapes. */
function isSingleSafeComponent(name: string): boolean {
  return name.length > 0 && !/[\\/]/.test(name) && isSafeRelPath(name)
}

function sessionExportRel(projectKey: string, sourceId: string): string {
  return `projects/${projectKey}/sessions/${sourceId}.json`
}

function filesDirRel(projectKey: string): string {
  return `projects/${projectKey}/files`
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(value, null, 2) + "\n", "utf8")
}

/** Backups must never be committed: refuse a backupDir inside repoDir. */
function assertBackupDirOutsideRepo(deps: SyncDeps): void {
  const rel = path.relative(path.resolve(deps.repoDir), path.resolve(deps.backupDir))
  const inside = rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel))
  if (inside) {
    throw new Error(`backupDir must be outside repoDir (backups are never committed): ${deps.backupDir}`)
  }
}

/** Root first, then parents before children; manifest order breaks ties. */
function orderTreeMembers(entries: ManifestEntry[]): ManifestEntry[] {
  const byId = new Map(entries.map((e) => [e.sourceId, e]))
  const out: ManifestEntry[] = []
  const placed = new Set<string>()
  const root = entries.find((e) => e.sourceId === e.rootId)
  if (root !== undefined) {
    out.push(root)
    placed.add(root.sourceId)
  }
  let remaining = entries.filter((e) => !placed.has(e.sourceId))
  while (remaining.length > 0) {
    const ready = remaining.filter(
      (e) => e.parentSourceId === undefined || !byId.has(e.parentSourceId) || placed.has(e.parentSourceId),
    )
    if (ready.length === 0) {
      out.push(...remaining) // parent cycle: keep order, never loop forever
      break
    }
    for (const e of ready) {
      out.push(e)
      placed.add(e.sourceId)
    }
    remaining = remaining.filter((e) => !placed.has(e.sourceId))
  }
  return out
}

/**
 * Push the selected session trees to the central repo. Remote-newer entries
 * are refused; running members are skipped; everything else is exported,
 * collected, and delivered as one atomic commit + push.
 */
export async function push(deps: SyncDeps, input: PushInput): Promise<SyncReport> {
  const report = emptyReport()
  assertBackupDirOutsideRepo(deps)
  try {
    await deps.git.pull(deps.repoDir)
  } catch (err) {
    report.errors.push({ id: "git-pull", error: errorMessage(err) })
    return report
  }
  const manifest = await deps.readManifest(deps.repoDir)
  const originalConfig = await deps.readConfig(deps.repoDir)
  let config = originalConfig
  const fileMode = input.fileMode ?? config.fileMode
  const staged = new Set<string>()
  const seen = new Set<string>()
  let exported = 0

  for (const rootId of [...new Set(input.sessionIds)]) {
    let tree: SessionInfo[]
    try {
      tree = await deps.sessionTree(rootId)
    } catch (err) {
      report.errors.push({ id: rootId, error: errorMessage(err) })
      continue
    }
    for (const member of tree) {
      if (seen.has(member.id)) continue
      seen.add(member.id)
      try {
        const remote = manifest.sessions[member.id]
        // Re-push MUST keep the stored projectKey: the local projectId is
        // path-derived and may differ on this machine; re-deriving would flip
        // the key and leave the source machine seeing unmapped-project.
        const projectKey = remote?.projectKey ?? member.projectId
        if (!isSingleSafeComponent(member.id) || !isSingleSafeComponent(projectKey)) {
          report.errors.push({ id: member.id, error: "unsafe session id/projectKey for repo layout" })
          continue
        }
        if (await deps.isRunning(member.id)) {
          report.skipped.push({ id: member.id, reason: "running" })
          continue
        }
        const live = await deps.liveUpdated(member.id)
        if (live === undefined) {
          report.skipped.push({ id: member.id, reason: "missing-local" })
          continue
        }
        if (remote !== undefined && remote.updated > live) {
          report.skipped.push({ id: member.id, reason: "remote-newer" })
          continue
        }
        const bundle = await deps.exportSession(member.id, config.sanitize)
        const filesDir = path.join(deps.repoDir, filesDirRel(projectKey))
        const files =
          fileMode === "directory"
            ? await deps.collectDirectory(member.directory, filesDir, config.ignores)
            : await deps.collectFiles(deps.extractWrittenPaths(bundle), member.directory, filesDir)
        // Write + stage only after collection succeeded: a failed member never
        // leaves an orphan export staged without its manifest entry.
        const exportRel = sessionExportRel(projectKey, member.id)
        await writeJson(path.join(deps.repoDir, exportRel), bundle)
        staged.add(exportRel)
        for (const f of files) staged.add(`${filesDirRel(projectKey)}/${f}`)
        manifest.sessions[member.id] = {
          sourceId: member.id,
          rootId,
          projectKey,
          updated: live,
          localId: { ...remote?.localId, [deps.machineId]: member.id },
          files,
          fileMode,
          ...(member.parentID !== undefined ? { parentSourceId: member.parentID } : {}),
        }
        // Lazy mapping: register the project with the session's OWN directory
        // (a fact, not a guess). Existing mappings are never clobbered.
        if (deps.resolveProjectDir(config, projectKey, deps.machineId) === undefined) {
          config = setProjectDir(config, projectKey, deps.machineId, member.directory)
        }
        report.pushed.push(member.id)
        exported++
      } catch (err) {
        report.errors.push({ id: member.id, error: errorMessage(err) })
      }
    }
  }

  if (exported === 0) {
    // Nothing new to export — still deliver any pending local commit left by
    // a prior failed push, so retry is never stranded (best-effort).
    try {
      await deps.git.push(deps.repoDir)
    } catch (err) {
      report.errors.push({ id: "git-push", error: errorMessage(err) })
    }
    return report
  }
  let phase = "write-manifest"
  try {
    await deps.writeManifest(deps.repoDir, manifest)
    staged.add("manifest.json")
    if (config !== originalConfig) {
      await deps.writeConfig(deps.repoDir, config)
      staged.add("sync.config.json")
    }
    phase = "git-add"
    await deps.git.add(deps.repoDir, [...staged])
    phase = "git-commit"
    try {
      await deps.git.commit(deps.repoDir, `opencode-sync: push ${exported} session(s) from ${deps.machineId}`)
    } catch (err) {
      if (!(err instanceof NothingToCommitError)) throw err
      // Nothing new to commit — still push: a previous failed push may have
      // left a pending local commit that must be delivered (retry-safe).
    }
    phase = "git-push"
    await deps.git.push(deps.repoDir)
  } catch (err) {
    // The remote ref never moved: nothing was half-updated. The local commit
    // (exports + files + manifest) stays pending and is delivered on retry.
    // Working-tree residue from a failed push (untracked exports/files, or a
    // pending local commit) is deliberately KEPT: the next push re-stages and
    // delivers it, and an orphan export is never committed without its
    // manifest entry. Nothing is silently lost (documented v1 choice).
    report.errors.push({ id: phase, error: errorMessage(err) })
    report.pushed = []
  }
  return report
}

type FileJob = {
  updated: number
  sourceId: string
  files: string[]
  projectKey: string
  destDir: string
}

/**
 * Pull incoming session trees from the central repo. Conflicts compare the
 * LIVE local session (sourceId-keyed map); replacement is backup -> delete ->
 * import; vanished locals are fresh imports; unmapped projects are skipped.
 */
export async function pull(deps: SyncDeps, input: PullInput): Promise<SyncReport> {
  const report = emptyReport()
  assertBackupDirOutsideRepo(deps)
  try {
    await deps.git.pull(deps.repoDir)
  } catch (err) {
    report.errors.push({ id: "git-pull", error: errorMessage(err) })
    return report
  }
  const manifest = await deps.readManifest(deps.repoDir)
  const config = await deps.readConfig(deps.repoDir)
  const allEntries = Object.values(manifest.sessions)
  const selected = input.sessionIds !== undefined ? new Set(input.sessionIds) : undefined
  const incoming = selected
    ? allEntries.filter((e) => selected.has(e.sourceId) || selected.has(e.rootId))
    : allEntries

  // CRITICAL keying: resolve localId[machineId] -> LIVE session, store under
  // the SOURCE id (diffIncoming looks up by sourceId). Keying by localId when
  // localId != sourceId would misread a live session as vanished and replace
  // newer local work. A failed session get counts as vanished; import's
  // duplicate refusal is the backstop if the session actually still exists.
  const liveMap: Record<string, number> = {}
  for (const e of allEntries) {
    const localId = e.localId[deps.machineId]
    if (localId === undefined) continue
    let live: number | undefined
    try {
      live = await deps.liveUpdated(localId)
    } catch {
      live = undefined
    }
    if (live !== undefined) liveMap[e.sourceId] = live
  }

  const diff = diffIncoming(incoming, manifest, deps.machineId, liveMap)
  const category = new Map<string, "fresh" | "updated" | "unchanged" | "localNewer">()
  for (const id of diff.fresh) category.set(id, "fresh")
  for (const id of diff.updated) category.set(id, "updated")
  for (const id of diff.unchanged) category.set(id, "unchanged")
  for (const id of diff.localNewer) {
    category.set(id, "localNewer")
    // localNewer always keeps local content — even when a cascade clears and
    // restores it from backup — so report it up front.
    report.skipped.push({ id, reason: "local-newer" })
  }

  const processIds = new Set([...diff.fresh, ...diff.updated])
  const handled = new Set<string>()
  const fileJobs: FileJob[] = []
  let manifestDirty = false

  const recordImport = (entry: ManifestEntry, importedId: string): void => {
    // Defensive: import normally preserves the source id, but record whatever
    // the CLI actually returned.
    if (entry.localId[deps.machineId] !== importedId) {
      entry.localId = { ...entry.localId, [deps.machineId]: importedId }
      manifestDirty = true
    }
  }
  const addFileJob = (entry: ManifestEntry, destDir: string): void => {
    if (entry.files.length > 0) {
      fileJobs.push({
        updated: entry.updated,
        sourceId: entry.sourceId,
        files: entry.files,
        projectKey: entry.projectKey,
        destDir,
      })
    }
  }
  /** Export a local session at full fidelity and back it up BEFORE any delete. */
  const backupLocalSession = async (id: string): Promise<string> => {
    if (!isSingleSafeComponent(id)) throw new Error(`unsafe session id for backup path: ${id}`)
    const bundle = await deps.exportSession(id) // never sanitized: local safety net
    const scratch = path.join(deps.backupDir, "scratch", `${id}.json`)
    await writeJson(scratch, bundle)
    const backupPath = await deps.backupFile(scratch, path.join(deps.backupDir, "sessions"))
    if (backupPath === null) throw new Error(`backup produced no file for session ${id}`)
    await unlink(scratch).catch(() => {}) // our own transient copy; the backup exists
    return backupPath
  }

  /**
   * Replace a live local session: back up the WHOLE local tree (delete
   * cascades to children, synced or not), delete the root of that subtree,
   * re-import the incoming version, then restore every cleared descendant —
   * incoming when it wins, the local backup otherwise. If the incoming import
   * fails after the delete, the root itself is restored from its backup.
   */
  const replaceEntry = async (
    entry: ManifestEntry,
    localId: string,
    destDir: string,
    exportFile: string,
  ): Promise<void> => {
    const localTree = await deps.sessionTree(localId)
    const descendants = localTree.filter((s) => s.id !== localId)
    // Never delete a tree containing a running session. Running descendants
    // in processIds are reported by their own pass; the replacement itself
    // is refused so nothing running is touched.
    for (const d of descendants) {
      if (await deps.isRunning(d.id)) {
        report.skipped.push({ id: entry.sourceId, reason: "running-descendant" })
        return
      }
    }
    const backups = new Map<string, string>()
    for (const d of [...descendants, ...localTree.filter((s) => s.id === localId)]) {
      backups.set(d.id, await backupLocalSession(d.id))
    }
    // TOCTOU re-check: a member may have STARTED running while we were
    // exporting/backing up. Re-check the whole tree immediately before the
    // destructive delete (delete cascades to children); refuse rather than
    // delete anything running. The extra backups are harmless.
    for (const member of localTree) {
      if (await deps.isRunning(member.id)) {
        report.skipped.push({
          id: entry.sourceId,
          reason: member.id === localId ? "running" : "running-descendant",
        })
        return
      }
    }
    await deps.deleteSession(localId) // clears the tree + message ids
    try {
      const { id } = await deps.importSession(exportFile, destDir)
      recordImport(entry, id)
      report.pulled.push(entry.sourceId)
      addFileJob(entry, destDir)
    } catch (err) {
      report.errors.push({ id: entry.sourceId, error: errorMessage(err) })
      // The incoming import failed AFTER the delete: restore the backed-up
      // local copy so the conversation is never lost (descendants are
      // restored below regardless).
      const rootBackup = backups.get(localId)
      if (rootBackup !== undefined) {
        try {
          const rootDir = localTree.find((s) => s.id === localId)?.directory ?? destDir
          const { id } = await deps.importSession(rootBackup, rootDir)
          recordImport(entry, id)
        } catch (restoreErr) {
          // The backup file still exists on disk — report loudly, never silent.
          report.errors.push({ id: entry.sourceId, error: `backup restore failed: ${errorMessage(restoreErr)}` })
        }
      }
    }
    handled.add(entry.sourceId)
    for (const d of descendants) {
      const dEntry = allEntries.find((e) => e.localId[deps.machineId] === d.id || e.sourceId === d.id)
      if (dEntry !== undefined) handled.add(dEntry.sourceId)
      const dCategory = dEntry !== undefined ? category.get(dEntry.sourceId) : undefined
      const dDir =
        dEntry !== undefined ? deps.resolveProjectDir(config, dEntry.projectKey, deps.machineId) : undefined
      const dSafe =
        dEntry === undefined ||
        (isSingleSafeComponent(dEntry.sourceId) && isSingleSafeComponent(dEntry.projectKey))
      try {
        // A local child that EXISTS but is UNRECORDED for this machine
        // (manifest localId absent or pointing elsewhere) must not be blindly
        // overwritten by the cascade: compare its live `updated` against the
        // incoming entry, the same conflict rule as top-level sessions.
        // Newer local content is restored from backup, never clobbered.
        const unrecordedLocalNewer =
          dEntry !== undefined &&
          dEntry.localId[deps.machineId] !== d.id &&
          d.updated > dEntry.updated
        if (!dSafe) {
          report.errors.push({ id: dEntry!.sourceId, error: "unsafe manifest sourceId/projectKey for repo layout" })
          const { id } = await deps.importSession(backups.get(d.id)!, d.directory)
          recordImport(dEntry!, id)
        } else if (unrecordedLocalNewer) {
          const { id } = await deps.importSession(backups.get(d.id)!, d.directory)
          recordImport(dEntry!, id)
          report.skipped.push({ id: dEntry!.sourceId, reason: "local-newer" })
        } else if (dEntry !== undefined && dDir !== undefined && dCategory !== undefined && dCategory !== "localNewer") {
          // Incoming wins (fresh/updated) or is identical (unchanged): the
          // cascade cleared the local copy, so re-import the repo version.
          const dExport = path.join(deps.repoDir, sessionExportRel(dEntry.projectKey, dEntry.sourceId))
          const { id } = await deps.importSession(dExport, dDir)
          recordImport(dEntry, id)
          report.pulled.push(dEntry.sourceId)
          if (dCategory !== "unchanged") addFileJob(dEntry, dDir)
        } else {
          // localNewer / unmapped / unsynced: restore the backed-up local copy
          // into the directory it actually lived in (a fact, not a guess).
          const { id } = await deps.importSession(backups.get(d.id)!, d.directory)
          if (dEntry !== undefined) {
            recordImport(dEntry, id)
            if (dDir === undefined) report.skipped.push({ id: dEntry.sourceId, reason: "unmapped-project" })
          }
        }
      } catch (err) {
        report.errors.push({ id: dEntry?.sourceId ?? d.id, error: errorMessage(err) })
      }
    }
  }

  const processEntry = async (entry: ManifestEntry): Promise<void> => {
    if (!isSingleSafeComponent(entry.sourceId) || !isSingleSafeComponent(entry.projectKey)) {
      report.errors.push({ id: entry.sourceId, error: "unsafe manifest sourceId/projectKey for repo layout" })
      return
    }
    const localId = entry.localId[deps.machineId]
    const live = liveMap[entry.sourceId]
    // Running guard on the session that would be modified. A vanished local
    // (localId recorded, live undefined) has nothing running to check.
    const checkId = localId !== undefined && live !== undefined ? localId : localId === undefined ? entry.sourceId : undefined
    if (checkId !== undefined) {
      let running: boolean
      try {
        running = await deps.isRunning(checkId)
      } catch (err) {
        report.errors.push({ id: entry.sourceId, error: errorMessage(err) })
        return
      }
      if (running) {
        report.skipped.push({ id: entry.sourceId, reason: "running" })
        return
      }
    }
    const destDir = deps.resolveProjectDir(config, entry.projectKey, deps.machineId)
    if (destDir === undefined) {
      report.skipped.push({ id: entry.sourceId, reason: "unmapped-project" })
      return
    }
    const exportFile = path.join(deps.repoDir, sessionExportRel(entry.projectKey, entry.sourceId))
    if (localId !== undefined && live !== undefined) {
      await replaceEntry(entry, localId, destDir, exportFile)
      return
    }
    // fresh OR vanished-local: import ONLY — never backup/delete a
    // non-existent session, and never let it abort the pull.
    const { id } = await deps.importSession(exportFile, destDir)
    recordImport(entry, id)
    report.pulled.push(entry.sourceId)
    addFileJob(entry, destDir)
  }

  // Trees in manifest order; members root-first, parents before children.
  const treeOrder: string[] = []
  for (const e of incoming) if (!treeOrder.includes(e.rootId)) treeOrder.push(e.rootId)
  for (const rootId of treeOrder) {
    const members = orderTreeMembers(allEntries.filter((e) => e.rootId === rootId))
    for (const entry of members) {
      if (!processIds.has(entry.sourceId) || handled.has(entry.sourceId)) continue
      try {
        await processEntry(entry)
      } catch (err) {
        report.errors.push({ id: entry.sourceId, error: errorMessage(err) })
      }
    }
  }
  // Unchanged entries left alone (cascade-restored ones count as pulled).
  for (const id of diff.unchanged) {
    if (!handled.has(id)) report.skipped.push({ id, reason: "unchanged" })
  }

  // File restore: order by updated ASC so the newer session's files are
  // applied LAST (last-listed wins within restoreFilesAdditive). One call per
  // (srcDir, destDir) group keeps the pre-existing dest backed up only once.
  const jobs = [...fileJobs].sort(
    (a, b) => a.updated - b.updated || (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0),
  )
  type Group = { srcDir: string; destDir: string; rels: string[]; maxUpdated: number }
  const groups = new Map<string, Group>()
  for (const job of jobs) {
    const srcDir = path.join(deps.repoDir, filesDirRel(job.projectKey))
    const key = `${srcDir}\u0000${job.destDir}`
    let g = groups.get(key)
    if (g === undefined) {
      g = { srcDir, destDir: job.destDir, rels: [], maxUpdated: job.updated }
      groups.set(key, g)
    }
    g.rels.push(...job.files)
    g.maxUpdated = Math.max(g.maxUpdated, job.updated)
  }
  for (const g of [...groups.values()].sort((a, b) => a.maxUpdated - b.maxUpdated)) {
    try {
      await deps.restoreFilesAdditive(g.rels, g.srcDir, g.destDir, path.join(deps.backupDir, "files"))
    } catch (err) {
      report.errors.push({ id: "restore-files", error: errorMessage(err) })
    }
  }

  // Record this machine's localIds. `updated` already equals the repo export's
  // version (we imported it verbatim); overwriting it with a live timestamp
  // would misrepresent the shared export to other machines.
  // The manifest update is committed locally AND pushed best-effort: BOTH
  // push and pull start with git.pull, so an uncommitted manifest would make
  // the next sync refuse once the remote manifest changes (deadlock). A
  // failed delivery never aborts the pull — sessions are already imported —
  // and the local commit keeps the working tree clean for the next git.pull.
  if (manifestDirty) {
    try {
      await deps.writeManifest(deps.repoDir, manifest)
      await deps.git.add(deps.repoDir, ["manifest.json"])
      let committed = true
      try {
        await deps.git.commit(deps.repoDir, `opencode-sync: record pull localIds (${deps.machineId})`)
      } catch (err) {
        if (!(err instanceof NothingToCommitError)) throw err
        committed = false // no manifest change to deliver; skip push gracefully
      }
      if (committed) await deps.git.push(deps.repoDir)
    } catch (err) {
      report.errors.push({ id: "manifest-push", error: errorMessage(err) })
    }
  }
  return report
}
