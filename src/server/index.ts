/**
 * opencode-sync server plugin (Task 9).
 *
 * Registers the `opencode-sync` RPC surface (see `src/rpc.ts`) and wires the
 * Task 8 sync engine to OpenCode's `ctx.session` plus the cli/git/config core
 * modules. The TUI (Task 10) drives these methods over HTTP RPC.
 *
 * Verified against installed `@opencode/plugin@2.6.6`:
 * - `Plugin.define({ id, setup(ctx) })`, `ctx.rpc.register(definition, handlers)`.
 * - `ctx.session.list(filter)` returns `{ data: SessionInfo[], cursor:{ next } }`
 *   (filter: `{ directory?, parentID?, cursor?, ... }`); `ctx.session.get({sessionID})`
 *   returns SessionInfo with `time.{created,updated,busy?,idle?}` and `location.directory`.
 * - `ctx.storage.get/set` for local per-machine plugin state.
 *
 * Handlers never throw: failures are returned as readable `sync_error` RPC
 * errors so the server stays up. `setup` does not require git/CLI to succeed —
 * `status`/`listSessions` must work before `init` and on machines without git.
 */
import { Plugin } from "@opencode/plugin"
import { existsSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { homedir } from "node:os"
import { randomUUID } from "node:crypto"

import { SyncRpc } from "../rpc"
import { push as enginePush, pull as enginePull } from "../core/engine"
import * as cli from "../core/cli"
import * as git from "../core/git"
import * as config from "../core/config"
import * as manifest from "../core/manifest"
import * as sessionFiles from "../core/sessionFiles"
import * as restore from "../core/restore"
import type { SessionInfo, SyncDeps, FileMode, SyncReport } from "../core/types"

type Ctx = Plugin.Context
/** The API session row returned by `ctx.session.get` / `list().data[]`. */
type ApiSession = Awaited<ReturnType<Ctx["session"]["get"]>>

/** Local, per-machine plugin state keys (never the shared repo's identity). */
const KEY_REPO_DIR = "repoDir"
const KEY_MACHINE_ID = "machineId"
const KEY_BACKUP_DIR = "backupDir"

/** Default central-repo working dir when neither input nor state supplies one. */
function defaultRepoDir(): string {
  return path.join(homedir(), ".opencode-sync")
}

/**
 * Local backup root defaults to a SIBLING of repoDir (`<repoDir>-backup`), which
 * is guaranteed outside repoDir (the engine refuses backups inside the repo).
 */
function defaultBackupDir(repoDir: string): string {
  const abs = path.resolve(repoDir)
  return path.join(path.dirname(abs), `${path.basename(abs)}-backup`)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
/**
 * Append the manifest's projectKey to bare `unmapped-project` skips so the
 * TUI (Task 10) can offer mapProject without asking the user for an opaque
 * key: `unmapped-project` -> `unmapped-project:<projectKey>`. Additive only —
 * the engine report and the RPC contract (reason is a plain string) are
 * unchanged; entries missing from the manifest keep the bare reason. A
 * failed manifest re-read never breaks the pull result.
 */
export async function enrichUnmapped(deps: SyncDeps, report: SyncReport): Promise<SyncReport> {
  if (!report.skipped.some((s) => s.reason === "unmapped-project")) return report
  let manifest
  try {
    manifest = await deps.readManifest(deps.repoDir)
  } catch {
    return report
  }
  return {
    ...report,
    skipped: report.skipped.map((s) => {
      if (s.reason !== "unmapped-project") return s
      const key = manifest.sessions[s.id]?.projectKey
      return key === undefined || key === "" ? s : { ...s, reason: `unmapped-project:${key}` }
    }),
  }
}

/** Map an API session row to the core `SessionInfo` the engine/TUI consume. */
export function mapSession(s: ApiSession): SessionInfo {
  const info: SessionInfo = {
    id: s.id,
    title: s.title ?? "",
    updated: s.time.updated,
    created: s.time.created,
    projectId: s.projectID,
    directory: s.location.directory,
  }
  if (s.parentID) info.parentID = s.parentID
  return info
}

/** Follow `cursor.next` so a large project is never truncated to one page. */
async function listAll(
  ctx: Ctx,
  filter: { directory?: string; parentID?: string },
): Promise<ApiSession[]> {
  const out: ApiSession[] = []
  let cursor: string | undefined
  do {
    const res = await ctx.session.list({ ...filter, ...(cursor ? { cursor } : {}) })
    out.push(...res.data)
    cursor = res.cursor.next ?? undefined
  } while (cursor)
  return out
}

/** Top-level (no parent) sessions of `directory`, mapped to core SessionInfo. */
export async function listTopLevel(ctx: Ctx, directory: string): Promise<SessionInfo[]> {
  const rows = await listAll(ctx, { directory })
  return rows.filter((s) => !s.parentID).map(mapSession)
}

/**
 * Root + ALL descendants, root first and parents before children (breadth-first
 * via `list({ parentID })`). A vanished root rejects readably; the engine treats
 * that as a skipped session, never a blind export.
 */
export async function sessionTree(ctx: Ctx, rootId: string): Promise<SessionInfo[]> {
  const root = mapSession(await ctx.session.get({ sessionID: rootId }))
  const out: SessionInfo[] = [root]
  const seen = new Set<string>([root.id])
  const queue: string[] = [root.id]
  while (queue.length > 0) {
    const parentId = queue.shift()!
    const children = await listAll(ctx, { parentID: parentId })
    for (const child of children) {
      if (seen.has(child.id)) continue
      seen.add(child.id)
      out.push(mapSession(child))
      queue.push(child.id)
    }
  }
  return out
}

/**
 * Running iff `time.busy` is set AND (`time.idle` absent OR `busy > idle`):
 * busy marks the start of the most recent execution; while it runs, idle still
 * holds the previous execution's end. An absent session is not running.
 */
export async function isRunning(ctx: Ctx, id: string): Promise<boolean> {
  let s: ApiSession
  try {
    s = await ctx.session.get({ sessionID: id })
  } catch {
    return false
  }
  const busy = s.time.busy
  if (busy === undefined) return false
  const idle = s.time.idle
  return idle === undefined || busy > idle
}

/** LIVE current `updated` (epoch ms); undefined when the session is absent. */
export async function liveUpdated(ctx: Ctx, id: string): Promise<number | undefined> {
  try {
    const s = await ctx.session.get({ sessionID: id })
    return s.time.updated
  } catch {
    return undefined
  }
}

/** This machine's stable id from local state (undefined before init). */
async function storedMachineId(ctx: Ctx): Promise<string | undefined> {
  const v = await ctx.storage.get(KEY_MACHINE_ID)
  return typeof v === "string" && v !== "" ? v : undefined
}

async function storedRepoDir(ctx: Ctx): Promise<string | undefined> {
  const v = await ctx.storage.get(KEY_REPO_DIR)
  return typeof v === "string" && v !== "" ? v : undefined
}

/**
 * Assemble `SyncDeps` from `ctx` + local state. Identity (repoDir/machineId/
 * backupDir) is per-machine local state; the shared repo config supplies the
 * rest. NOTE: projectKey is NOT re-derived here — the engine reuses a manifest
 * entry's stored projectKey on re-push (Task 8 fix).
 */
async function buildDeps(ctx: Ctx): Promise<SyncDeps> {
  const repoDir = await storedRepoDir(ctx)
  const machineId = await storedMachineId(ctx)
  if (!repoDir || !machineId) {
    throw new Error("opencode-sync is not configured on this machine; run init first")
  }
  const backupRaw = await ctx.storage.get(KEY_BACKUP_DIR)
  const backupDir =
    typeof backupRaw === "string" && backupRaw !== "" ? backupRaw : defaultBackupDir(repoDir)

  return {
    repoDir,
    machineId,
    backupDir,
    listSessions: (directory) => listTopLevel(ctx, directory),
    sessionTree: (rootId) => sessionTree(ctx, rootId),
    exportSession: (id, sanitize) => cli.exportSession(id, undefined, sanitize),
    importSession: (file, directory) => cli.importSession(file, directory),
    deleteSession: (id) => cli.deleteSession(id),
    isRunning: (id) => isRunning(ctx, id),
    liveUpdated: (id) => liveUpdated(ctx, id),
    extractWrittenPaths: sessionFiles.extractWrittenPaths,
    collectFiles: sessionFiles.collectFiles,
    collectDirectory: sessionFiles.collectDirectory,
    restoreFilesAdditive: restore.restoreFilesAdditive,
    backupFile: restore.backupFile,
    readManifest: manifest.readManifest,
    writeManifest: manifest.writeManifest,
    readConfig: config.readConfig,
    writeConfig: config.writeConfig,
    resolveProjectDir: config.resolveProjectDir,
    git: {
      pull: (dir) => git.gitPull(dir),
      add: (dir, paths) => git.gitAdd(dir, paths),
      commit: (dir, msg) => git.gitCommit(dir, msg),
      push: (dir) => git.gitPush(dir),
      status: (dir) => git.gitStatus(dir),
    },
  }
}

export default Plugin.define({
  id: "opencode-sync",
  async setup(ctx) {
    await ctx.rpc.register(SyncRpc, {
      async status(_input, context) {
        try {
          const repoDir = (await storedRepoDir(ctx)) ?? ""
          const machineId = (await storedMachineId(ctx)) ?? ""
          const configured = repoDir !== "" && machineId !== "" && existsSync(repoDir)
          return { configured, repoDir, machineId }
        } catch (err) {
          const message = errorMessage(err)
          return context.error("sync_error", message, { message })
        }
      },

      async init(input, context) {
        try {
          const inp = (input ?? {}) as { repoUrl?: unknown; repoDir?: unknown }
          const rawDir =
            typeof inp.repoDir === "string" && inp.repoDir !== ""
              ? inp.repoDir
              : ((await storedRepoDir(ctx)) ?? defaultRepoDir())
          const repoDir = path.resolve(rawDir)
          const repoUrl =
            typeof inp.repoUrl === "string" && inp.repoUrl.trim() !== "" ? inp.repoUrl : undefined

          await mkdir(path.dirname(repoDir), { recursive: true })
          const isGitRepo = existsSync(path.join(repoDir, ".git"))
          if (repoUrl) {
            if (isGitRepo) {
              await git.gitSetRemote(repoDir, repoUrl)
            } else if (existsSync(repoDir)) {
              // Existing non-git dir: adopt it rather than clone over content.
              await git.gitInit(repoDir)
              await git.gitSetRemote(repoDir, repoUrl)
            } else {
              await git.gitClone(repoUrl, repoDir)
            }
          } else if (!isGitRepo) {
            await mkdir(repoDir, { recursive: true })
            await git.gitInit(repoDir)
          }

          // This machine's stable identity lives in LOCAL state, never flipped
          // by a shared config pulled from another machine.
          let machineId = await storedMachineId(ctx)
          if (!machineId) {
            machineId = randomUUID()
            await ctx.storage.set(KEY_MACHINE_ID, machineId)
          }
          const backupDir = defaultBackupDir(repoDir)
          await ctx.storage.set(KEY_REPO_DIR, repoDir)
          await ctx.storage.set(KEY_BACKUP_DIR, backupDir)

          // Record the initializing machine in the shared config only when no
          // machine has claimed it yet; never overwrite another machine's id.
          const cfg = await config.readConfig(repoDir)
          if (cfg.machineId === "") {
            await config.writeConfig(repoDir, { ...cfg, machineId })
          }

          return {
            ok: true,
            repoDir,
            message: repoUrl
              ? `Central repo ready at ${repoDir} (origin ${repoUrl}); machineId ${machineId}.`
              : `Local central repo ready at ${repoDir}; machineId ${machineId}. Add a remote with init({repoUrl}).`,
          }
        } catch (err) {
          const message = errorMessage(err)
          return context.error("sync_error", message, { message })
        }
      },

      async listSessions(_input, context) {
        try {
          const sessions = await listTopLevel(ctx, ctx.location.directory)
          return { sessions }
        } catch (err) {
          const message = errorMessage(err)
          return context.error("sync_error", message, { message })
        }
      },

      async push(input, context) {
        try {
          const inp = (input ?? {}) as { sessionIds?: unknown; fileMode?: unknown }
          if (!Array.isArray(inp.sessionIds) || !inp.sessionIds.every((x) => typeof x === "string")) {
            throw new Error("push requires sessionIds: string[] (every element a string)")
          }
          const fileMode: FileMode | undefined =
            inp.fileMode === "session" || inp.fileMode === "directory" ? inp.fileMode : undefined
          const deps = await buildDeps(ctx)
          return await enginePush(deps, { sessionIds: inp.sessionIds as string[], fileMode })
        } catch (err) {
          const message = errorMessage(err)
          return context.error("sync_error", message, { message })
        }
      },

      async pull(input, context) {
        try {
          const inp = (input ?? {}) as { sessionIds?: unknown }
          if (
            inp.sessionIds !== undefined &&
            (!Array.isArray(inp.sessionIds) || !inp.sessionIds.every((x) => typeof x === "string"))
          ) {
            throw new Error("pull sessionIds must be string[] (every element a string)")
          }
          const sessionIds = Array.isArray(inp.sessionIds) ? (inp.sessionIds as string[]) : undefined
          const deps = await buildDeps(ctx)
          const report = await enginePull(deps, { sessionIds })
          return await enrichUnmapped(deps, report)
        } catch (err) {
          const message = errorMessage(err)
          return context.error("sync_error", message, { message })
        }
      },

      async mapProject(input, context) {
        try {
          const inp = (input ?? {}) as { projectKey?: unknown; directory?: unknown }
          if (
            typeof inp.projectKey !== "string" ||
            typeof inp.directory !== "string" ||
            inp.projectKey === "" ||
            inp.directory === ""
          ) {
            throw new Error("mapProject requires non-empty projectKey and directory strings")
          }
          const repoDir = await storedRepoDir(ctx)
          const machineId = await storedMachineId(ctx)
          if (!repoDir || !machineId) {
            throw new Error("opencode-sync is not configured on this machine; run init first")
          }
          const cfg = await config.readConfig(repoDir)
          const next = config.setProjectDir(cfg, inp.projectKey, machineId, path.resolve(inp.directory))
          await config.writeConfig(repoDir, next)
          return { ok: true }
        } catch (err) {
          const message = errorMessage(err)
          return context.error("sync_error", message, { message })
        }
      },
    })
  },
})
