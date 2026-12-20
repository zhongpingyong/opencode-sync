import { test, expect } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import {
  CliError,
  ImportParseError,
  SessionAlreadyExistsError,
  deleteSession,
  exportSession,
  importSession,
  listSessions,
} from "../../src/core/cli"
import type { RunFn, SessionInfo } from "../../src/core/types"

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

const DIR = "/home/tester/project"
const fixtureText = readFileSync(path.join(import.meta.dir, "..", "fixtures", "session-simple.json"), "utf8")
const fixture = JSON.parse(fixtureText) as { info: { id: string; title: string }; messages: unknown[] }

const listRows = [
  {
    id: "ses_aaa111",
    title: "First session",
    updated: 1700000002000,
    created: 1700000000000,
    projectId: "proj_1",
    directory: DIR,
  },
  {
    id: "ses_bbb222",
    title: "Second session",
    updated: 1700000003000,
    created: 1700000001000,
    projectId: "proj_1",
    directory: DIR,
  },
]

test("listSessions runs `session list --format json` with cwd=directory and maps rows", async () => {
  const { run, calls } = fakeRun(ok(JSON.stringify(listRows)))
  const sessions = await listSessions(DIR, run)
  expect(calls.length).toBe(1)
  expect(calls[0].cmd).toBe("opencode")
  expect(calls[0].args).toEqual(["session", "list", "--format", "json"])
  // list is project-scoped: the CLI must run inside the project directory.
  expect(calls[0].opts).toEqual({ cwd: DIR })
  const expected: SessionInfo[] = listRows.map((r) => ({
    id: r.id,
    title: r.title,
    updated: r.updated,
    created: r.created,
    projectId: r.projectId,
    directory: r.directory,
  }))
  expect(sessions).toEqual(expected)
})

test("listSessions returns [] for a project with no sessions", async () => {
  const { run } = fakeRun(ok("[]"))
  expect(await listSessions(DIR, run)).toEqual([])
})

test("listSessions rejects with a readable CliError on non-zero exit", async () => {
  const { run } = fakeRun({ code: 1, stdout: "", stderr: "boom: cannot list" })
  const err = await rejection(listSessions(DIR, run))
  expect(err).toBeInstanceOf(CliError)
  expect(err.message).toContain("session list")
  expect(err.message).toContain("boom: cannot list")
})

test("listSessions rejects readably when stdout is not JSON", async () => {
  const { run } = fakeRun(ok("this is not json"))
  const err = await rejection(listSessions(DIR, run))
  expect(err.message).toMatch(/parse/i)
  expect(err.message).toContain("session list")
})

test("listSessions rejects readably when stdout is not an array", async () => {
  const { run } = fakeRun(ok('{"id":"ses_aaa111"}'))
  const err = await rejection(listSessions(DIR, run))
  expect(err.message).toMatch(/array/i)
})

test("listSessions rejects readably when a row is missing required fields", async () => {
  const { run } = fakeRun(
    ok(JSON.stringify([{ id: "ses_aaa111", title: "no timestamps", projectId: "proj_1", directory: DIR }])),
  )
  const err = await rejection(listSessions(DIR, run))
  expect(err.message).toContain("updated")
})

test("exportSession runs `session export <id>` and parses {info,messages}", async () => {
  const { run, calls } = fakeRun(ok(fixtureText))
  const bundle = await exportSession(fixture.info.id, run)
  expect(calls.length).toBe(1)
  expect(calls[0].args).toEqual(["session", "export", fixture.info.id])
  expect(calls[0].opts?.cwd).toBeUndefined()
  expect(bundle.info.id).toBe(fixture.info.id)
  expect(bundle.info.title).toBe(fixture.info.title)
  expect(bundle.messages.length).toBe(fixture.messages.length)
})

test("exportSession adds --sanitize when requested", async () => {
  const { run, calls } = fakeRun(ok(fixtureText))
  await exportSession(fixture.info.id, run, true)
  expect(calls[0].args).toEqual(["session", "export", fixture.info.id, "--sanitize"])
})

test("exportSession rejects with a readable CliError on non-zero exit", async () => {
  const { run } = fakeRun({ code: 1, stdout: "", stderr: "Session not found: ses_missing" })
  const err = await rejection(exportSession("ses_missing", run))
  expect(err).toBeInstanceOf(CliError)
  expect(err.message).toContain("Session not found: ses_missing")
})

test("exportSession rejects readably when the bundle shape is wrong", async () => {
  const { run } = fakeRun(ok('{"info":{"id":"ses_x","title":"t"}}'))
  const err = await rejection(exportSession("ses_x", run))
  expect(err.message).toContain("messages")
})

