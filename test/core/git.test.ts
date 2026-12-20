import { test, expect, afterEach } from "bun:test"
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { run } from "../../src/core/exec"
import {
  GitError,
  NothingToCommitError,
  gitAdd,
  gitClone,
  gitCommit,
  gitHasRemote,
  gitInit,
  gitPull,
  gitPush,
  gitSetRemote,
  gitStatus,
} from "../../src/core/git"
import type { RunFn } from "../../src/core/types"

type Call = { cmd: string; args: string[]; opts?: { cwd?: string } }
type Result = { code: number; stdout: string; stderr: string }

const ok = (stdout: string): Result => ({ code: 0, stdout, stderr: "" })

/** Fake run: records every (cmd, args, opts) and replays canned results in order. */
function fakeRun(...results: Result[]) {
  const calls: Call[] = []
  let i = 0
  const run: RunFn = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts })
    const result = results[Math.min(i, results.length - 1)]
    i += 1
    return result
  }
  return { run, calls }
}

/** Capture a rejection instead of throwing, for instanceof/message assertions. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (err) {
    return err as Error
  }
  throw new Error("expected the promise to reject, but it resolved")
}

/** Real temp dirs, all cleaned up after each test. No network anywhere. */
const created: string[] = []
async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `ocsync-git-${label}-`))
  created.push(dir)
  return dir
}
afterEach(async () => {
  while (created.length > 0) {
    const dir = created.pop()!
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

/** A local BARE repo acting as the remote (a plain path, no file:// needed). */
async function bareRemote(): Promise<string> {
  const dir = await tempDir("bare")
  const r = await run("git", ["init", "--bare"], { cwd: dir })
  expect(r.code).toBe(0)
  return dir
}

/**
 * Point the bare repo's HEAD at the branch we actually pushed, so `git clone`
 * checks out a working tree regardless of either side's default branch name
 * (a real host like GitHub does this for us).
 */
async function alignBareHead(bare: string, source: string): Promise<void> {
  const branch = (await run("git", ["symbolic-ref", "--short", "HEAD"], { cwd: source })).stdout.trim()
  const r = await run("git", ["symbolic-ref", "HEAD", `refs/heads/${branch}`], { cwd: bare })
  expect(r.code).toBe(0)
}

async function currentBranch(dir: string): Promise<string> {
  return (await run("git", ["symbolic-ref", "--short", "HEAD"], { cwd: dir })).stdout.trim()
}

async function commitFile(dir: string, name: string, content: string, msg: string): Promise<void> {
  await writeFile(join(dir, name), content, "utf8")
  await gitAdd(dir, [name])
  await gitCommit(dir, msg)
}

test("init + add + commit produces a commit; status clean afterwards; log subject matches", async () => {
  const dir = await tempDir("work")
  await gitInit(dir)
  expect(await gitHasRemote(dir)).toBe(false)
  await writeFile(join(dir, "hello.txt"), "hello sync", "utf8")
  // Dirty before the commit: porcelain reports the untracked file.
  expect(await gitStatus(dir)).toContain("hello.txt")
  await gitAdd(dir, ["hello.txt"])
  await gitCommit(dir, "first commit")
  expect(await gitStatus(dir)).toBe("")
  const log = await run("git", ["log", "-1", "--format=%s"], { cwd: dir })
  expect(log.code).toBe(0)
  expect(log.stdout.trim()).toBe("first commit")
})

test("gitSetRemote adds origin when absent and switches to set-url when present", async () => {
  const dir = await tempDir("work")
  await gitInit(dir)
  const url1 = await bareRemote()
  const url2 = await bareRemote()
  await gitSetRemote(dir, url1)
  expect(await gitHasRemote(dir)).toBe(true)
  expect((await run("git", ["remote", "get-url", "origin"], { cwd: dir })).stdout.trim()).toBe(url1)
  await gitSetRemote(dir, url2)
  expect((await run("git", ["remote", "get-url", "origin"], { cwd: dir })).stdout.trim()).toBe(url2)
})

test("setRemote + push to the bare remote, then clone sees the committed file", async () => {
  const dir = await tempDir("work")
  await gitInit(dir)
  await commitFile(dir, "hello.txt", "hello sync", "first commit")
  const bare = await bareRemote()
  await gitSetRemote(dir, bare)
  await gitPush(dir)
  await alignBareHead(bare, dir)
  const cloneDir = await tempDir("clone")
  await gitClone(bare, cloneDir)
  expect(await readFile(join(cloneDir, "hello.txt"), "utf8")).toBe("hello sync")
  // Pushed the CURRENT branch, whatever its name: the clone lands on it.
  expect(await currentBranch(cloneDir)).toBe(await currentBranch(dir))
})

test("pull in the clone brings a NEW commit made and pushed in the first dir", async () => {
  const dir = await tempDir("work")
  await gitInit(dir)
  await commitFile(dir, "hello.txt", "hello sync", "first commit")
  const bare = await bareRemote()
  await gitSetRemote(dir, bare)
  await gitPush(dir)
  await alignBareHead(bare, dir)
  const cloneDir = await tempDir("clone")
  await gitClone(bare, cloneDir)
  await commitFile(dir, "second.txt", "second payload", "second commit")
  await gitPush(dir)
  await gitPull(cloneDir)
  expect(await readFile(join(cloneDir, "second.txt"), "utf8")).toBe("second payload")
  const log = await run("git", ["log", "-1", "--format=%s"], { cwd: cloneDir })
  expect(log.code).toBe(0)
  expect(log.stdout.trim()).toBe("second commit")
})

test("push in a repo with NO remote rejects with a readable GitError including stderr", async () => {
  const dir = await tempDir("work")
  await gitInit(dir)
  await commitFile(dir, "hello.txt", "hello sync", "first commit")
  const err = await gitPush(dir).then(
    () => undefined,
    (e: unknown) => e as GitError,
  )
  expect(err).toBeInstanceOf(GitError)
  expect(err!.message).toContain("git push")
  expect(err!.message).toContain("failed")
  expect(err!.failure.stderr.length).toBeGreaterThan(0)
  // The raw stderr detail is part of the human-readable message.
  expect(err!.message).toContain(err!.failure.stderr.trim())
})

test("gitStatus preserves the leading XY space of a modified tracked file", async () => {
  const dir = await tempDir("work")
  await gitInit(dir)
  await commitFile(dir, "hello.txt", "hello sync", "first commit")
  await writeFile(join(dir, "hello.txt"), "changed", "utf8")
  // Porcelain XY for an unstaged modification is " M" — the leading space
  // must survive; only the trailing newline is stripped.
  expect(await gitStatus(dir)).toBe(" M hello.txt")
})

test("gitCommit in a clean repo rejects with NothingToCommitError (still a GitError)", async () => {
  const dir = await tempDir("work")
  await gitInit(dir)
  await commitFile(dir, "hello.txt", "hello sync", "first commit")
  const err = await rejection(gitCommit(dir, "empty commit"))
  expect(err).toBeInstanceOf(NothingToCommitError)
  expect(err).toBeInstanceOf(GitError)
  expect(err.message.toLowerCase()).toContain("nothing to commit")
})

test("gitAdd passes the exact arg array and cwd to the injected run", async () => {
  const { run: fake, calls } = fakeRun(ok(""))
  const dir = "/repos/project"
  await gitAdd(dir, ["a.txt", "sub/b.txt"], fake)
  expect(calls.length).toBe(1)
  expect(calls[0].cmd).toBe("git")
  expect(calls[0].args).toEqual(["add", "--", "a.txt", "sub/b.txt"])
  expect(calls[0].opts).toEqual({ cwd: dir })
})

test("gitAdd with empty paths rejects loudly without invoking git", async () => {
  const { run: fake, calls } = fakeRun(ok(""))
  const err = await rejection(gitAdd("/repos/project", [], fake))
  expect(err.message).toContain("no paths")
  expect(calls.length).toBe(0)
})
