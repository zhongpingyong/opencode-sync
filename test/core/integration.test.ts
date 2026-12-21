import { test, expect, afterEach } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, mkdir, rm, readFile, writeFile, copyFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { run } from "../../src/core/exec"
import {
  GitError,
  gitAdd,
  gitClone,
  gitCommit,
  gitInit,
  gitPull,
  gitPush,
  gitSetRemote,
  gitStatus,
} from "../../src/core/git"
import { push, pull } from "../../src/core/engine"
import { readManifest, writeManifest } from "../../src/core/manifest"
import { readConfig, writeConfig, resolveProjectDir } from "../../src/core/config"
import plugin from "../../src/server/index"
import type {
  ExportBundle,
  Manifest,
  ManifestEntry,
  SessionInfo,
  SyncConfig,
  SyncDeps,
} from "../../src/core/types"

/**
 * REAL-GIT integration tests for the three final-review Important gaps. These
 * exercise the actual git mechanics (local BARE remotes, NO network) that the
 * fake-deps engine tests structurally cannot catch:
 *   Fix 1 — first sync to an empty central repo / no-upstream repo.
 *   Fix 2 — mapProject + init commit the shared config (clean-tree invariant).
 *   Fix 3 — push retry after the remote advanced must not leave a stuck merge.
 *
 * Session collaborators are FAKE (in-memory): no real CLI import/delete ever
 * runs (those can hang/disrupt the user's running OpenCode). git, config and
 * manifest are the REAL modules; repoDir/backupDir are real temp dirs.
 */

