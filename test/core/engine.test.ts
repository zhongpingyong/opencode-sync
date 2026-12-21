import { test, expect, afterEach } from "bun:test"
import { mkdtemp, mkdir, rm, readFile, writeFile, copyFile } from "node:fs/promises"
import { existsSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { push, pull } from "../../src/core/engine"
import { readManifest, writeManifest } from "../../src/core/manifest"
import { readConfig, writeConfig, resolveProjectDir } from "../../src/core/config"
import { extractWrittenPaths } from "../../src/core/sessionFiles"
import { NothingToCommitError } from "../../src/core/git"
import type {
  ExportBundle,
  Manifest,
  ManifestEntry,
  SessionInfo,
  SyncConfig,
  SyncDeps,
} from "../../src/core/types"

/**
 * Engine tests use FAKE collaborators ONLY (no real CLI import/delete, no real
 * git push — against the live background service those can hang/disrupt the
 * user's running OpenCode). Fakes record every call so order can be asserted.
 * Manifest/config/extractWrittenPaths/resolveProjectDir are the REAL pure/fs
 * modules (already unit-tested); repoDir is a real temp dir so engine-owned
 * layout writes (export JSON) are verified on disk.
 */

const created: string[] = []
async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `ocsync-engine-${label}-`))
  created.push(dir)
  return dir
}
afterEach(async () => {
  while (created.length > 0) {
    const dir = created.pop()!
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

const treeFixture = JSON.parse(
  readFileSync(path.join(import.meta.dir, "..", "fixtures", "session-tree.json"), "utf8"),
) as { root: ExportBundle; child: ExportBundle }

const MACHINE = "machine-a"
const PROJECT = "proj_tree"
const ROOT = treeFixture.root.info.id
const CHILD = treeFixture.child.info.id

type Call = { op: string; args: unknown[] }

function makeSession(id: string, updated: number, extra: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    title: `session ${id}`,
    updated,
    created: updated - 1000,
    projectId: PROJECT,
    directory: extra.directory ?? "",
    ...extra,
  }
}

function makeBundle(id: string, updated: number, extra: { parentID?: string; files?: string[] } = {}): ExportBundle {
  return {
    info: {
      id,
      projectID: PROJECT,
      title: `bundle ${id}`,
      ...(extra.parentID !== undefined ? { parentID: extra.parentID } : {}),
      time: { created: updated - 1000, updated },
    },
    messages: [
      { id: `msg_${id}_u1`, type: "user", text: "do it" },
      {
        id: `msg_${id}_a1`,
        type: "assistant",
        content: (extra.files ?? []).map((f, i) => ({
          type: "tool",
          name: "write",
          state: { input: { path: f, content: `content ${i}` } },
        })),
      },
    ],
  }
}

function makeEntry(partial: Partial<ManifestEntry> & { sourceId: string; updated: number }): ManifestEntry {
  return {
    rootId: partial.sourceId,
    projectKey: PROJECT,
    localId: {},
    files: [],
    fileMode: "session",
    ...partial,
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(value, null, 2) + "\n", "utf8")
}

type HarnessOptions = {
  running?: string[]
  pushFailures?: number
  commitNothing?: boolean
  directoryFiles?: string[]
  config?: SyncConfig
}

async function harness(opts: HarnessOptions = {}) {
  const base = await tempDir("base")
  const repoDir = path.join(base, "repo")
  const backupDir = path.join(base, "backups") // LOCAL, outside repoDir
  const localDir = path.join(base, "local", "proj")
  await mkdir(repoDir, { recursive: true })
  await mkdir(localDir, { recursive: true })

  const log: Call[] = []
  const rec = (op: string, ...args: unknown[]) => {
    log.push({ op, args })
  }
  const sessions = new Map<string, SessionInfo>()
  const bundles = new Map<string, ExportBundle>()
  const running = new Set<string>(opts.running ?? [])
  let pushFailures = opts.pushFailures ?? 0
  let remoteManifest: Manifest = { version: 1, sessions: {} }

  const defaultConfig: SyncConfig = {
    version: 1,
    machineId: MACHINE,
    projects: { [PROJECT]: { name: PROJECT, dirs: { [MACHINE]: localDir } } },
    fileMode: "session",
    sanitize: false,
    ignores: ["node_modules", ".git"],
  }

  /** Root + descendants via parentID links, BFS (root first, parents before children). */
  const treeOf = (rootId: string): SessionInfo[] => {
    const root = sessions.get(rootId)
    if (!root) throw new Error(`session not found: ${rootId}`)
    const out: SessionInfo[] = [root]
    const queue = [rootId]
    while (queue.length > 0) {
      const pid = queue.shift()!
      for (const s of sessions.values()) {
        if (s.parentID === pid) {
          out.push(s)
          queue.push(s.id)
        }
      }
    }
    return out
  }

  const filesDirOf = (projectKey: string) => path.join(repoDir, "projects", projectKey, "files")
  const exportPathOf = (projectKey: string, sourceId: string) =>
    path.join(repoDir, "projects", projectKey, "sessions", `${sourceId}.json`)

  const deps: SyncDeps = {
    repoDir,
    machineId: MACHINE,
    backupDir,
    listSessions: async (directory) => {
      rec("listSessions", directory)
      return [...sessions.values()].filter((s) => s.directory === directory)
    },
    sessionTree: async (rootId) => {
      rec("sessionTree", rootId)
      return treeOf(rootId)
    },
    exportSession: async (id, sanitize) => {
      rec("exportSession", id, sanitize)
      const bundle = bundles.get(id)
      if (!bundle) throw new Error(`no bundle for ${id}`)
      return structuredClone(bundle)
    },
    // Mimics VERIFIED v2.6.6 semantics: preserves info.id, dedups on existing
    // id, reads the actual file the engine points at.
    importSession: async (file, directory) => {
      rec("importSession", file, directory)
      const bundle = JSON.parse(await readFile(file, "utf8")) as ExportBundle
      const id = bundle.info.id
      if (sessions.has(id)) throw new Error(`Session already exists: ${id}`)
      const time = (bundle.info.time ?? {}) as { created?: number; updated?: number }
      sessions.set(
        id,
        makeSession(id, time.updated ?? 0, {
          directory,
          created: time.created ?? 0,
          projectId: (bundle.info.projectID as string) ?? PROJECT,
          parentID: bundle.info.parentID as string | undefined,
        }),
      )
      return { id }
    },
    // Mimics VERIFIED semantics: delete removes the session AND its children.
    deleteSession: async (id) => {
      rec("deleteSession", id)
      for (const s of treeOf(id)) sessions.delete(s.id)
    },
    isRunning: async (id) => {
      rec("isRunning", id)
      return running.has(id)
    },
    liveUpdated: async (id) => {
      rec("liveUpdated", id)
      return sessions.get(id)?.updated
    },
    extractWrittenPaths,
    collectFiles: async (paths, projectDir, destDir) => {
      rec("collectFiles", paths, projectDir, destDir)
      return paths.map((p) => path.relative(projectDir, path.resolve(projectDir, p)).split(path.sep).join("/"))
    },
    collectDirectory: async (projectDir, destDir, ignores) => {
      rec("collectDirectory", projectDir, destDir, ignores)
      return opts.directoryFiles ?? ["all/a.txt"]
    },
    restoreFilesAdditive: async (relPaths, srcDir, destDir, backupDirArg) => {
      rec("restoreFilesAdditive", relPaths, srcDir, destDir, backupDirArg)
      return { restored: relPaths, backedUp: [] }
    },
    backupFile: async (filePath, backupDirArg) => {
      rec("backupFile", filePath, backupDirArg)
      // Honor the real contract: the returned backup path EXISTS (a copy).
      const target = path.join(backupDirArg, "mirror", path.basename(filePath))
      await mkdir(path.dirname(target), { recursive: true })
      await copyFile(filePath, target)
      return target
    },
    readManifest,
    writeManifest: async (dir, m) => {
      rec("writeManifest", dir)
      return writeManifest(dir, m)
    },
    readConfig,
    writeConfig: async (dir, c) => {
      rec("writeConfig", dir)
      return writeConfig(dir, c)
    },
    resolveProjectDir,
    git: {
      pull: async (dir) => {
        rec("git.pull", dir)
      },
      add: async (dir, paths) => {
        rec("git.add", dir, paths)
      },
      commit: async (dir, msg) => {
        rec("git.commit", dir, msg)
        if (opts.commitNothing) {
          throw new NothingToCommitError({
            args: ["commit", "-m", msg],
            code: 1,
            stdout: "nothing to commit, working tree clean",
            stderr: "",
          })
        }
      },
      push: async (dir) => {
        rec("git.push", dir)
        if (pushFailures > 0) {
          pushFailures--
          throw new Error("remote rejected (simulated network failure)")
        }
        // A successful push atomically delivers the local repo state.
        remoteManifest = structuredClone(await readManifest(repoDir))
      },
      status: async (dir) => {
        rec("git.status", dir)
        return ""
      },
    },
  }

  const seedRemote = async (entries: ManifestEntry[], config: SyncConfig = opts.config ?? defaultConfig) => {
    const m: Manifest = { version: 1, sessions: Object.fromEntries(entries.map((e) => [e.sourceId, e])) }
    await writeManifest(repoDir, m)
    await writeConfig(repoDir, config)
    remoteManifest = structuredClone(m)
  }
  const seedExport = (entry: ManifestEntry, bundle: ExportBundle) =>
    writeJson(exportPathOf(entry.projectKey, entry.sourceId), bundle)

  return {
    deps,
    log,
    repoDir,
    backupDir,
    localDir,
    sessions,
    bundles,
    running,
    seedRemote,
    seedExport,
    filesDirOf,
    exportPathOf,
    get remoteManifest() {
      return remoteManifest
    },
    ops: (...names: string[]) => log.filter((c) => names.includes(c.op)).map((c) => c.op),
    calls: (op: string) => log.filter((c) => c.op === op),
  }
}

// --- push: tree, layout, atomicity -------------------------------------------

test("push: exports the whole tree (root + child) into the repo layout, one atomic add/commit/push", async () => {
  const h = await harness()
  h.sessions.set(ROOT, makeSession(ROOT, 1700000002000, { directory: h.localDir }))
  h.sessions.set(CHILD, makeSession(CHILD, 1700000003000, { directory: h.localDir, parentID: ROOT }))
  h.bundles.set(ROOT, treeFixture.root)
  h.bundles.set(CHILD, treeFixture.child)
  await h.seedRemote([])

  const report = await push(h.deps, { sessionIds: [ROOT] })

  expect(report.pushed).toEqual([ROOT, CHILD])
  expect(report.errors).toEqual([])
  // Export files written at the pinned layout, content preserved.
  const rootExport = JSON.parse(await readFile(h.exportPathOf(PROJECT, ROOT), "utf8"))
  const childExport = JSON.parse(await readFile(h.exportPathOf(PROJECT, CHILD), "utf8"))
  expect(rootExport.info.id).toBe(ROOT)
  expect(childExport.info.id).toBe(CHILD)
  // Manifest entries: tree links, live updated, per-machine localId, files.
  const m = await readManifest(h.repoDir)
  expect(m.sessions[ROOT]).toEqual({
    sourceId: ROOT,
    rootId: ROOT,
    projectKey: PROJECT,
    updated: 1700000002000,
    localId: { [MACHINE]: ROOT },
    files: ["src/root-file.ts"],
    fileMode: "session",
  })
  expect(m.sessions[CHILD].rootId).toBe(ROOT)
  expect(m.sessions[CHILD].parentSourceId).toBe(ROOT)
  expect(m.sessions[CHILD].updated).toBe(1700000003000)
  expect(m.sessions[CHILD].files).toEqual(["src/child-file.ts"])
  // Files collected from the session's own directory into the repo files dir.
  expect(h.calls("collectFiles")[0].args).toEqual([
    ["src/root-file.ts"],
    h.localDir,
    h.filesDirOf(PROJECT),
  ])
  // ONE atomic unit: add (exports + files + manifest) -> commit -> push.
  expect(h.ops("git.add", "git.commit", "git.push")).toEqual(["git.add", "git.commit", "git.push"])
  const staged = h.calls("git.add")[0].args[1] as string[]
  expect(staged).toContain(`projects/${PROJECT}/sessions/${ROOT}.json`)
  expect(staged).toContain(`projects/${PROJECT}/sessions/${CHILD}.json`)
  expect(staged).toContain(`projects/${PROJECT}/files/src/root-file.ts`)
  expect(staged).toContain(`projects/${PROJECT}/files/src/child-file.ts`)
  expect(staged).toContain("manifest.json")
  expect(h.remoteManifest.sessions[ROOT].updated).toBe(1700000002000)
})

test("push: skips a running member (reason running), exports the rest", async () => {
  const h = await harness({ running: [CHILD] })
  h.sessions.set(ROOT, makeSession(ROOT, 100, { directory: h.localDir }))
  h.sessions.set(CHILD, makeSession(CHILD, 100, { directory: h.localDir, parentID: ROOT }))
  h.bundles.set(ROOT, makeBundle(ROOT, 100))
  h.bundles.set(CHILD, makeBundle(CHILD, 100, { parentID: ROOT }))
  await h.seedRemote([])

  const report = await push(h.deps, { sessionIds: [ROOT] })

  expect(report.pushed).toEqual([ROOT])
  expect(report.skipped).toEqual([{ id: CHILD, reason: "running" }])
  expect(h.calls("exportSession").map((c) => c.args[0])).toEqual([ROOT])
})

test("push: remote-newer guard — strictly newer remote entry is NOT overwritten", async () => {
  const h = await harness()
  h.sessions.set(ROOT, makeSession(ROOT, 2000, { directory: h.localDir }))
  h.bundles.set(ROOT, makeBundle(ROOT, 2000))
  await h.seedRemote([makeEntry({ sourceId: ROOT, updated: 3000, localId: { "machine-b": ROOT } })])

  const report = await push(h.deps, { sessionIds: [ROOT] })

  expect(report.pushed).toEqual([])
  expect(report.skipped).toEqual([{ id: ROOT, reason: "remote-newer" }])
  expect(existsSync(h.exportPathOf(PROJECT, ROOT))).toBe(false)
  expect((await readManifest(h.repoDir)).sessions[ROOT].updated).toBe(3000)
  // Nothing new staged/committed (a best-effort pending-commit push may run).
  expect(h.ops("git.add", "git.commit")).toEqual([])
})

test("push: equal remote updated is allowed (only STRICTLY newer refuses); other machines' localId preserved", async () => {
  const h = await harness()
  h.sessions.set(ROOT, makeSession(ROOT, 2000, { directory: h.localDir }))
  h.bundles.set(ROOT, makeBundle(ROOT, 2000))
  await h.seedRemote([makeEntry({ sourceId: ROOT, updated: 2000, localId: { "machine-b": ROOT } })])

  const report = await push(h.deps, { sessionIds: [ROOT] })

  expect(report.pushed).toEqual([ROOT])
  const entry = (await readManifest(h.repoDir)).sessions[ROOT]
  expect(entry.localId).toEqual({ "machine-b": ROOT, [MACHINE]: ROOT })
})

test("push: auto-registers an unmapped project with the session's own directory (lazy mapping)", async () => {
  const h = await harness()
  h.sessions.set(ROOT, makeSession(ROOT, 100, { directory: h.localDir }))
  h.bundles.set(ROOT, makeBundle(ROOT, 100))
  const emptyProjects: SyncConfig = {
    version: 1,
    machineId: MACHINE,
    projects: {},
    fileMode: "session",
    sanitize: false,
    ignores: ["node_modules", ".git"],
  }
  await h.seedRemote([], emptyProjects)

  await push(h.deps, { sessionIds: [ROOT] })

  const config = await readConfig(h.repoDir)
  expect(config.projects[PROJECT].dirs[MACHINE]).toBe(h.localDir)
  expect(h.calls("git.add")[0].args[1] as string[]).toContain("sync.config.json")
})

test("push: git.push failure -> errors, pushed empty, remote untouched; retry delivers (retry-safe)", async () => {
  const h = await harness({ pushFailures: 1 })
  h.sessions.set(ROOT, makeSession(ROOT, 100, { directory: h.localDir }))
  h.bundles.set(ROOT, makeBundle(ROOT, 100))
  await h.seedRemote([])

  const first = await push(h.deps, { sessionIds: [ROOT] })
  expect(first.pushed).toEqual([])
  expect(first.errors.length).toBe(1)
  expect(first.errors[0].id).toBe("git-push")
  // Remote NEVER half-updated: the failed push delivered nothing.
  expect(h.remoteManifest.sessions).toEqual({})

  const second = await push(h.deps, { sessionIds: [ROOT] })
  expect(second.errors).toEqual([])
  expect(second.pushed).toEqual([ROOT])
  expect(h.remoteManifest.sessions[ROOT].updated).toBe(100)
  expect(h.calls("git.push").length).toBe(2)
})

test("push: NothingToCommit still pushes (a pending commit from a failed push is delivered on retry)", async () => {
  const h = await harness({ commitNothing: true })
  h.sessions.set(ROOT, makeSession(ROOT, 100, { directory: h.localDir }))
  h.bundles.set(ROOT, makeBundle(ROOT, 100))
  await h.seedRemote([])

  const report = await push(h.deps, { sessionIds: [ROOT] })

  expect(report.errors).toEqual([])
  expect(report.pushed).toEqual([ROOT])
  expect(h.calls("git.push").length).toBe(1)
})

test("push: one member's export failure is captured; other members still push", async () => {
  const h = await harness()
  h.sessions.set(ROOT, makeSession(ROOT, 100, { directory: h.localDir }))
  h.sessions.set(CHILD, makeSession(CHILD, 100, { directory: h.localDir, parentID: ROOT }))
  h.bundles.set(ROOT, makeBundle(ROOT, 100)) // CHILD bundle missing -> export throws
  await h.seedRemote([])

  const report = await push(h.deps, { sessionIds: [ROOT] })

  expect(report.pushed).toEqual([ROOT])
  expect(report.errors.length).toBe(1)
  expect(report.errors[0].id).toBe(CHILD)
  expect(h.calls("git.push").length).toBe(1)
})

test("push: file-collection failure leaves no orphan export staged; error captured", async () => {
  const h = await harness()
  h.sessions.set(ROOT, makeSession(ROOT, 100, { directory: h.localDir }))
  h.bundles.set(ROOT, makeBundle(ROOT, 100))
  await h.seedRemote([])
  h.deps.collectFiles = async () => {
    throw new Error("disk full")
  }

  const report = await push(h.deps, { sessionIds: [ROOT] })

  expect(report.pushed).toEqual([])
  expect(report.errors[0].id).toBe(ROOT)
  expect(existsSync(h.exportPathOf(PROJECT, ROOT))).toBe(false)
  expect(h.ops("git.add", "git.commit")).toEqual([])
})

test("push: fileMode directory uses collectDirectory with config.ignores", async () => {
  const h = await harness({ directoryFiles: ["a.txt", "sub/b.txt"] })
  h.sessions.set(ROOT, makeSession(ROOT, 100, { directory: h.localDir }))
  h.bundles.set(ROOT, makeBundle(ROOT, 100))
  await h.seedRemote([])

  await push(h.deps, { sessionIds: [ROOT], fileMode: "directory" })

  expect(h.calls("collectDirectory")[0].args).toEqual([h.localDir, h.filesDirOf(PROJECT), ["node_modules", ".git"]])
  expect(h.calls("collectFiles")).toEqual([])
  const entry = (await readManifest(h.repoDir)).sessions[ROOT]
  expect(entry.fileMode).toBe("directory")
  expect(entry.files).toEqual(["a.txt", "sub/b.txt"])
})

test("push: honors config.sanitize on export", async () => {
  const h = await harness()
  h.sessions.set(ROOT, makeSession(ROOT, 100, { directory: h.localDir }))
  h.bundles.set(ROOT, makeBundle(ROOT, 100))
  const config: SyncConfig = {
    version: 1,
    machineId: MACHINE,
    projects: { [PROJECT]: { name: PROJECT, dirs: { [MACHINE]: h.localDir } } },
    fileMode: "session",
    sanitize: true,
    ignores: [],
  }
  await h.seedRemote([], config)

  await push(h.deps, { sessionIds: [ROOT] })

  expect(h.calls("exportSession")[0].args).toEqual([ROOT, true])
})

test("push: vanished local session (liveUpdated undefined) is skipped, never exported blind", async () => {
  const h = await harness()
  h.sessions.set(ROOT, makeSession(ROOT, 100, { directory: h.localDir }))
  h.bundles.set(ROOT, makeBundle(ROOT, 100))
  await h.seedRemote([])
  h.deps.liveUpdated = async () => undefined

  const report = await push(h.deps, { sessionIds: [ROOT] })

  expect(report.pushed).toEqual([])
  expect(report.skipped).toEqual([{ id: ROOT, reason: "missing-local" }])
  expect(h.calls("exportSession")).toEqual([])
})

// --- pull: fresh / running / conflict ----------------------------------------

test("pull: fresh import into the mapped dir; localId recorded; files restored additively", async () => {
  const h = await harness()
  const entry = makeEntry({ sourceId: ROOT, updated: 2000, files: ["src/root-file.ts"] })
  await h.seedRemote([entry])
  await h.seedExport(entry, makeBundle(ROOT, 2000, { files: ["src/root-file.ts"] }))

  const report = await pull(h.deps, {})

  expect(report.pulled).toEqual([ROOT])
  expect(report.errors).toEqual([])
  expect(h.calls("importSession")[0].args).toEqual([h.exportPathOf(PROJECT, ROOT), h.localDir])
  expect((await readManifest(h.repoDir)).sessions[ROOT].localId[MACHINE]).toBe(ROOT)
  expect(h.calls("restoreFilesAdditive")[0].args).toEqual([
    ["src/root-file.ts"],
    h.filesDirOf(PROJECT),
    h.localDir,
    path.join(h.backupDir, "files"),
  ])
})

test("pull Focus 2: running member is skipped — no backup/delete/import at all", async () => {
  const h = await harness({ running: [ROOT] })
  h.sessions.set(ROOT, makeSession(ROOT, 100, { directory: h.localDir }))
  h.bundles.set(ROOT, makeBundle(ROOT, 100))
  const entry = makeEntry({ sourceId: ROOT, updated: 200, localId: { [MACHINE]: ROOT } })
  await h.seedRemote([entry])
  await h.seedExport(entry, makeBundle(ROOT, 200))

  const report = await pull(h.deps, {})

  expect(report.skipped).toEqual([{ id: ROOT, reason: "running" }])
  expect(report.pulled).toEqual([])
  expect(h.ops("backupFile", "deleteSession", "importSession")).toEqual([])
})

test("pull Focus 1: live local NEWER than incoming -> kept, no replace", async () => {
  const h = await harness()
  h.sessions.set(ROOT, makeSession(ROOT, 300, { directory: h.localDir }))
  h.bundles.set(ROOT, makeBundle(ROOT, 300))
  const entry = makeEntry({ sourceId: ROOT, updated: 200, localId: { [MACHINE]: ROOT } })
  await h.seedRemote([entry])
  await h.seedExport(entry, makeBundle(ROOT, 200))

  const report = await pull(h.deps, {})

  expect(report.skipped).toEqual([{ id: ROOT, reason: "local-newer" }])
  expect(report.pulled).toEqual([])
  expect(h.ops("backupFile", "deleteSession", "importSession")).toEqual([])
  expect(h.sessions.get(ROOT)!.updated).toBe(300)
})

test("pull Focus 1: incoming strictly newer -> backup -> delete -> import IN THAT ORDER", async () => {
  const h = await harness()
  h.sessions.set(ROOT, makeSession(ROOT, 100, { directory: h.localDir }))
  h.bundles.set(ROOT, makeBundle(ROOT, 100))
  const entry = makeEntry({ sourceId: ROOT, updated: 200, localId: { [MACHINE]: ROOT } })
  await h.seedRemote([entry])
  await h.seedExport(entry, makeBundle(ROOT, 200))

  const report = await pull(h.deps, {})

  expect(report.pulled).toEqual([ROOT])
  expect(report.errors).toEqual([])
  expect(h.ops("backupFile", "deleteSession", "importSession")).toEqual([
    "backupFile",
    "deleteSession",
    "importSession",
  ])
  expect(h.calls("deleteSession")[0].args).toEqual([ROOT])
  expect(h.calls("importSession")[0].args).toEqual([h.exportPathOf(PROJECT, ROOT), h.localDir])
  // Session backup goes to the LOCAL sessions backup dir, never into repoDir.
  expect(h.calls("backupFile")[0].args[1]).toBe(path.join(h.backupDir, "sessions"))
  // The live local copy now holds the incoming version.
  expect(h.sessions.get(ROOT)!.updated).toBe(200)
})

test("pull: unchanged (live === incoming) -> skipped unchanged, local untouched", async () => {
  const h = await harness()
  h.sessions.set(ROOT, makeSession(ROOT, 200, { directory: h.localDir }))
  const entry = makeEntry({ sourceId: ROOT, updated: 200, localId: { [MACHINE]: ROOT } })
  await h.seedRemote([entry])
  await h.seedExport(entry, makeBundle(ROOT, 200))

  const report = await pull(h.deps, {})

  expect(report.skipped).toEqual([{ id: ROOT, reason: "unchanged" }])
  expect(h.ops("backupFile", "deleteSession", "importSession")).toEqual([])
})

// --- pull: vanished-local + sourceId keying (Task 7 review obligations) -------

test("pull: vanished local (liveUpdated undefined) -> fresh import ONLY, no delete/backup, no abort", async () => {
  const h = await harness()
  // localId recorded, but the session is GONE from the live store.
  const entry = makeEntry({ sourceId: ROOT, updated: 200, localId: { [MACHINE]: ROOT } })
  await h.seedRemote([entry])
  await h.seedExport(entry, makeBundle(ROOT, 200))

  const report = await pull(h.deps, {})

  expect(report.pulled).toEqual([ROOT])
  expect(report.errors).toEqual([])
  expect(h.calls("importSession").length).toBe(1)
  expect(h.calls("deleteSession")).toEqual([])
  expect(h.calls("backupFile")).toEqual([])
})

test("pull: vanished local detected via liveUpdated THROWING is also a fresh import, pull continues", async () => {
  const h = await harness()
  const entry = makeEntry({ sourceId: ROOT, updated: 200, localId: { [MACHINE]: ROOT } })
  await h.seedRemote([entry])
  await h.seedExport(entry, makeBundle(ROOT, 200))
  h.deps.liveUpdated = async () => {
    throw new Error("session get failed")
  }

  const report = await pull(h.deps, {})

  expect(report.pulled).toEqual([ROOT])
  expect(report.errors).toEqual([])
  expect(h.calls("deleteSession")).toEqual([])
})

test("pull REGRESSION: liveMap keyed by sourceId — localId != sourceId, live newer -> KEPT, not replaced", async () => {
  const h = await harness()
  // Defensive case: this machine's local id differs from the source id.
  h.sessions.set("ses_localdiff", makeSession("ses_localdiff", 500, { directory: h.localDir }))
  h.bundles.set("ses_localdiff", makeBundle("ses_localdiff", 500))
  const entry = makeEntry({ sourceId: "ses_source", updated: 100, localId: { [MACHINE]: "ses_localdiff" } })
  await h.seedRemote([entry])
  await h.seedExport(entry, makeBundle("ses_source", 100))

  const report = await pull(h.deps, {})

  // The LIVE session must be resolved via localId[machineId]...
  expect(h.calls("liveUpdated").map((c) => c.args[0])).toContain("ses_localdiff")
  // ...and compared under the SOURCE id: 100 < 500 -> localNewer, kept.
  expect(report.skipped).toEqual([{ id: "ses_source", reason: "local-newer" }])
  expect(report.pulled).toEqual([])
  expect(h.ops("backupFile", "deleteSession", "importSession")).toEqual([])
  expect(h.sessions.get("ses_localdiff")!.updated).toBe(500)
})

test("pull: localId != sourceId with live OLDER -> replace resolves the correct local id", async () => {
  const h = await harness()
  h.sessions.set("ses_localdiff", makeSession("ses_localdiff", 50, { directory: h.localDir }))
  h.bundles.set("ses_localdiff", makeBundle("ses_localdiff", 50))
  const entry = makeEntry({ sourceId: "ses_source", updated: 100, localId: { [MACHINE]: "ses_localdiff" } })
  await h.seedRemote([entry])
  await h.seedExport(entry, makeBundle("ses_source", 100))

  const report = await pull(h.deps, {})

  expect(report.pulled).toEqual(["ses_source"])
  expect(h.calls("deleteSession")[0].args).toEqual(["ses_localdiff"])
  expect((await readManifest(h.repoDir)).sessions["ses_source"].localId[MACHINE]).toBe("ses_source")
})

// --- pull: mapping + file-conflict ordering -----------------------------------

test("pull Focus 4: unmapped project -> skipped unmapped-project, NOTHING imported or written", async () => {
  const h = await harness()
  const entry = makeEntry({ sourceId: ROOT, updated: 200, files: ["src/root-file.ts"] })
  const unmapped: SyncConfig = {
    version: 1,
    machineId: MACHINE,
    projects: {},
    fileMode: "session",
    sanitize: false,
    ignores: [],
  }
  await h.seedRemote([entry], unmapped)
  await h.seedExport(entry, makeBundle(ROOT, 200))

  const report = await pull(h.deps, {})

  expect(report.skipped).toEqual([{ id: ROOT, reason: "unmapped-project" }])
  expect(report.pulled).toEqual([])
  expect(h.ops("importSession", "restoreFilesAdditive")).toEqual([])
})

test("pull Focus 5: two sessions touching one file -> newer updated applied LAST (single restore per dest)", async () => {
  const h = await harness()
  const older = makeEntry({ sourceId: "ses_older", updated: 100, files: ["src/shared.ts", "src/a.ts"] })
  const newer = makeEntry({ sourceId: "ses_newer", updated: 200, files: ["src/shared.ts", "src/b.ts"] })
  // Seed NEWER FIRST in the manifest: ordering must come from updated, not insertion.
  await h.seedRemote([newer, older])
  await h.seedExport(newer, makeBundle("ses_newer", 200))
  await h.seedExport(older, makeBundle("ses_older", 100))

  const report = await pull(h.deps, {})

  expect(report.pulled.sort()).toEqual(["ses_newer", "ses_older"])
  const restores = h.calls("restoreFilesAdditive")
  expect(restores.length).toBe(1)
  // Older session's files first, newer's LAST -> last-listed wins (Task 6 semantics).
  expect(restores[0].args[0]).toEqual(["src/shared.ts", "src/a.ts", "src/shared.ts", "src/b.ts"])
  expect(restores[0].args[2]).toBe(h.localDir)
  expect(restores[0].args[3]).toBe(path.join(h.backupDir, "files"))
})

test("pull: input.sessionIds selects whole trees; unselected entries untouched", async () => {
  const h = await harness()
  const root1 = makeEntry({ sourceId: "ses_r1", updated: 100 })
  const child1 = makeEntry({ sourceId: "ses_c1", rootId: "ses_r1", updated: 100, parentSourceId: "ses_r1" })
  const root2 = makeEntry({ sourceId: "ses_r2", updated: 100 })
  await h.seedRemote([root1, child1, root2])
  await h.seedExport(root1, makeBundle("ses_r1", 100))
  await h.seedExport(child1, makeBundle("ses_c1", 100, { parentID: "ses_r1" }))
  await h.seedExport(root2, makeBundle("ses_r2", 100))

  const report = await pull(h.deps, { sessionIds: ["ses_r1"] })

  expect(report.pulled.sort()).toEqual(["ses_c1", "ses_r1"])
  expect(h.calls("importSession").length).toBe(2)
  expect((await readManifest(h.repoDir)).sessions["ses_r2"].localId).toEqual({})
})

// --- pull: tree cascade safety -------------------------------------------------

test("pull: updated root backs up the WHOLE local tree before delete; localNewer child restored from backup", async () => {
  const h = await harness()
  const CH_A = "ses_cha"
  const CH_B = "ses_chb"
  h.sessions.set(ROOT, makeSession(ROOT, 100, { directory: h.localDir }))
  h.sessions.set(CH_A, makeSession(CH_A, 200, { directory: h.localDir, parentID: ROOT }))
  h.sessions.set(CH_B, makeSession(CH_B, 300, { directory: h.localDir, parentID: ROOT }))
  h.bundles.set(ROOT, makeBundle(ROOT, 100))
  h.bundles.set(CH_A, makeBundle(CH_A, 200, { parentID: ROOT }))
  h.bundles.set(CH_B, makeBundle(CH_B, 300, { parentID: ROOT }))
  const eRoot = makeEntry({ sourceId: ROOT, updated: 200, localId: { [MACHINE]: ROOT } })
  const eA = makeEntry({ sourceId: CH_A, rootId: ROOT, updated: 200, localId: { [MACHINE]: CH_A }, parentSourceId: ROOT })
  const eB = makeEntry({ sourceId: CH_B, rootId: ROOT, updated: 200, localId: { [MACHINE]: CH_B }, parentSourceId: ROOT })
  await h.seedRemote([eRoot, eA, eB])
  await h.seedExport(eRoot, makeBundle(ROOT, 200))
  await h.seedExport(eA, makeBundle(CH_A, 200, { parentID: ROOT }))
  await h.seedExport(eB, makeBundle(CH_B, 200, { parentID: ROOT }))

  const report = await pull(h.deps, {})

  expect(report.errors).toEqual([])
  // Every local tree member backed up BEFORE the (single) root delete.
  const backups = h.calls("backupFile")
  expect(backups.length).toBe(3)
  const deleteIdx = h.log.findIndex((c) => c.op === "deleteSession")
  for (const b of backups) expect(h.log.indexOf(b)).toBeLessThan(deleteIdx)
  // delete removes the whole tree -> exactly ONE delete call, on the root.
  expect(h.calls("deleteSession").length).toBe(1)
  expect(h.calls("deleteSession")[0].args).toEqual([ROOT])
  // Root + unchanged child re-imported from incoming; localNewer child from its BACKUP.
  const imports = h.calls("importSession")
  expect(imports.length).toBe(3)
  expect(imports[0].args).toEqual([h.exportPathOf(PROJECT, ROOT), h.localDir])
  const bBackup = backups.find((c) => (c.args[0] as string).endsWith(`${CH_B}.json`))!
  expect(bBackup).toBeDefined()
  const bImport = imports.find((c) => (c.args[0] as string).includes("mirror"))!
  // CH_B was re-imported from its BACKUP (the path backupFile returned), not the repo export.
  expect(bImport.args[0]).toBe(path.join(h.backupDir, "sessions", "mirror", `${CH_B}.json`))
  // Newer local child work survived (300), unchanged child matches incoming (200).
  expect(h.sessions.get(CH_B)!.updated).toBe(300)
  expect(h.sessions.get(CH_A)!.updated).toBe(200)
  expect(h.sessions.get(ROOT)!.updated).toBe(200)
  expect(report.pulled.sort()).toEqual([CH_A, ROOT].sort())
  expect(report.skipped).toEqual([{ id: CH_B, reason: "local-newer" }])
  const m = await readManifest(h.repoDir)
  expect(m.sessions[ROOT].localId[MACHINE]).toBe(ROOT)
  expect(m.sessions[CH_A].localId[MACHINE]).toBe(CH_A)
  expect(m.sessions[CH_B].localId[MACHINE]).toBe(CH_B)
})

test("pull: a RUNNING descendant blocks the root replacement (never modify a running session)", async () => {
  const h = await harness({ running: ["ses_cha"] })
  h.sessions.set(ROOT, makeSession(ROOT, 100, { directory: h.localDir }))
  h.sessions.set("ses_cha", makeSession("ses_cha", 100, { directory: h.localDir, parentID: ROOT }))
  h.bundles.set(ROOT, makeBundle(ROOT, 100))
  h.bundles.set("ses_cha", makeBundle("ses_cha", 100, { parentID: ROOT }))
  const eRoot = makeEntry({ sourceId: ROOT, updated: 200, localId: { [MACHINE]: ROOT } })
  const eA = makeEntry({ sourceId: "ses_cha", rootId: ROOT, updated: 200, localId: { [MACHINE]: "ses_cha" }, parentSourceId: ROOT })
  await h.seedRemote([eRoot, eA])
  await h.seedExport(eRoot, makeBundle(ROOT, 200))
  await h.seedExport(eA, makeBundle("ses_cha", 200, { parentID: ROOT }))

  const report = await pull(h.deps, {})

  expect(report.skipped).toContainEqual({ id: "ses_cha", reason: "running" })
  expect(report.skipped).toContainEqual({ id: ROOT, reason: "running-descendant" })
  expect(h.ops("backupFile", "deleteSession", "importSession")).toEqual([])
  expect(h.sessions.has(ROOT)).toBe(true)
})

test("pull: an UNSYNCED local child is backed up and restored (never silently lose a conversation)", async () => {
  const h = await harness()
  const UNSYNCED = "ses_unsynced"
  h.sessions.set(ROOT, makeSession(ROOT, 100, { directory: h.localDir }))
  h.sessions.set(UNSYNCED, makeSession(UNSYNCED, 150, { directory: h.localDir, parentID: ROOT }))
  h.bundles.set(ROOT, makeBundle(ROOT, 100))
  h.bundles.set(UNSYNCED, makeBundle(UNSYNCED, 150, { parentID: ROOT }))
  const eRoot = makeEntry({ sourceId: ROOT, updated: 200, localId: { [MACHINE]: ROOT } })
  await h.seedRemote([eRoot])
  await h.seedExport(eRoot, makeBundle(ROOT, 200))

  const report = await pull(h.deps, {})

  expect(report.errors).toEqual([])
  // The unsynced child was backed up, cleared by the root delete, then restored.
  expect(h.calls("backupFile").length).toBe(2)
  expect(h.sessions.has(UNSYNCED)).toBe(true)
  expect(h.sessions.get(UNSYNCED)!.updated).toBe(150)
  const restored = h.calls("importSession").find((c) => (c.args[0] as string).includes("mirror"))
  expect(restored).toBeDefined()
  expect(restored!.args[1]).toBe(h.localDir)
})

// --- pull: hostile manifest, git failure, defensive localId --------------------

test("pull: hostile projectKey/sourceId in the manifest -> error, nothing imported or written", async () => {
  const h = await harness()
  const evilKey = makeEntry({ sourceId: "ses_ok", updated: 100, projectKey: "../../evil" })
  const evilId = makeEntry({ sourceId: "../escape", updated: 100 })
  await h.seedRemote([evilKey, evilId])

  const report = await pull(h.deps, {})

  expect(report.pulled).toEqual([])
  expect(report.errors.length).toBe(2)
  expect(h.ops("importSession", "restoreFilesAdditive")).toEqual([])
})

test("pull: git.pull failure -> captured, nothing imported", async () => {
  const h = await harness()
  const entry = makeEntry({ sourceId: ROOT, updated: 100 })
  await h.seedRemote([entry])
  await h.seedExport(entry, makeBundle(ROOT, 100))
  h.deps.git.pull = async () => {
    throw new Error("network down")
  }

  const report = await pull(h.deps, {})

  expect(report.pulled).toEqual([])
  expect(report.errors[0].id).toBe("git-pull")
  expect(h.calls("importSession")).toEqual([])
})

test("pull: localId recorded defensively when import returns a different id", async () => {
  const h = await harness()
  const entry = makeEntry({ sourceId: ROOT, updated: 100 })
  await h.seedRemote([entry])
  await h.seedExport(entry, makeBundle(ROOT, 100))
  const realImport = h.deps.importSession
  h.deps.importSession = async (file, dir) => {
    await realImport(file, dir)
    return { id: "ses_newlocal" }
  }

  await pull(h.deps, {})

  expect((await readManifest(h.repoDir)).sessions[ROOT].localId[MACHINE]).toBe("ses_newlocal")
})

test("engine: backupDir inside repoDir is refused (backups must never be committed)", async () => {
  const h = await harness()
  h.deps.backupDir = path.join(h.repoDir, "backups")
  await expect(push(h.deps, { sessionIds: [ROOT] })).rejects.toThrow(/outside repoDir/)
  await expect(pull(h.deps, {})).rejects.toThrow(/outside repoDir/)
})

// --- fix round: retry-safety + projectKey stability ---------------------------

test("pull: manifest localId update is committed AND pushed (next git.pull never refuses on a dirty manifest)", async () => {
  const h = await harness()
  const entry = makeEntry({ sourceId: ROOT, updated: 2000 })
  await h.seedRemote([entry])
  await h.seedExport(entry, makeBundle(ROOT, 2000))

  const report = await pull(h.deps, {})

  expect(report.pulled).toEqual([ROOT])
  expect(report.errors).toEqual([])
  // Manifest written, then staged/committed/pushed as the delivery unit.
  expect(h.ops("writeManifest", "git.add", "git.commit", "git.push")).toEqual([
    "writeManifest",
    "git.add",
    "git.commit",
    "git.push",
  ])
  expect(h.calls("git.add")[0].args[1]).toEqual(["manifest.json"])
  expect(h.calls("git.commit").length).toBe(1)
  expect(h.calls("git.push").length).toBe(1)
  // The delivered (remote) manifest now carries this machine's localId.
  expect(h.remoteManifest.sessions[ROOT].localId[MACHINE]).toBe(ROOT)
})

test("pull: manifest push failure is captured but NEVER aborts the pull; local commit keeps the tree clean", async () => {
  const h = await harness()
  const entry = makeEntry({ sourceId: ROOT, updated: 2000 })
  await h.seedRemote([entry])
  await h.seedExport(entry, makeBundle(ROOT, 2000))
  h.deps.git.push = async () => {
    throw new Error("network down")
  }

  const report = await pull(h.deps, {})

  // Sessions are already imported: the pull still reports them.
  expect(report.pulled).toEqual([ROOT])
  expect(h.sessions.has(ROOT)).toBe(true)
  expect(report.errors.length).toBe(1)
  expect(report.errors[0].id).toBe("manifest-push")
  // The manifest change WAS committed locally (working tree clean for the
  // next git.pull); only the delivery failed.
  expect(h.ops("writeManifest", "git.add", "git.commit")).toEqual(["writeManifest", "git.add", "git.commit"])
  expect((await readManifest(h.repoDir)).sessions[ROOT].localId[MACHINE]).toBe(ROOT)
})

test("pull: no manifest change -> no commit, no push, no error", async () => {
  const h = await harness()
  h.sessions.set(ROOT, makeSession(ROOT, 200, { directory: h.localDir }))
  const entry = makeEntry({ sourceId: ROOT, updated: 200, localId: { [MACHINE]: ROOT } })
  await h.seedRemote([entry])
  await h.seedExport(entry, makeBundle(ROOT, 200))

  const report = await pull(h.deps, {})

  expect(report.skipped).toEqual([{ id: ROOT, reason: "unchanged" }])
  expect(report.errors).toEqual([])
  expect(h.ops("writeManifest", "git.add", "git.commit", "git.push")).toEqual([])
})

test("push: exported===0 still delivers a pending commit from a prior failed push (retry-safe)", async () => {
  const h = await harness({ pushFailures: 1 })
  h.sessions.set(ROOT, makeSession(ROOT, 100, { directory: h.localDir }))
  h.bundles.set(ROOT, makeBundle(ROOT, 100))
  await h.seedRemote([])

  // First push: commit succeeds, push fails -> pending local commit.
  const first = await push(h.deps, { sessionIds: [ROOT] })
  expect(first.errors[0].id).toBe("git-push")
  expect(h.remoteManifest.sessions).toEqual({})

  // Second push: the member is now running -> exported===0, but the pending
  // commit must STILL be delivered.
  h.running.add(ROOT)
  const second = await push(h.deps, { sessionIds: [ROOT] })

  expect(second.pushed).toEqual([])
  expect(second.skipped).toEqual([{ id: ROOT, reason: "running" }])
  expect(second.errors).toEqual([])
  expect(h.calls("git.push").length).toBe(2)
  expect(h.remoteManifest.sessions[ROOT].updated).toBe(100)
})

test("pull: import failure AFTER delete restores the backed-up tree (root + descendants), no silent loss", async () => {
  const h = await harness()
  const CH = "ses_chrestore"
  h.sessions.set(ROOT, makeSession(ROOT, 100, { directory: h.localDir }))
  h.sessions.set(CH, makeSession(CH, 200, { directory: h.localDir, parentID: ROOT }))
  h.bundles.set(ROOT, makeBundle(ROOT, 100))
  h.bundles.set(CH, makeBundle(CH, 200, { parentID: ROOT }))
  const eRoot = makeEntry({ sourceId: ROOT, updated: 200, localId: { [MACHINE]: ROOT } })
  const eCh = makeEntry({ sourceId: CH, rootId: ROOT, updated: 200, localId: { [MACHINE]: CH }, parentSourceId: ROOT })
  await h.seedRemote([eRoot, eCh])
  await h.seedExport(eRoot, makeBundle(ROOT, 200))
  await h.seedExport(eCh, makeBundle(CH, 200, { parentID: ROOT }))
  // The incoming ROOT import explodes AFTER the delete; everything else works.
  const realImport = h.deps.importSession
  h.deps.importSession = async (file, dir) => {
    if (file === h.exportPathOf(PROJECT, ROOT)) throw new Error("import exploded")
    return realImport(file, dir)
  }

  const report = await pull(h.deps, {})

  // The failure is reported...
  expect(report.errors.length).toBe(1)
  expect(report.errors[0].id).toBe(ROOT)
  expect(report.errors[0].error).toContain("import exploded")
  // ...but the ROOT conversation is restored from its backup (original content).
  expect(h.sessions.has(ROOT)).toBe(true)
  expect(h.sessions.get(ROOT)!.updated).toBe(100)
  const rootRestore = h.calls("importSession").find((c) => (c.args[0] as string).includes("mirror") && (c.args[0] as string).endsWith(`${ROOT}.json`))
  expect(rootRestore).toBeDefined()
  // The descendant is restored too (unchanged -> incoming version).
  expect(h.sessions.has(CH)).toBe(true)
  expect(h.sessions.get(CH)!.updated).toBe(200)
  expect(report.pulled).toEqual([CH])
  expect(h.calls("deleteSession").length).toBe(1)
})

test("push: re-push reuses the STORED projectKey when the local projectId differs (no key flip)", async () => {
  const h = await harness()
  // Machine B previously pulled this session; its local projectId is
  // path-derived and differs from the original machine's projectKey.
  h.sessions.set(ROOT, makeSession(ROOT, 200, { directory: h.localDir, projectId: "proj_localdiff" }))
  h.bundles.set(ROOT, makeBundle(ROOT, 200))
  const original = makeEntry({ sourceId: ROOT, updated: 100, projectKey: "proj_original", localId: { [MACHINE]: ROOT } })
  const config: SyncConfig = {
    version: 1,
    machineId: MACHINE,
    projects: { proj_original: { name: "proj_original", dirs: { [MACHINE]: h.localDir } } },
    fileMode: "session",
    sanitize: false,
    ignores: [],
  }
  await h.seedRemote([original], config)

  const report = await push(h.deps, { sessionIds: [ROOT] })

  expect(report.pushed).toEqual([ROOT])
  // Export lands under the ORIGINAL key; the flipped key is never used.
  expect(existsSync(h.exportPathOf("proj_original", ROOT))).toBe(true)
  expect(existsSync(h.exportPathOf("proj_localdiff", ROOT))).toBe(false)
  const entry = (await readManifest(h.repoDir)).sessions[ROOT]
  expect(entry.projectKey).toBe("proj_original")
  expect(entry.updated).toBe(200)
  expect(h.calls("collectFiles")[0].args[2]).toBe(h.filesDirOf("proj_original"))
})

// --- Task 11: TOCTOU re-check + unrecorded-local-child cascade guard ---------

test("pull: TOCTOU re-check refuses the delete when the root starts running mid-replacement", async () => {
  const h = await harness()
  h.sessions.set(ROOT, makeSession(ROOT, 100, { directory: h.localDir }))
  h.sessions.set(CHILD, makeSession(CHILD, 100, { directory: h.localDir, parentID: ROOT }))
  h.bundles.set(ROOT, treeFixture.root)
  h.bundles.set(CHILD, treeFixture.child)
  const rootEntry = makeEntry({ sourceId: ROOT, updated: 500, localId: { [MACHINE]: ROOT } })
  // Child is UNCHANGED (incoming === live) so only the root enters replacement.
  const childEntry = makeEntry({
    sourceId: CHILD,
    rootId: ROOT,
    parentSourceId: ROOT,
    updated: 100,
    localId: { [MACHINE]: CHILD },
  })
  await h.seedRemote([rootEntry, childEntry])
  await h.seedExport(rootEntry, treeFixture.root)
  await h.seedExport(childEntry, treeFixture.child)

  // Checks 1-2 (processEntry + descendant guard) see idle; the re-check
  // immediately before the delete sees the root RUNNING (it started while
  // backups were being taken).
  const origIsRunning = h.deps.isRunning
  let checks = 0
  h.deps.isRunning = async (id) => {
    checks++
    if (checks >= 3 && id === ROOT) return true
    return origIsRunning(id)
  }

  const report = await pull(h.deps, {})

  expect(report.skipped).toContainEqual({ id: ROOT, reason: "running" })
  expect(h.calls("deleteSession").length).toBe(0) // never deleted a running session
  expect(h.sessions.has(ROOT)).toBe(true)
  expect(h.sessions.has(CHILD)).toBe(true)
  expect(report.pulled).toEqual([])
})

test("pull cascade: unrecorded local child with NEWER content is restored from backup, not clobbered", async () => {
  const h = await harness()
  h.sessions.set(ROOT, makeSession(ROOT, 100, { directory: h.localDir }))
  // Local child is NEWER than the incoming entry and UNRECORDED for this
  // machine (the manifest's localId only knows another machine's copy).
  h.sessions.set(CHILD, makeSession(CHILD, 900, { directory: h.localDir, parentID: ROOT }))
  h.bundles.set(ROOT, treeFixture.root)
  h.bundles.set(CHILD, treeFixture.child)
  const rootEntry = makeEntry({ sourceId: ROOT, updated: 500, localId: { [MACHINE]: ROOT } })
  const childEntry = makeEntry({
    sourceId: CHILD,
    rootId: ROOT,
    parentSourceId: ROOT,
    updated: 500,
    localId: { "machine-b": CHILD },
  })
  await h.seedRemote([rootEntry, childEntry])
  await h.seedExport(rootEntry, treeFixture.root)
  await h.seedExport(childEntry, treeFixture.child)

  const report = await pull(h.deps, {})

  expect(report.pulled).toContain(ROOT)
  expect(report.skipped).toContainEqual({ id: CHILD, reason: "local-newer" })
  // The child was re-imported from the LOCAL BACKUP, never the repo export.
  const importedFiles = h.calls("importSession").map((c) => c.args[0] as string)
  expect(importedFiles).toContain(path.join(h.backupDir, "sessions", "mirror", `${CHILD}.json`))
  expect(importedFiles).not.toContain(h.exportPathOf(PROJECT, CHILD))
  expect(h.sessions.has(CHILD)).toBe(true)
  // The restore recorded this machine's localId for the child.
  const m = await readManifest(h.repoDir)
  expect(m.sessions[CHILD].localId[MACHINE]).toBe(CHILD)
})

test("pull cascade: unrecorded local child with OLDER content still takes the incoming version", async () => {
  const h = await harness()
  h.sessions.set(ROOT, makeSession(ROOT, 100, { directory: h.localDir }))
  h.sessions.set(CHILD, makeSession(CHILD, 100, { directory: h.localDir, parentID: ROOT }))
  h.bundles.set(ROOT, treeFixture.root)
  h.bundles.set(CHILD, treeFixture.child)
  const rootEntry = makeEntry({ sourceId: ROOT, updated: 500, localId: { [MACHINE]: ROOT } })
  const childEntry = makeEntry({
    sourceId: CHILD,
    rootId: ROOT,
    parentSourceId: ROOT,
    updated: 500,
    localId: { "machine-b": CHILD },
  })
  await h.seedRemote([rootEntry, childEntry])
  await h.seedExport(rootEntry, treeFixture.root)
  await h.seedExport(childEntry, treeFixture.child)

  const report = await pull(h.deps, {})

  expect(report.pulled).toContain(ROOT)
  expect(report.pulled).toContain(CHILD)
  const importedFiles = h.calls("importSession").map((c) => c.args[0] as string)
  expect(importedFiles).toContain(h.exportPathOf(PROJECT, CHILD))
})
