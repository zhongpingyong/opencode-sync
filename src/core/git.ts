import { existsSync } from "node:fs"
import { dirname } from "node:path"
import { run as realRun } from "./exec"
import type { RunFn } from "./types"

/** Machine-readable details of a failed git call, attached to every GitError. */
export type GitFailure = {
  args: string[]
  code: number
  stdout: string
  stderr: string
}

/** A non-zero git exit: readable message (with stderr) plus the raw failure details. */
export class GitError extends Error {
  constructor(
    message: string,
    readonly failure: GitFailure,
  ) {
    super(message)
    this.name = "GitError"
  }
}

/**
 * `git commit` found nothing to commit (working tree clean). A no-op, not a
 * transport failure; callers (Task 8) can catch this type to skip without
 * string matching. Mirrors SessionAlreadyExistsError in cli.ts.
 */
export class NothingToCommitError extends GitError {
  constructor(failure: GitFailure) {
    super("Nothing to commit: the working tree is clean (no staged changes).", failure)
    this.name = "NothingToCommitError"
  }
}

/**
 * `git pull` hit a content conflict because the remote advanced and the
 * histories diverged. The in-progress merge was aborted (no stuck MERGE_HEAD,
 * the pending local commit is intact), so the repo is RECOVERABLE: reconcile
 * manually or retry. Deterministic auto-reconciliation is a future enhancement
 * (v2); abort-and-report is the accepted v1 floor. `aborted` records whether the
 * automatic abort succeeded so the message never overclaims a clean recovery.
 */
export class DivergedHistoryError extends GitError {
  constructor(
    dir: string,
    failure: GitFailure,
    readonly aborted: boolean,
  ) {
    super(
      `git pull in ${dir}: the remote advanced and histories diverged (merge conflict). ` +
        (aborted
          ? "The merge was aborted — no stuck state remains and your pending commit is intact. "
          : "WARNING: the merge could not be aborted automatically; resolve the unmerged state manually. ") +
        "Reconcile manually or retry; automatic reconciliation is a future enhancement.",
      failure,
    )
    this.name = "DivergedHistoryError"
  }
}

/**
 * Invoke git with an exact arg array (never a shell string), cwd set to the
 * repo directory. Throws GitError on non-zero exit; spawn failures reject
 * from `run` itself.
 */
async function git(
  dir: string,
  args: string[],
  run?: RunFn,
): Promise<{ stdout: string; stderr: string }> {
  const exec = run ?? realRun
  const result = await exec("git", args, { cwd: dir })
  if (result.code !== 0) {
    const failure: GitFailure = { args, ...result }
    const detail = failure.stderr.trim() || failure.stdout.trim() || "(no output)"
    throw new GitError(
      `git ${args.join(" ")} failed in ${dir} (exit ${failure.code}): ${detail}`,
      failure,
    )
  }
  return { stdout: result.stdout, stderr: result.stderr }
}

/** Initialize a repo. Uses git's configured default branch; never assumes a name. */
export async function gitInit(dir: string, run?: RunFn): Promise<void> {
  await git(dir, ["init"], run)
}

/**
 * Clone `url` into `dir`. The target may not exist yet, so git runs from the
 * target's parent directory (which must exist) with the target as an argument.
 * A missing parent is reported clearly instead of a misleading spawn ENOENT.
 */
export async function gitClone(url: string, dir: string, run?: RunFn): Promise<void> {
  const parent = dirname(dir)
  if (!existsSync(parent)) {
    throw new Error(
      `git clone target's parent directory does not exist: ${parent} (create it first, then retry)`,
    )
  }
  await git(parent, ["clone", url, dir], run)
}

/** Fetch all refs from origin (used by init adoption to learn remote history). */
export async function gitFetch(dir: string, run?: RunFn): Promise<void> {
  await git(dir, ["fetch", "origin"], run)
}

/**
 * Mixed reset to `ref`: moves HEAD + index, NEVER touches working-tree files.
 * Init uses it to adopt remote history into an existing dir without losing
 * local content.
 */
export async function gitResetMixed(dir: string, ref: string, run?: RunFn): Promise<void> {
  await git(dir, ["reset", "--mixed", ref], run)
}

/** Rename the CURRENT branch to `name` (works on an unborn branch too). */
export async function gitRenameBranch(dir: string, name: string, run?: RunFn): Promise<void> {
  await git(dir, ["branch", "-m", name], run)
}

/** Track `upstream` (e.g. origin/main) on the current branch. */
export async function gitSetUpstream(dir: string, upstream: string, run?: RunFn): Promise<void> {
  await git(dir, ["branch", `--set-upstream-to=${upstream}`], run)
}

/**
 * Tracked files MISSING from the working tree (`ls-files --deleted -z`,
 * NUL-separated so unusual names survive). Init uses this after a mixed-reset
 * adoption to restore remote files the local dir never had.
 */
export async function gitListDeleted(dir: string, run?: RunFn): Promise<string[]> {
  const { stdout } = await git(dir, ["ls-files", "--deleted", "-z"], run)
  return stdout.split("\0").filter((l) => l !== "")
}

/** Restore exactly the given paths from the index; other files are untouched. */
export async function gitCheckoutPaths(dir: string, paths: string[], run?: RunFn): Promise<void> {
  if (paths.length === 0) return
  await git(dir, ["checkout", "--", ...paths], run)
}

