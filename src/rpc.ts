/**
 * RPC contract for the opencode-sync plugin (id `opencode-sync`).
 *
 * The TUI (Task 10) calls these methods over HTTP RPC
 * (`POST /api/rpc/opencode-sync/<method>`); the server part
 * (`src/server/index.ts`) registers handlers wiring the Task 8 engine to
 * `ctx.session` + the core modules.
 *
 * Schemas are plain JSON Schema (`Rpc.PortableValueSchema`), verified against
 * the installed `@opencode/plugin@2.6.6` / `@opencode/schema` `Rpc.define`.
 * Every method declares a shared `sync_error` so handlers can return readable,
 * structured failures instead of crashing the server.
 */
import { Rpc } from "@opencode/plugin"

/** No-argument input: an empty, closed object. */
const EMPTY_INPUT = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const

/** A session row as surfaced to the TUI (mirrors core `SessionInfo`). */
const SESSION_INFO = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    updated: { type: "number" },
    created: { type: "number" },
    projectId: { type: "string" },
    directory: { type: "string" },
    parentID: { type: "string" },
  },
  required: ["id", "title", "updated", "created", "projectId", "directory"],
  additionalProperties: false,
} as const

/** Engine `SyncReport`: pushed/pulled ids plus per-id skipped reasons/errors. */
const SYNC_REPORT = {
  type: "object",
  properties: {
    pushed: { type: "array", items: { type: "string" } },
    pulled: { type: "array", items: { type: "string" } },
    skipped: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, reason: { type: "string" } },
        required: ["id", "reason"],
        additionalProperties: false,
      },
    },
    errors: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, error: { type: "string" } },
        required: ["id", "error"],
        additionalProperties: false,
      },
    },
  },
  required: ["pushed", "pulled", "skipped", "errors"],
  additionalProperties: false,
} as const

/** Shared, readable failure payload returned via `context.error("sync_error", …)`. */
const SYNC_ERROR = {
  type: "object",
  properties: { message: { type: "string" } },
  required: ["message"],
  additionalProperties: false,
} as const

const ERRORS = { sync_error: SYNC_ERROR } as const

export const SyncRpc = Rpc.define({
  id: "opencode-sync",
  methods: {
    /** Whether the central repo is configured, plus its dir and this machine's id. */
    status: {
      input: EMPTY_INPUT,
      output: {
        type: "object",
        properties: {
          configured: { type: "boolean" },
          repoDir: { type: "string" },
          machineId: { type: "string" },
        },
        required: ["configured", "repoDir", "machineId"],
        additionalProperties: false,
      },
      errors: ERRORS,
    },
    /** Create/clone the central repo, set remote, write config + machineId. */
    init: {
      input: {
        type: "object",
        properties: {
          repoUrl: { type: "string" },
          repoDir: { type: "string" },
          sanitize: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          repoDir: { type: "string" },
          machineId: { type: "string" },
          message: { type: "string" },
          warnings: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "repoDir", "machineId", "message", "warnings"],
        additionalProperties: false,
      },
      errors: ERRORS,
    },
    /** Top-level sessions of the current location directory. */
    listSessions: {
      input: EMPTY_INPUT,
      output: {
        type: "object",
        properties: {
          sessions: { type: "array", items: SESSION_INFO },
        },
        required: ["sessions"],
        additionalProperties: false,
      },
      errors: ERRORS,
    },
    /** Push the selected session trees (+ generated files) to the central repo. */
    push: {
      input: {
        type: "object",
        properties: {
          sessionIds: { type: "array", items: { type: "string" } },
          fileMode: { type: "string", enum: ["session", "directory"] },
        },
        required: ["sessionIds"],
        additionalProperties: false,
      },
      output: SYNC_REPORT,
      errors: ERRORS,
    },
    /** Pull incoming sessions/files from the central repo (all, or selected). */
    pull: {
      input: {
        type: "object",
        properties: {
          sessionIds: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
      output: SYNC_REPORT,
      errors: ERRORS,
    },
    /** Map a project key to this machine's directory for it. */
    mapProject: {
      input: {
        type: "object",
        properties: {
          projectKey: { type: "string", minLength: 1 },
          directory: { type: "string", minLength: 1 },
        },
        required: ["projectKey", "directory"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
      errors: ERRORS,
    },
  },
  events: {},
})

export type SyncRpcDefinition = typeof SyncRpc
