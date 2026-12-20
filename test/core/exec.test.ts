import { test, expect } from "bun:test"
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
  await expect(run(missing, [])).rejects.toThrow(missing)
})
test("run passes cwd through to the child process", async () => {
  const r = await run("git", ["rev-parse", "--is-inside-work-tree"], { cwd: process.cwd() })
  expect(r.code).toBe(0)
  expect(r.stdout.trim()).toBe("true")
})