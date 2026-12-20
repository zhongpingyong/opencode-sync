import { test, expect } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { run } from "../../src/core/exec"
test("run returns code 0 and stdout for a real command", async () => {
  const r = await run("git", ["--version"])
  expect(r.code).toBe(0)
  expect(r.stdout).toContain("git version")
})
test("run reports non-zero exit without throwing", async () => {
  const r = await run("git", ["definitely-not-a-subcommand"])
  expect(r.code).not.toBe(0)
})
test("run rejects with a clear message when the binary is missing", async () => {
  const missing = "ocsync-no-such-binary-7f3a9"
  const err = await run(missing, []).then(
    () => undefined,
    (e: unknown) => e as Error,
  )
  expect(err).toBeInstanceOf(Error)
  // Actionable: names the command and says execution failed (not a silent non-zero).
  expect(err!.message).toContain(`Failed to execute "${missing}"`)
  expect(err!.cause).toBeDefined()
})
test("run honors opts.cwd", async () => {
  // A fresh temp dir is not a git repo; the test cwd (this repo) is.
  // If opts.cwd were ignored, both runs would execute in the repo and match.
  const dir = await mkdtemp(join(tmpdir(), "ocsync-exec-test-"))
  try {
    const inRepo = await run("git", ["rev-parse", "--is-inside-work-tree"], { cwd: process.cwd() })
    expect(inRepo.code).toBe(0)
    expect(inRepo.stdout.trim()).toBe("true")
    const inTemp = await run("git", ["rev-parse", "--is-inside-work-tree"], { cwd: dir })
    expect(inTemp.code).not.toBe(0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
