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
 */
export async function gitClone(url: string, dir: string, run?: RunFn): Promise<void> {
  await git(dirname(dir), ["clone", url, dir], run)
}

/** Stage exactly the given paths. `--` keeps path-like flags from being parsed as options. */
export async function gitAdd(dir: string, paths: string[], run?: RunFn): Promise<void> {
  if (paths.length === 0) {
    throw new Error("gitAdd: no paths given — nothing would be staged")
  }
  await git(dir, ["add", "--", ...paths], run)
}

/** Commit staged changes with the given message (passed via -m, never a shell). */
export async function gitCommit(dir: string, msg: string, run?: RunFn): Promise<void> {
  await git(dir, ["commit", "-m", msg], run)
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

/** Porcelain status text, trimmed; the empty string means a clean work tree. */
export async function gitStatus(dir: string, run?: RunFn): Promise<string> {
  const { stdout } = await git(dir, ["status", "--porcelain"], run)
  return stdout.trim()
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