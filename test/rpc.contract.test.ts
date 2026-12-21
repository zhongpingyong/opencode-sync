import { test, expect, describe } from "bun:test"
import { SyncRpc } from "../src/rpc"
import type { SyncRpcClient } from "../src/tui/plugin"

/**
 * Contract shape for the opencode-sync RPC surface (Task 9). The TUI (Task 10)
 * depends on these method names and schema shapes; this locks the contract.
 */
const METHODS = ["status", "init", "listSessions", "push", "pull", "mapProject"] as const

/**
 * Compile-time drift guard (Task 11): the TUI's typed SyncRpcClient mirror must
 * cover EXACTLY the contract's method names. tsc fails if either side drifts.
 */
type Assert<T extends true> = T
type _ClientKeysMatchContract = Assert<
  keyof SyncRpcClient extends keyof (typeof SyncRpc)["methods"]
    ? keyof (typeof SyncRpc)["methods"] extends keyof SyncRpcClient
      ? true
      : false
    : false
>

describe("SyncRpc contract", () => {
  test("id is the namespaced opencode-sync (never generic /sync)", () => {
    expect(SyncRpc.id).toBe("opencode-sync")
  })

  test("declares exactly the six expected methods", () => {
    expect(Object.keys(SyncRpc.methods).sort()).toEqual([...METHODS].sort())
  })

  test("events is an empty object (no events in v1)", () => {
    expect(SyncRpc.events).toEqual({})
  })

  for (const name of METHODS) {
    describe(`method ${name}`, () => {
      const method = (SyncRpc.methods as Record<string, any>)[name]

      test("has an input JSON schema (closed object)", () => {
        expect(method).toBeDefined()
        expect(method.input).toBeDefined()
        expect(method.input.type).toBe("object")
        expect(method.input.additionalProperties).toBe(false)
      })

      test("has an output JSON schema (closed object)", () => {
        expect(method.output).toBeDefined()
        expect(method.output.type).toBe("object")
        expect(method.output.additionalProperties).toBe(false)
      })

      test("declares the shared readable sync_error", () => {
        expect(method.errors).toBeDefined()
        expect(method.errors.sync_error).toBeDefined()
        expect(method.errors.sync_error.type).toBe("object")
      })
    })
  }

  test("no-arg inputs (status, listSessions) are empty closed objects", () => {
    for (const name of ["status", "listSessions"] as const) {
      const input = (SyncRpc.methods as Record<string, any>)[name].input
      expect(input.properties).toEqual({})
      expect(input.required ?? []).toEqual([])
    }
  })

  test("push requires sessionIds; fileMode is the session|directory enum", () => {
    const input = (SyncRpc.methods as Record<string, any>).push.input
    expect(input.required).toContain("sessionIds")
    expect(input.properties.sessionIds.type).toBe("array")
    expect(input.properties.fileMode.enum).toEqual(["session", "directory"])
  })

  test("pull sessionIds is optional", () => {
    const input = (SyncRpc.methods as Record<string, any>).pull.input
    expect(input.required ?? []).not.toContain("sessionIds")
  })

  test("mapProject requires projectKey and directory", () => {
    const input = (SyncRpc.methods as Record<string, any>).mapProject.input
    expect(input.required).toEqual(expect.arrayContaining(["projectKey", "directory"]))
  })

  test("mapProject projectKey/directory reject empty strings (minLength 1)", () => {
    const input = (SyncRpc.methods as Record<string, any>).mapProject.input
    expect(input.properties.projectKey.minLength).toBe(1)
    expect(input.properties.directory.minLength).toBe(1)
  })

  test("listSessions output is { sessions: SessionInfo[] } with required row fields", () => {
    const output = (SyncRpc.methods as Record<string, any>).listSessions.output
    expect(output.required).toContain("sessions")
    const row = output.properties.sessions.items
    expect(row.required).toEqual(
      expect.arrayContaining(["id", "title", "updated", "created", "projectId", "directory"]),
    )
  })

  test("push/pull output is the SyncReport shape", () => {
    for (const name of ["push", "pull"] as const) {
      const output = (SyncRpc.methods as Record<string, any>)[name].output
      expect(output.required).toEqual(expect.arrayContaining(["pushed", "pulled", "skipped", "errors"]))
    }
  })

  test("status output is { configured, repoDir, machineId }", () => {
    const output = (SyncRpc.methods as Record<string, any>).status.output
    expect(output.required).toEqual(expect.arrayContaining(["configured", "repoDir", "machineId"]))
    expect(output.properties.configured.type).toBe("boolean")
  })

  test("init input accepts optional sanitize; output carries machineId + warnings", () => {
    const method = (SyncRpc.methods as Record<string, any>).init
    expect(method.input.properties.sanitize.type).toBe("boolean")
    expect(method.input.required ?? []).not.toContain("sanitize")
    expect(method.output.required).toEqual(
      expect.arrayContaining(["ok", "repoDir", "machineId", "message", "warnings"]),
    )
    expect(method.output.properties.warnings.type).toBe("array")
    expect(method.output.properties.warnings.items.type).toBe("string")
  })
})
