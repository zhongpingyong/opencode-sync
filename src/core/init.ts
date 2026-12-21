/**
 * Robust onboarding (Task 11 Part A): the `init` flow, extracted from the
 * server handler so it is unit-testable with an injected fake run.
 *
 * Guarantees:
 * - Prereq checks BEFORE any mutation: git must run (`git --version`), the
 *   OpenCode CLI must resolve AND run, and a given remote must be reachable
 *   (`git ls-remote --symref <url> HEAD` — catches bad URLs and auth failures
 *   before anything is created). Missing prereqs throw actionable errors.
 * - Idempotent / resumable (documented choice): init never deletes a user
 *   directory on failure. Local identity (repoDir/machineId/backupDir) is
 *   written to LOCAL storage only AFTER the repo + config + manifest are in
 *   place, so a failed init leaves the machine unconfigured and a re-run
 *   completes the setup. Re-running adopts the existing repo and reuses the
 *   stored machineId; another machine's config.machineId claim is never
 *   overwritten. A partial adoption (init+remote succeeded, fetch/reset
 *   failed) is resumed on re-run: an UNBORN HEAD triggers history adoption
 *   again; a repo WITH commits is never reset (no loss path).
 * - machineId derivation: sanitized hostname + random suffix (e.g.
 *   `desktop-3f9c2a1b`), persisted in LOCAL storage — never in the shared
 *   config as this machine's identity (a pulled config must not flip it).
 *   config.machineId records the FIRST machine that initialized the repo.
 * - Adoption: an existing NON-git dir with a remote that has history is
 *   adopted via init + remote + fetch + `reset --mixed <remote HEAD>` (keeps
 *   every local file; index/HEAD adopt the remote history) + restoring
 *   remote-tracked files missing locally + branch rename to the remote's
 *   default branch + upstream, so the FIRST push works instead of failing
 *   non-fast-forward. An existing GIT repo only gets its remote (re)pointed;
 *   history reconciliation stays with push/pull.
 * - Privacy: the result always warns to use a PRIVATE central repo;
 *   `sanitize: true` is persisted into sync.config.json (wired to export by
 *   the engine) and a later init without it never disables it.
 */
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { hostname as osHostname, homedir as osHomedir, tmpdir } from "node:os"
import path from "node:path"
import { run as realRun } from "./exec"
import {
  gitAdd,
  gitCheckoutPaths,
  gitClone,
  gitCommit,
  gitFetch,
  gitInit,
  gitListDeleted,
  gitRenameBranch,
  gitResetMixed,
  gitSetRemote,
  gitSetUpstream,
  NothingToCommitError,
} from "./git"
import { opencodeCliPath } from "./paths"
import * as config from "./config"
import * as manifest from "./manifest"
import type { RunFn } from "./types"

/** Local per-machine storage keys (shared with the server part; never the repo's identity). */
export const STORAGE_KEYS = {
  repoDir: "repoDir",
  machineId: "machineId",
  backupDir: "backupDir",
} as const

export type InitStorage = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export type InitInput = { repoUrl?: string; repoDir?: string; sanitize?: boolean }

export type InitOptions = {
  storage: InitStorage
  /** Relative repoDir/repoUrl inputs resolve against this (server: location directory). */
  baseDir: string
  /** Absolute fallback repoDir when neither input nor storage supplies one. */
  defaultRepoDir: string
  run?: RunFn
  cliPath?: () => string
  hostname?: () => string
  /** Home directory for `~` expansion in repoDir (default: os.homedir()). */
  homeDir?: () => string
  /** Random suffix source for a NEW machineId (default: 8 hex chars of a UUID). */
  newSuffix?: () => string
}

export type InitResult = {
  ok: true
  repoDir: string
  machineId: string
  message: string
  warnings: string[]
}

/**
 * Local backup root: a SIBLING of repoDir (`<repoDir>-backup`), guaranteed
 * outside repoDir (the engine refuses backups inside the repo).
 */
