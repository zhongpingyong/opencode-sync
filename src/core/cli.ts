import { run as realRun } from "./exec"
import { opencodeCliPath } from "./paths"
import type { ExportBundle, RunFn, SessionInfo } from "./types"

/** Machine-readable details of a failed CLI call, attached to every CliError. */
export type CliFailure = {
  args: string[]
  code: number
  stdout: string
  stderr: string
}

/** A non-zero opencode CLI exit: readable message plus the raw failure details. */
export class CliError extends Error {
  constructor(
    message: string,
    readonly failure: CliFailure,
  ) {
    super(message)
    this.name = "CliError"
  }
}

/**
 * Import refused because the bundle's session id or message ids already exist
 * locally (verified v2.6.6: exit 0, "Session already exists" on stderr). This
 * is a no-op, not data loss; callers (pull) can catch this type to skip.
 */
export class SessionAlreadyExistsError extends CliError {
  constructor(failure: CliFailure) {
    super(
      "Session already exists locally: import dedups on ids (the bundle's session id or its " +
        "message ids already exist), so it is not imported twice.",
      failure,
    )
    this.name = "SessionAlreadyExistsError"
  }
}

/**
 * `session import` exited 0 but its stdout carried no parseable session id.
 * The import may have succeeded; the raw output is preserved so callers can
 * recover. Distinct type so Task 8 can tell it apart from a failed command.
 */
export class ImportParseError extends Error {
  constructor(readonly stdout: string) {
    super(
      `opencode session import reported success but no session id was found in its output ` +
        `(expected "Imported session: ses_..."). Output: ${snippet(stdout)}`,
    )
    this.name = "ImportParseError"
  }
}

/**
 * Success line of `session import`, VERIFIED against opencode-cli v2.6.6 with
 * a real scratch import: `Imported session: ses_...`. The id is the bundle's
 * own info.id, preserved by the CLI (not a freshly derived id).
 */
const IMPORT_ID = /Imported session:\s*(ses_[0-9A-Za-z]+)/

/**
 * VERIFIED duplicate signal (v2.6.6): `session import` of a bundle whose
 * session id or message ids already exist locally exits 0 with empty stdout
 * and prints `Session already exists` to STDERR. Import-only: list/export
 * stdout carries user-controlled titles/text and must never be scanned.
 */
function isAlreadyExists(stderr: string): boolean {
  return /session already exists/i.test(stderr)
}

function failureMessage(failure: CliFailure): string {
  const detail = failure.stderr.trim() || failure.stdout.trim() || "(no output)"
  return `opencode ${failure.args.join(" ")} failed (exit ${failure.code}): ${detail}`
}

function snippet(text: string): string {
  const trimmed = text.trim()
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed || "(empty)"
}

/**
 * Invoke the CLI with an exact arg array (never a shell string). Throws
 * CliError on non-zero exit; spawn failures reject from `run` itself.
 * Returns both streams: import needs stderr for its duplicate signal.
 * The real binary is resolved lazily and only when actually executing, so
 * injected fakes never require a CLI install on the host running the tests.
 */
async function cli(
  args: string[],
  run?: RunFn,
  cwd?: string,
): Promise<{ stdout: string; stderr: string }> {
  const cmd = run ? "opencode" : opencodeCliPath()
  const exec = run ?? realRun
  const result = await exec(cmd, args, cwd === undefined ? undefined : { cwd })
  if (result.code !== 0) {
    const failure: CliFailure = { args, ...result }
    throw new CliError(failureMessage(failure), failure)
  }
  return { stdout: result.stdout, stderr: result.stderr }
}

function parseJson(stdout: string, args: string[]): unknown {
  try {
    return JSON.parse(stdout)
  } catch (err) {
    throw new Error(
      `Failed to parse opencode ${args.join(" ")} output as JSON: ${snippet(stdout)}`,
      { cause: err },
    )
  }
}

/**
 * List the project's top-level sessions. `session list` is project-scoped: it
 * reports sessions of the project at the process cwd, so the CLI must run with
 * cwd set to the project directory.
 */