/** Stage exactly the given paths. `--` keeps path-like flags from being parsed as options. */
export async function gitAdd(dir: string, paths: string[], run?: RunFn): Promise<void> {
  if (paths.length === 0) {
    throw new Error("gitAdd: no paths given — nothing would be staged")
  }
  await git(dir, ["add", "--", ...paths], run)
}

/**
 * Commit staged changes with the given message (passed via -m, never a shell).
 * A clean working tree rejects with NothingToCommitError; other failures stay
 * GitError.
 */
export async function gitCommit(dir: string, msg: string, run?: RunFn): Promise<void> {
  try {
    await git(dir, ["commit", "-m", msg], run)
  } catch (err) {
    // git reports the clean-tree case on stdout ("nothing to commit, working
    // tree clean", exit 1); check both streams. The untracked-files variant
    // ("nothing added to commit ...") does not match and stays a GitError.
    if (
      err instanceof GitError &&
      /nothing to commit/i.test(`${err.failure.stderr}\n${err.failure.stdout}`)
    ) {
      throw new NothingToCommitError(err.failure)
    }
    throw err
  }
}

/**
 * Push the CURRENT branch to origin and set its upstream, regardless of the
 * branch's name (`HEAD` pushes whatever is checked out).
 */
export async function gitPush(dir: string, run?: RunFn): Promise<void> {
  await git(dir, ["push", "-u", "origin", "HEAD"], run)
}

/**
 * True when HEAD is UNBORN (no commits yet): `rev-parse --verify HEAD` exits
 * non-zero. A fresh init or a clone of an empty remote has nothing to pull.
 */
export async function gitHeadUnborn(dir: string, run?: RunFn): Promise<boolean> {
  const exec = run ?? realRun
  const r = await exec("git", ["rev-parse", "--verify", "HEAD"], { cwd: dir })
  return r.code !== 0
}

/** True when the current branch has an upstream tracking branch (`@{u}` resolves). */
export async function gitHasUpstream(dir: string, run?: RunFn): Promise<boolean> {
  const exec = run ?? realRun
  const r = await exec("git", ["rev-parse", "--abbrev-ref", "@{u}"], { cwd: dir })
  return r.code === 0
}

/** Abort an in-progress merge, restoring the pre-merge HEAD + working tree. */
export async function gitMergeAbort(dir: string, run?: RunFn): Promise<void> {
  await git(dir, ["merge", "--abort"], run)
}

/**
 * True when a merge left unmerged entries: MERGE_HEAD resolves OR the
 * unmerged-path filter (`--diff-filter=U`) lists files. This is the authoritative
 * signal that a pull failed INTO a conflict (vs. a pre-merge refusal or a
 * transport failure, which leave no unmerged state).
 */
async function hasUnmergedState(dir: string, run?: RunFn): Promise<boolean> {
  const exec = run ?? realRun
  const mh = await exec("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: dir })
  if (mh.code === 0) return true
  const u = await exec("git", ["diff", "--name-only", "--diff-filter=U"], { cwd: dir })
  return u.code === 0 && u.stdout.trim() !== ""
}

/**
 * Pull the configured upstream into the current branch.
 *
 * First-sync states with genuinely NOTHING to pull are no-ops, not failures:
 * an unborn HEAD (fresh init / clone of an empty remote) or no upstream tracking
 * branch (a local repo that only later got a remote). `git push -u` establishes
 * tracking, after which pulls work normally. An empty-remote pull signature
 * ("no such ref was fetched") is likewise tolerated. Real pull failures
 * (transport/auth, a dirty-tree refusal, divergence) are NEVER swallowed.
 *
 * A merge conflict is aborted (Fix 3) so no stuck MERGE_HEAD remains, then
 * surfaced as an actionable DivergedHistoryError; the pending commit is intact.
 */
export async function gitPull(dir: string, run?: RunFn): Promise<void> {
  if (await gitHeadUnborn(dir, run)) return
  if (!(await gitHasUpstream(dir, run))) return
  try {
    await git(dir, ["pull"], run)
  } catch (err) {
    if (err instanceof GitError) {
      // Born HEAD + tracking config, but the remote has no ref to merge yet.
      if (/no such ref was fetched/i.test(err.failure.stderr)) return
      // A conflict left unmerged entries: abort so the repo is recoverable,
      // then report divergence actionably (never silent, never stuck).
      if (await hasUnmergedState(dir, run)) {
        let aborted = true
        try {
          await gitMergeAbort(dir, run)
        } catch {
          aborted = false
        }
        throw new DivergedHistoryError(dir, err.failure, aborted)
      }
    }
    throw err
  }
}

/**
 * Porcelain status text with only the trailing newline stripped — leading XY
 * spaces are preserved (" M f" stays " M f"). Empty string means a clean tree.
 */
export async function gitStatus(dir: string, run?: RunFn): Promise<string> {
  const { stdout } = await git(dir, ["status", "--porcelain"], run)
  return stdout.replace(/\n$/, "")
}

/** Set the origin remote URL: `remote add` when absent, `remote set-url` when present. */
export async function gitSetRemote(dir: string, url: string, run?: RunFn): Promise<void> {
  const exists = await gitHasRemote(dir, run)
  const args = exists
    ? ["remote", "set-url", "origin", url]
    : ["remote", "add", "origin", url]
  await git(dir, args, run)
}

/** Whether a remote named "origin" is configured. */
export async function gitHasRemote(dir: string, run?: RunFn): Promise<boolean> {
  const { stdout } = await git(dir, ["remote"], run)
  return stdout.split(/\r?\n/).some((name) => name.trim() === "origin")
}