export function defaultBackupDir(repoDir: string): string {
  const abs = path.resolve(repoDir)
  return path.join(path.dirname(abs), `${path.basename(abs)}-backup`)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function storedString(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined
}

/** URL forms (scheme:// or scp-style user@host:path) pass through; paths resolve. */
function looksLikeUrl(u: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(u) || /^[^/\\:@]+@[^/\\:]+:/.test(u)
}

/** Deepest existing ancestor of `p` (a valid cwd for checks before repoDir exists). */
function nearestExistingDir(p: string): string {
  let cur = path.resolve(p)
  for (;;) {
    if (existsSync(cur)) return cur
    const parent = path.dirname(cur)
    if (parent === cur) return tmpdir()
    cur = parent
  }
}

/** Sanitized hostname + random suffix: stable per machine, readable in configs. */
function deriveMachineId(hostname: string, suffix: string): string {
  const host =
    hostname
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "machine"
  return `${host}-${suffix}`
}

const PRIVATE_REPO_WARNING =
  "Use a PRIVATE GitHub repo for the central remote: synced conversations and files may contain sensitive content."

/** Run a prereq check; spawn failures and non-zero exits become actionable errors. */
async function check(
  run: RunFn,
  cmd: string,
  args: string[],
  cwd: string,
  failMessage: string,
): Promise<{ stdout: string; stderr: string }> {
  let result: { code: number; stdout: string; stderr: string }
  try {
    result = await run(cmd, args, { cwd })
  } catch (err) {
    throw new Error(`${failMessage} (${errorMessage(err)}) Nothing was created.`)
  }
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || "(no output)"
    throw new Error(`${failMessage} (exit ${result.code}: ${detail}) Nothing was created.`)
  }
  return { stdout: result.stdout, stderr: result.stderr }
}

/**
 * True when HEAD is UNBORN (no commits yet): `rev-parse --verify HEAD` exits
 * non-zero. Used to resume a partial adoption safely — with no local commits
 * a mixed reset cannot lose history. If the check itself cannot run, assume
 * born (conservative: never reset a repo we cannot inspect).
 */
async function headUnborn(dir: string, run: RunFn): Promise<boolean> {
  try {
    const r = await run("git", ["rev-parse", "--verify", "HEAD"], { cwd: dir })
    return r.code !== 0
  } catch {
    return false
  }
}

/**
 * Adopt remote history into an existing dir WITHOUT touching local files:
 * fetch, mixed reset (HEAD + index only), restore remote-tracked files missing
 * locally (existing same-name local files stay visible modifications, never a
 * silent overwrite), then match the remote's default branch and track it so
 * the first push/pull works.
 */
async function adoptRemoteHistory(
  dir: string,
  remoteHead: string,
  remoteBranch: string,
  run: RunFn,
): Promise<void> {
  await gitFetch(dir, run)
  await gitResetMixed(dir, remoteHead, run)
  await gitCheckoutPaths(dir, await gitListDeleted(dir, run), run)
  await gitRenameBranch(dir, remoteBranch, run)
  await gitSetUpstream(dir, `origin/${remoteBranch}`, run)
}