const created: string[] = []
async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `ocsync-int-${label}-`))
  created.push(dir)
  return dir
}
afterEach(async () => {
  while (created.length > 0) {
    await rm(created.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

/** A local BARE repo acting as the remote (a plain path, no network). */
async function bareRemote(): Promise<string> {
  const dir = await tempDir("bare")
  expect((await run("git", ["init", "--bare"], { cwd: dir })).code).toBe(0)
  return dir
}

/** Point the bare HEAD at the branch we pushed so clones check out a tree. */
async function alignBareHead(bare: string, source: string): Promise<void> {
  const branch = (await run("git", ["symbolic-ref", "--short", "HEAD"], { cwd: source })).stdout.trim()
  expect((await run("git", ["symbolic-ref", "HEAD", `refs/heads/${branch}`], { cwd: bare })).code).toBe(0)
}

async function hasUpstream(dir: string): Promise<boolean> {
  return (await run("git", ["rev-parse", "--abbrev-ref", "@{u}"], { cwd: dir })).code === 0
}

const MACHINE = "machine-int"
const PROJECT = "proj_int"

function makeSession(id: string, updated: number, directory: string): SessionInfo {
  return { id, title: `session ${id}`, updated, created: updated - 1000, projectId: PROJECT, directory }
}
function makeBundle(id: string, updated: number): ExportBundle {
  return {
    info: { id, projectID: PROJECT, title: `bundle ${id}`, time: { created: updated - 1000, updated } },
    messages: [{ id: `msg_${id}`, type: "user", text: "hello" }],
  }
}
function makeEntry(sourceId: string, updated: number, over: Partial<ManifestEntry> = {}): ManifestEntry {
  return {
    sourceId,
    rootId: sourceId,
    projectKey: PROJECT,
    updated,
    localId: {},
    files: [],
    fileMode: "session",
    ...over,
  }
}

/**
 * SyncDeps wired to REAL git/config/manifest but FAKE session ops + trivial file
 * collectors (the focus here is git/config/manifest mechanics, not file IO).
 */
function realGitDeps(opts: {
  repoDir: string
  backupDir: string
  localDir: string
  sessions?: Map<string, SessionInfo>
  bundles?: Map<string, ExportBundle>
}): SyncDeps {
  const sessions = opts.sessions ?? new Map<string, SessionInfo>()
  const bundles = opts.bundles ?? new Map<string, ExportBundle>()
  const treeOf = (rootId: string): SessionInfo[] => {
    const root = sessions.get(rootId)
    if (!root) throw new Error(`session not found: ${rootId}`)
    return [root]
  }
  return {
    repoDir: opts.repoDir,
    machineId: MACHINE,
    backupDir: opts.backupDir,
    listSessions: async (directory) => [...sessions.values()].filter((s) => s.directory === directory),
    sessionTree: async (rootId) => treeOf(rootId),
    exportSession: async (id) => {
      const b = bundles.get(id)
      if (!b) throw new Error(`no bundle for ${id}`)
      return structuredClone(b)
    },
    importSession: async (file, directory) => {
      const bundle = JSON.parse(await readFile(file, "utf8")) as ExportBundle
      const id = bundle.info.id
      if (sessions.has(id)) throw new Error(`Session already exists: ${id}`)
      const time = (bundle.info.time ?? {}) as { updated?: number; created?: number }
      sessions.set(id, makeSession(id, time.updated ?? 0, directory))
      return { id }
    },
    deleteSession: async (id) => {
      sessions.delete(id)
    },
    isRunning: async () => false,
    liveUpdated: async (id) => sessions.get(id)?.updated,
    extractWrittenPaths: () => [],
    collectFiles: async () => [],
    collectDirectory: async () => [],
    restoreFilesAdditive: async (rels) => ({ restored: rels, backedUp: [] }),
    backupFile: async (filePath, backupDirArg) => {
      const target = path.join(backupDirArg, "mirror", path.basename(filePath))
      await mkdir(path.dirname(target), { recursive: true })
      await copyFile(filePath, target)
      return target
    },
    readManifest,
    writeManifest,
    readConfig,
    writeConfig,
    resolveProjectDir,
    git: {
      pull: (dir) => gitPull(dir),
      add: (dir, paths) => gitAdd(dir, paths),
      commit: (dir, msg) => gitCommit(dir, msg),
      push: (dir) => gitPush(dir),
      status: (dir) => gitStatus(dir),
    },
  }
}

// --- Fix 1: first sync to an empty central repo / no-upstream repo ------------

test("Fix 1: local init + remote added later — first engine push to an EMPTY bare succeeds, tracking established", async () => {
  const bare = await bareRemote() // NO commits
  const base = await tempDir("f1-local")
  const repoDir = path.join(base, "repo")
  const localDir = path.join(base, "local")
  await mkdir(repoDir, { recursive: true })
  await mkdir(localDir, { recursive: true })
  await gitInit(repoDir)
  await gitSetRemote(repoDir, bare)
  // No upstream yet, HEAD unborn: the old bare `git pull` fails here.
  expect(await hasUpstream(repoDir)).toBe(false)

  const sessions = new Map([["s1", makeSession("s1", 5000, localDir)]])
  const bundles = new Map([["s1", makeBundle("s1", 5000)]])
  const deps = realGitDeps({ repoDir, backupDir: path.join(base, "backup"), localDir, sessions, bundles })

  const report = await push(deps, { sessionIds: ["s1"] })
  expect(report.errors).toEqual([])
  expect(report.pushed).toContain("s1")
  // push -u established tracking; a subsequent pull is a normal no-op.
  expect(await hasUpstream(repoDir)).toBe(true)
  await gitPull(repoDir) // must not throw now

  // The commit reached the central repo.
  await alignBareHead(bare, repoDir)
  const check = await tempDir("f1-check")
  await gitClone(bare, check)
  const centralManifest = await readManifest(check)
  expect(centralManifest.sessions["s1"]).toBeDefined()
  expect(existsSync(path.join(check, "projects", PROJECT, "sessions", "s1.json"))).toBe(true)
})

test("Fix 1: clone of an EMPTY remote — first engine push succeeds and delivers the commit", async () => {
  const bare = await bareRemote() // NO commits
  const base = await tempDir("f1-clone")
  const repoDir = path.join(base, "repo")
  const localDir = path.join(base, "local")
  await mkdir(localDir, { recursive: true })
  await gitClone(bare, repoDir) // clone of empty remote: HEAD unborn, no upstream ref
  expect(await hasUpstream(repoDir)).toBe(false)

  const sessions = new Map([["s1", makeSession("s1", 7000, localDir)]])
  const bundles = new Map([["s1", makeBundle("s1", 7000)]])
  const deps = realGitDeps({ repoDir, backupDir: path.join(base, "backup"), localDir, sessions, bundles })

  const report = await push(deps, { sessionIds: ["s1"] })
  expect(report.errors).toEqual([])
  expect(report.pushed).toContain("s1")
  expect(await hasUpstream(repoDir)).toBe(true)

  await alignBareHead(bare, repoDir)
  const check = await tempDir("f1-clone-check")
  await gitClone(bare, check)
  expect((await readManifest(check)).sessions["s1"]).toBeDefined()
})

test("Fix 1: gitPull is a no-op on unborn HEAD and on no-upstream, but a REAL transport failure still throws", async () => {
  const base = await tempDir("f1-precision")
  // Unborn HEAD (fresh init, no commits): nothing to pull.
  const unborn = path.join(base, "unborn")
  await mkdir(unborn, { recursive: true })
  await gitInit(unborn)
  await gitPull(unborn) // must not throw
  // Born HEAD, no upstream (local commit, remote added but never pushed).
  const noUp = path.join(base, "no-up")
  await mkdir(noUp, { recursive: true })
  await gitInit(noUp)
  await writeFile(path.join(noUp, "a.txt"), "x", "utf8")
  await gitAdd(noUp, ["a.txt"])
  await gitCommit(noUp, "first")
  const bare = await bareRemote()
  await gitSetRemote(noUp, bare)
  await gitPull(noUp) // must not throw (no tracking yet)
  // A born HEAD WITH upstream but a broken remote path is a REAL failure:
  // it must NOT be swallowed as "nothing to pull".
  await gitPush(noUp) // establishes upstream
  await gitSetRemote(noUp, path.join(base, "does-not-exist-remote"))
  let threw: unknown
  try {
    await gitPull(noUp)
  } catch (err) {
    threw = err
  }
  expect(threw).toBeInstanceOf(GitError)
})

// --- Fix 2: mapProject + init commit the shared config ------------------------

/** Minimal fake ctx for the server handlers (storage/location/rpc). */
function fakeCtx(directory: string) {
  const store = new Map<string, unknown>()
  let registered: any = null
  const ctx: any = {
    location: { directory },
    session: {
      async list() {
        return { data: [], cursor: { next: null } }
      },
      async get() {
        throw new Error("no session")
      },
    },
    storage: {
      async get(key: string) {
        return store.get(key)
      },
      async set(key: string, value: unknown) {
        store.set(key, value)
      },
    },
    rpc: {
      async register(_def: any, handlers: any) {
        registered = handlers
        return { dispose: async () => {}, events: { emit: async () => {} } }
      },
    },
  }
  return { ctx, store, handlers: () => registered }
}
const callCtx: any = {
  signal: new AbortController().signal,
  error: (type: string, message: string, data: unknown) => ({ type, message, data }),
}

test("Fix 2: init leaves a CLEAN tree with config + manifest committed (first push delivers them)", async () => {
  const bare = await bareRemote() // empty
  const base = await tempDir("f2-init")
  const repoDir = path.join(base, "central")
  const { ctx, handlers } = fakeCtx(base)
  await plugin.setup(ctx)
  const out = await handlers().init({ repoDir, repoUrl: bare }, callCtx)
  expect(out.ok).toBe(true)
  // Clean working tree: config + manifest are committed, not untracked residue.
  expect(await gitStatus(repoDir)).toBe("")
  const tracked = (await run("git", ["ls-files"], { cwd: repoDir })).stdout
  expect(tracked).toContain("sync.config.json")
  expect(tracked).toContain("manifest.json")
})

test("Fix 2: mapProject commits + delivers the mapping; a remote config change then pulls WITHOUT aborting", async () => {
  const bare = await bareRemote() // empty
  const base = await tempDir("f2-map")
  const repoDir = path.join(base, "central")
  const localX = path.join(base, "localx")
  const { ctx, handlers, store } = fakeCtx(base)
  await plugin.setup(ctx)
  expect((await handlers().init({ repoDir, repoUrl: bare }, callCtx)).ok).toBe(true)

  const mapOut = await handlers().mapProject({ projectKey: "proj_x", directory: localX }, callCtx)
  expect(mapOut).toEqual({ ok: true })
  // mapProject committed the shared config: clean tree (no uncommitted residue).
  expect(await gitStatus(repoDir)).toBe("")
  const machineId = store.get("machineId") as string

  // The mapping reached the central repo (best-effort push delivered it).
  await alignBareHead(bare, repoDir)
  const check = await tempDir("f2-check")
  await gitClone(bare, check)
  const centralCfg = await readConfig(check)
  expect(centralCfg.projects["proj_x"]?.dirs[machineId]).toBe(path.resolve(localX))

  // Another machine changes the SAME shared config file and pushes.
  const clone2 = await tempDir("f2-other")
  await gitClone(bare, clone2)
  const c2 = await readConfig(clone2)
  c2.sanitize = true
  await writeConfig(clone2, c2)
  await gitAdd(clone2, ["sync.config.json"])
  await gitCommit(clone2, "remote config change")
  await gitPush(clone2)

  // A subsequent pull on the first machine must NOT abort (clean tree): the
  // old uncommitted config made git.pull refuse with "local changes would be
  // overwritten by merge".
  await gitPull(repoDir) // must not throw
  const merged = await readConfig(repoDir)
  expect(merged.sanitize).toBe(true)
  expect(merged.projects["proj_x"]?.dirs[machineId]).toBe(path.resolve(localX))
})

// --- Fix 3: push retry after the remote advanced must not leave a stuck merge -

/** Seed a bare remote with an empty manifest + a config mapping this machine. */
async function seededBare(base: string, localDir: string): Promise<string> {
  const bare = await bareRemote()
  const seed = path.join(base, "seed")
  await gitClone(bare, seed)
  await writeManifest(seed, { version: 1, sessions: {} })
  const cfg: SyncConfig = {
    version: 1,
    machineId: MACHINE,
    projects: { [PROJECT]: { name: PROJECT, dirs: { [MACHINE]: localDir } } },
    fileMode: "session",
    sanitize: false,
    ignores: ["node_modules", ".git"],
  }
  await writeConfig(seed, cfg)
  await gitAdd(seed, ["manifest.json", "sync.config.json"])
  await gitCommit(seed, "seed")
  await gitPush(seed)
  await alignBareHead(bare, seed)
  return bare
}

test("Fix 3: push retry after the remote advanced aborts the merge — no stuck state, manifest parseable, actionable error", async () => {
  const base = await tempDir("f3")
  const localDir = path.join(base, "local")
  await mkdir(localDir, { recursive: true })
  const bare = await seededBare(base, localDir)
  const repoDir = path.join(base, "r1")
  const clone2 = path.join(base, "r2")
  await gitClone(bare, repoDir)
  await gitClone(bare, clone2)

  // r1: a pending local commit (the residue of a failed push), NOT delivered.
  const m1 = await readManifest(repoDir)
  m1.sessions["A"] = makeEntry("A", 1000, { localId: { [MACHINE]: "A" } })
  await writeManifest(repoDir, m1)
  await gitAdd(repoDir, ["manifest.json"])
  await gitCommit(repoDir, "r1 pending")

  // r2: a CONFLICTING manifest change pushed meanwhile (remote advanced).
  const m2 = await readManifest(clone2)
  m2.sessions["B"] = makeEntry("B", 2000, { localId: { "other-machine": "B" } })
  await writeManifest(clone2, m2)
  await gitAdd(clone2, ["manifest.json"])
  await gitCommit(clone2, "r2 advance")
  await gitPush(clone2)

  const deps = realGitDeps({ repoDir, backupDir: path.join(base, "backup"), localDir })
  const report = await push(deps, { sessionIds: [] })

  // An actionable divergence error is reported (never silent).
  expect(report.errors.length).toBeGreaterThan(0)
  expect(report.errors[0].error).toMatch(/diverge/i)
  // NO stuck merge state remains.
  expect(existsSync(path.join(repoDir, ".git", "MERGE_HEAD"))).toBe(false)
  expect(await gitStatus(repoDir)).not.toContain("UU")
  // The manifest is still parseable and the pending commit is intact.
  const parsed = await readManifest(repoDir)
  expect(parsed.sessions["A"]).toBeDefined()

  // A subsequent operation is NOT stuck: it must not fail with the
  // "unmerged files" dead-end (it may report divergence again, recoverably).
  let secondErr: unknown
  try {
    await gitPull(repoDir)
  } catch (err) {
    secondErr = err
  }
  expect(secondErr).toBeInstanceOf(GitError)
  expect((secondErr as Error).message).not.toMatch(/unmerged files/i)
  expect(existsSync(path.join(repoDir, ".git", "MERGE_HEAD"))).toBe(false)
})

test("Fix 3: unchanged-remote retry still delivers the pending commit (existing behavior preserved)", async () => {
  const base = await tempDir("f3-ok")
  const localDir = path.join(base, "local")
  await mkdir(localDir, { recursive: true })
  const bare = await seededBare(base, localDir)
  const repoDir = path.join(base, "r1")
  await gitClone(bare, repoDir)

  // Pending local commit; remote UNCHANGED.
  const m1 = await readManifest(repoDir)
  m1.sessions["A"] = makeEntry("A", 1000, { localId: { [MACHINE]: "A" } })
  await writeManifest(repoDir, m1)
  await gitAdd(repoDir, ["manifest.json"])
  await gitCommit(repoDir, "r1 pending")

  const deps = realGitDeps({ repoDir, backupDir: path.join(base, "backup"), localDir })
  const report = await push(deps, { sessionIds: [] })
  expect(report.errors).toEqual([])

  // The pending commit was delivered to the central repo.
  const check = await tempDir("f3-ok-check")
  await gitClone(bare, check)
  expect((await readManifest(check)).sessions["A"]).toBeDefined()
})

test("Fix 3: engine pull after divergence aborts cleanly and reports actionably (no stuck state)", async () => {
  const base = await tempDir("f3-pull")
  const localDir = path.join(base, "local")
  await mkdir(localDir, { recursive: true })
  const bare = await seededBare(base, localDir)
  const repoDir = path.join(base, "r1")
  const clone2 = path.join(base, "r2")
  await gitClone(bare, repoDir)
  await gitClone(bare, clone2)

  const m1 = await readManifest(repoDir)
  m1.sessions["A"] = makeEntry("A", 1000, { localId: { [MACHINE]: "A" } })
  await writeManifest(repoDir, m1)
  await gitAdd(repoDir, ["manifest.json"])
  await gitCommit(repoDir, "r1 pending")

  const m2 = await readManifest(clone2)
  m2.sessions["B"] = makeEntry("B", 2000, { localId: { "other-machine": "B" } })
  await writeManifest(clone2, m2)
  await gitAdd(clone2, ["manifest.json"])
  await gitCommit(clone2, "r2 advance")
  await gitPush(clone2)

  const deps = realGitDeps({ repoDir, backupDir: path.join(base, "backup"), localDir })
  const report = await pull(deps, {})
  expect(report.errors.length).toBeGreaterThan(0)
  expect(report.errors[0].error).toMatch(/diverge/i)
  expect(existsSync(path.join(repoDir, ".git", "MERGE_HEAD"))).toBe(false)
  expect(await gitStatus(repoDir)).not.toContain("UU")
  expect((await readManifest(repoDir)).sessions["A"]).toBeDefined()
})