// Regression: the duplicate signal is import-only STDERR. User-controlled text
// in list/export stdout (titles, message text) must never be mistaken for it.
test("listSessions succeeds when a session title contains 'Session already exists'", async () => {
  const rows = [{ ...listRows[0], title: "Session already exists" }]
  const { run } = fakeRun(ok(JSON.stringify(rows)))
  const sessions = await listSessions(DIR, run)
  expect(sessions.length).toBe(1)
  expect(sessions[0].title).toBe("Session already exists")
})

test("exportSession succeeds when title/message text contains 'Session already exists'", async () => {
  const bundle = {
    info: { id: fixture.info.id, title: "Session already exists" },
    messages: [{ id: "msg_1", type: "user", text: "Session already exists" }],
  }
  const { run } = fakeRun(ok(JSON.stringify(bundle)))
  const result = await exportSession(fixture.info.id, run)
  expect(result.info.title).toBe("Session already exists")
  expect(result.messages.length).toBe(1)
})

test("importSession runs `session import <file> --directory <dir>` and returns the new id", async () => {
  const file = "/tmp/bundle.json"
  const { run, calls } = fakeRun(ok("Imported session: ses_new123abc\n"))
  const result = await importSession(file, DIR, run)
  expect(calls.length).toBe(1)
  expect(calls[0].args).toEqual(["session", "import", file, "--directory", DIR])
  expect(result).toEqual({ id: "ses_new123abc" })
})

test("importSession rejects with SessionAlreadyExistsError when content already exists", async () => {
  const { run } = fakeRun({ code: 1, stdout: "", stderr: "Error: Session already exists" })
  const err = await rejection(importSession("/tmp/bundle.json", DIR, run))
  expect(err).toBeInstanceOf(SessionAlreadyExistsError)
  expect(err).toBeInstanceOf(CliError)
  expect(err.message).toMatch(/already exists/i)
})

// VERIFIED real behavior (opencode-cli v2.6.6, one-time scratch import): a
// duplicate import exits 0 with empty stdout and "Session already exists" on
// stderr — it must still surface as the typed duplicate error, not success.
test("importSession treats exit-0 'Session already exists' on stderr as the duplicate error", async () => {
  const { run } = fakeRun({ code: 0, stdout: "", stderr: "Session already exists\r\n" })
  const err = await rejection(importSession("/tmp/bundle.json", DIR, run))
  expect(err).toBeInstanceOf(SessionAlreadyExistsError)
})

test("importSession rejects with a readable CliError on other failures", async () => {
  const { run } = fakeRun({ code: 2, stdout: "", stderr: "no such file: /tmp/bundle.json" })
  const err = await rejection(importSession("/tmp/bundle.json", DIR, run))
  expect(err).toBeInstanceOf(CliError)
  expect(err).not.toBeInstanceOf(SessionAlreadyExistsError)
  expect(err.message).toContain("no such file")
})

test("importSession rejects readably when success output contains no session id", async () => {
  const { run } = fakeRun(ok("Done.\n"))
  const err = await rejection(importSession("/tmp/bundle.json", DIR, run))
  // Never silently lose a conversation: an unparseable success must be loud,
  // and typed so Task 8 can distinguish it from a failed command.
  expect(err).toBeInstanceOf(ImportParseError)
  expect(err.message).toMatch(/id/i)
  expect(err.message).toContain("Done.")
  expect((err as ImportParseError).stdout).toBe("Done.\n")
})

test("deleteSession runs `session delete <id>`", async () => {
  const { run, calls } = fakeRun(ok(""))
  const result = await deleteSession("ses_aaa111", run)
  expect(result).toBeUndefined()
  expect(calls.length).toBe(1)
  expect(calls[0].args).toEqual(["session", "delete", "ses_aaa111"])
})

test("deleteSession rejects with a readable CliError on non-zero exit", async () => {
  const { run } = fakeRun({ code: 1, stdout: "", stderr: "Session not found: ses_missing" })
  const err = await rejection(deleteSession("ses_missing", run))
  expect(err).toBeInstanceOf(CliError)
  expect(err.message).toContain("Session not found: ses_missing")
})

test("deleteSession accepts the verified 'Session <id> deleted' success line", async () => {
  const { run } = fakeRun(ok("Session ses_aaa111 deleted\r\n"))
  expect(await deleteSession("ses_aaa111", run)).toBeUndefined()
})

test("deleteSession rejects when the success line names a different session", async () => {
  const { run } = fakeRun(ok("Session ses_other999 deleted\r\n"))
  const err = await rejection(deleteSession("ses_aaa111", run))
  expect(err).toBeInstanceOf(CliError)
  expect(err.message).toContain("ses_other999")
})

test("deleteSession ignores unrelated stdout text (no duplicate misclassification)", async () => {
  const { run } = fakeRun(ok("Session already exists\n"))
  expect(await deleteSession("ses_aaa111", run)).toBeUndefined()
})