export async function listSessions(directory: string, run?: RunFn): Promise<SessionInfo[]> {
  const args = ["session", "list", "--format", "json"]
  const { stdout } = await cli(args, run, directory)
  const rows = parseJson(stdout, args)
  if (!Array.isArray(rows)) {
    throw new Error(`opencode session list output must be a JSON array, got: ${snippet(stdout)}`)
  }
  return rows.map((row: unknown, i: number) => {
    if (typeof row !== "object" || row === null) {
      throw new Error(`opencode session list row ${i}: expected an object, got: ${snippet(String(row))}`)
    }
    const { id, title, updated, created, projectId, directory: dir } = row as Record<string, unknown>
    if (
      typeof id !== "string" ||
      typeof title !== "string" ||
      typeof projectId !== "string" ||
      typeof dir !== "string"
    ) {
      throw new Error(`opencode session list row ${i}: id/title/projectId/directory must be strings`)
    }
    if (typeof updated !== "number" || typeof created !== "number") {
      throw new Error(`opencode session list row ${i}: updated/created must be epoch-ms numbers`)
    }
    return { id, title, updated, created, projectId, directory: dir }
  })
}

/** Export one session as an {info,messages} bundle; optionally sanitized. */
export async function exportSession(
  id: string,
  run?: RunFn,
  sanitize?: boolean,
): Promise<ExportBundle> {
  const args = ["session", "export", id]
  if (sanitize) args.push("--sanitize")
  const { stdout } = await cli(args, run)
  const bundle = parseJson(stdout, args)
  if (typeof bundle !== "object" || bundle === null) {
    throw new Error(`opencode session export ${id}: expected a JSON object, got: ${snippet(stdout)}`)
  }
  const { info, messages } = bundle as { info?: unknown; messages?: unknown }
  if (
    typeof info !== "object" ||
    info === null ||
    typeof (info as Record<string, unknown>).id !== "string" ||
    typeof (info as Record<string, unknown>).title !== "string"
  ) {
    throw new Error(`opencode session export ${id}: output "info" must contain string id and title`)
  }
  if (!Array.isArray(messages)) {
    throw new Error(`opencode session export ${id}: output "messages" must be an array`)
  }
  return bundle as ExportBundle
}

/**
 * Import a bundle into `directory`. Returns the id parsed from the CLI's
 * success line (v2.6.6 preserves the bundle's info.id). A bundle whose session
 * id or message ids already exist locally rejects with SessionAlreadyExistsError.
 */
export async function importSession(
  file: string,
  directory: string,
  run?: RunFn,
): Promise<{ id: string }> {
  const args = ["session", "import", file, "--directory", directory]
  let stdout: string
  let stderr: string
  try {
    ;({ stdout, stderr } = await cli(args, run))
  } catch (err) {
    // Defensive: a non-zero exit carrying the duplicate signal on stderr.
    if (err instanceof CliError && isAlreadyExists(err.failure.stderr)) {
      throw new SessionAlreadyExistsError(err.failure)
    }
    throw err
  }
  // Verified duplicate: exit 0, empty stdout, signal on stderr. Check before
  // parsing so a duplicate can never pass for success.
  if (isAlreadyExists(stderr)) {
    throw new SessionAlreadyExistsError({ args, code: 0, stdout, stderr })
  }
  const match = IMPORT_ID.exec(stdout)
  if (!match) {
    // The import may have succeeded but we cannot identify the session: fail
    // loudly with the raw output rather than silently losing the conversation.
    throw new ImportParseError(stdout)
  }
  return { id: match[1] }
}

/**
 * Delete a session. NOTE: the CLI deletes the session AND its child sessions;
 * preserving the session tree across machines is Task 8's concern — this
 * wrapper only invokes the CLI.
 */
export async function deleteSession(id: string, run?: RunFn): Promise<void> {
  const args = ["session", "delete", id]
  const { stdout, stderr } = await cli(args, run)
  // Verified success line: `Session <id> deleted`. Exit 0 suffices — never
  // fail on its absence — but when present it must name THIS session.
  const deleted = /Session\s+(\S+)\s+deleted/.exec(stdout)
  if (deleted && deleted[1] !== id) {
    throw new CliError(
      `opencode session delete ${id}: CLI reported a different session deleted (${deleted[1]})`,
      { args, code: 0, stdout, stderr },
    )
  }
}