export async function initSync(input: InitInput, opts: InitOptions): Promise<InitResult> {
  const run = opts.run ?? realRun
  const cliPath = opts.cliPath ?? opencodeCliPath
  const hostname = opts.hostname ?? osHostname
  const homeDir = opts.homeDir ?? osHomedir
  const newSuffix = opts.newSuffix ?? (() => randomUUID().slice(0, 8))

  // Resolve inputs. Relative paths resolve against baseDir (the location
  // directory), NOT the server process cwd — predictable for the user.
  const rawDir =
    storedString(input.repoDir) ??
    storedString(await opts.storage.get(STORAGE_KEYS.repoDir)) ??
    opts.defaultRepoDir
  // A leading `~/` (or `~\`, or bare `~`) means the user's home directory —
  // the init prompt suggests `~/.opencode-sync`, so typing it must not create
  // a literal `~` dir inside the project.
  const expandedDir =
    rawDir === "~"
      ? homeDir()
      : rawDir.startsWith("~/") || rawDir.startsWith("~\\")
        ? path.join(homeDir(), rawDir.slice(2))
        : rawDir
  const repoDir = path.resolve(opts.baseDir, expandedDir)
  const rawUrl = storedString(input.repoUrl?.trim())
  const repoUrl = rawUrl === undefined ? undefined : looksLikeUrl(rawUrl) ? rawUrl : path.resolve(opts.baseDir, rawUrl)

  // --- prereq checks: BEFORE any mutation -------------------------------
  const cwd = nearestExistingDir(repoDir)
  await check(
    run,
    "git",
    ["--version"],
    cwd,
    "git is required but was not found or failed to run. Install Git (https://git-scm.com/downloads) and ensure `git` is on PATH, then re-run init.",
  )
  const cli = cliPath() // throws an actionable install message when absent
  await check(
    run,
    cli,
    ["--version"],
    cwd,
    `OpenCode CLI at ${cli} is required but failed to run. Reinstall OpenCode (https://opencode.ai) or fix PATH, then re-run init.`,
  )
  let remoteBranch: string | undefined
  let remoteHead: string | undefined
  if (repoUrl !== undefined) {
    const { stdout } = await check(
      run,
      "git",
      ["ls-remote", "--symref", repoUrl, "HEAD"],
      cwd,
      `Cannot access remote repo ${repoUrl}. Check the URL and your git credentials (SSH key or credential helper).`,
    )
    remoteBranch = /ref: refs\/heads\/(\S+)\s+HEAD/.exec(stdout)?.[1]
    remoteHead = /^([0-9a-f]{7,64})\s+HEAD$/m.exec(stdout)?.[1]
  }

  // --- repo setup (first mutation) ---------------------------------------
  const isGitRepo = existsSync(path.join(repoDir, ".git"))
  if (repoUrl !== undefined) {
    if (isGitRepo) {
      // Existing git repo: (re)point origin. History reconciliation is left
      // to push/pull, which surface readable git errors on divergence.
      await gitSetRemote(repoDir, repoUrl, run)
      // Resume a PARTIAL adoption: if a previous init failed after
      // init+remote (fetch/reset never ran), HEAD is still unborn. With no
      // local commits, re-running adoption is safe (working tree untouched).
      // A repo WITH commits is never reset here — no loss path.
      if (
        remoteHead !== undefined &&
        remoteBranch !== undefined &&
        (await headUnborn(repoDir, run))
      ) {
        await adoptRemoteHistory(repoDir, remoteHead, remoteBranch, run)
      }
    } else if (existsSync(repoDir)) {
      // Existing NON-git dir: adopt it (never clone over user content).
      await gitInit(repoDir, run)
      await gitSetRemote(repoDir, repoUrl, run)
      if (remoteHead !== undefined && remoteBranch !== undefined) {
        await adoptRemoteHistory(repoDir, remoteHead, remoteBranch, run)
      }
    } else {
      await mkdir(path.dirname(repoDir), { recursive: true })
      await gitClone(repoUrl, repoDir, run)
    }
  } else if (!isGitRepo) {
    await mkdir(repoDir, { recursive: true })
    await gitInit(repoDir, run)
  }

  // --- identity + shared files (repo exists at this point) ----------------
  const machineId =
    storedString(await opts.storage.get(STORAGE_KEYS.machineId)) ??
    deriveMachineId(hostname(), newSuffix())
  const backupDir = defaultBackupDir(repoDir)

  const cfg = await config.readConfig(repoDir)
  const next = { ...cfg }
  // Claim the shared config's machineId slot only when no machine has yet;
  // never overwrite another machine's claim.
  if (next.machineId === "") next.machineId = machineId
  // sanitize is opt-in and sticky: a later init without it never disables it.
  if (input.sanitize === true) next.sanitize = true
  await config.writeConfig(repoDir, next)
  // Ensure an empty manifest exists; NEVER overwrite an existing one.
  if (!existsSync(path.join(repoDir, "manifest.json"))) {
    await manifest.writeManifest(repoDir, await manifest.readManifest(repoDir))
  }

  // Commit the shared config + manifest so the working tree is CLEAN for the
  // first git.pull and the first push delivers them (mirrors the engine's
  // manifest discipline). An uncommitted shared config would make a later
  // remote config change abort every sync. A re-run with unchanged files is a
  // no-op (NothingToCommit). init does not push: the first sync delivers it.
  await gitAdd(repoDir, ["sync.config.json", "manifest.json"], run)
  try {
    await gitCommit(repoDir, `opencode-sync: init central repo (${machineId})`, run)
  } catch (err) {
    if (!(err instanceof NothingToCommitError)) throw err
  }

  // Local identity LAST: a failure above leaves the machine unconfigured,
  // and a re-run resumes cleanly (idempotent).
  await opts.storage.set(STORAGE_KEYS.machineId, machineId)
  await opts.storage.set(STORAGE_KEYS.repoDir, repoDir)
  await opts.storage.set(STORAGE_KEYS.backupDir, backupDir)

  const sanitizeNote = next.sanitize ? " Sanitize enabled for exports." : ""
  return {
    ok: true,
    repoDir,
    machineId,
    message: repoUrl
      ? `Central repo ready at ${repoDir} (origin ${repoUrl}); machineId ${machineId}.${sanitizeNote}`
      : `Local central repo ready at ${repoDir}; machineId ${machineId}. Add a remote with init({repoUrl}).${sanitizeNote}`,
    warnings: [PRIVATE_REPO_WARNING],
  }
}
