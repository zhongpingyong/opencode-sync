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

/** Pull the configured upstream into the current branch. */
export async function gitPull(dir: string, run?: RunFn): Promise<void> {
  await git(dir, ["pull"], run)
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
