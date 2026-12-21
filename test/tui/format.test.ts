import { test, expect, describe } from "bun:test"
import {
  buildSessionOptions,
  fileModeLabel,
  formatSyncReport,
  formatUpdated,
  isEmptyReport,
  nextFileMode,
  projectLabel,
  rpcErrorMessage,
  shortId,
  unmappedSkips,
} from "../../src/tui/format"
import type { SessionInfo, SyncReport } from "../../src/core/types"

/**
 * Headless unit tests for the pure TUI formatting/selection helpers. No Solid
 * or TUI runtime is loaded: format.ts imports only core types (erased).
 */

function sess(over: Partial<SessionInfo> & { id: string }): SessionInfo {
  return {
    title: `Title ${over.id}`,
    updated: 1000,
    created: 500,
    projectId: "proj_a",
    directory: "/proj/alpha",
    ...over,
  }
}

function report(over: Partial<SyncReport> = {}): SyncReport {
  return { pushed: [], pulled: [], skipped: [], errors: [], ...over }
}

describe("formatUpdated", () => {
  test("epoch ms -> YYYY-MM-DD HH:mm in local time, zero-padded", () => {
    // Construct from LOCAL components so the assertion is timezone-independent.
    expect(formatUpdated(new Date(2024, 0, 5, 9, 7).getTime())).toBe("2024-01-05 09:07")
    expect(formatUpdated(new Date(2024, 11, 31, 23, 59).getTime())).toBe("2024-12-31 23:59")
    expect(formatUpdated(new Date(2025, 8, 1, 0, 0).getTime())).toBe("2025-09-01 00:00")
  })
  test("always matches the YYYY-MM-DD HH:mm shape", () => {
    expect(formatUpdated(Date.now())).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  })
})

describe("projectLabel", () => {
  test("last component of a posix path", () => {
    expect(projectLabel("/a/b/proj")).toBe("proj")
  })
  test("last component of a windows path", () => {
    expect(projectLabel("C:\\Users\\x\\proj")).toBe("proj")
  })
  test("tolerates trailing separators (both kinds, repeated)", () => {
    expect(projectLabel("/a/b/proj/")).toBe("proj")
    expect(projectLabel("C:\\x\\proj\\")).toBe("proj")
    expect(projectLabel("/a/b/proj///")).toBe("proj")
  })
  test("mixed separators", () => {
    expect(projectLabel("C:/x\\proj")).toBe("proj")
  })
  test("no separator -> the whole string", () => {
    expect(projectLabel("proj")).toBe("proj")
  })
  test("degenerate inputs fall back to the original directory", () => {
    expect(projectLabel("")).toBe("")
    expect(projectLabel("/")).toBe("/")
    expect(projectLabel("///")).toBe("///")
  })
})

describe("buildSessionOptions", () => {
  test("newest first; value=id; footer=directory; description=updated · project", () => {
    const sessions = [
      sess({ id: "ses_old", updated: 1000, title: "Alpha", directory: "/proj/alpha" }),
      sess({ id: "ses_new", updated: 3000, title: "Beta", directory: "/proj/beta" }),
      sess({ id: "ses_mid", updated: 2000, title: "Gamma", directory: "/proj/gamma" }),
    ]
    const opts = buildSessionOptions(sessions)
    expect(opts.map((o) => o.value)).toEqual(["ses_new", "ses_mid", "ses_old"])
    expect(opts[0]).toEqual({
      title: "Beta",
      value: "ses_new",
      description: `${formatUpdated(3000)} · beta`,
      footer: "/proj/beta",
    })
  })
  test("blank/whitespace title -> (untitled)", () => {
    const opts = buildSessionOptions([
      sess({ id: "a", title: "" }),
      sess({ id: "b", title: "   " }),
    ])
    expect(opts.every((o) => o.title === "(untitled)")).toBe(true)
  })
  test("updated tie -> title localeCompare, then id", () => {
    const byTitle = buildSessionOptions([
      sess({ id: "z", updated: 5, title: "beta" }),
      sess({ id: "a", updated: 5, title: "alpha" }),
    ])
    expect(byTitle.map((o) => o.value)).toEqual(["a", "z"])
    const byId = buildSessionOptions([
      sess({ id: "b", updated: 5, title: "same" }),
      sess({ id: "a", updated: 5, title: "same" }),
    ])
    expect(byId.map((o) => o.value)).toEqual(["a", "b"])
  })
  test("updated tie uses the DISPLAY title: blank and literal '(untitled)' tie-break by id", () => {
    // Both rows render "(untitled)"; the raw "" must not sort before the
    // literal title — equal display titles fall through to the id tie-break.
    const opts = buildSessionOptions([
      sess({ id: "z", updated: 5, title: "" }),
      sess({ id: "a", updated: 5, title: "(untitled)" }),
    ])
    expect(opts.map((o) => o.value)).toEqual(["a", "z"])
  })
  test("does not mutate the input array", () => {
    const sessions = [sess({ id: "x", updated: 1 }), sess({ id: "y", updated: 9 })]
    const before = sessions.map((s) => s.id)
    buildSessionOptions(sessions)
    expect(sessions.map((s) => s.id)).toEqual(before)
  })
  test("empty list -> empty options", () => {
    expect(buildSessionOptions([])).toEqual([])
  })
})

describe("shortId", () => {
  test("ids <= 20 chars are unchanged", () => {
    expect(shortId("abc")).toBe("abc")
    expect(shortId("x".repeat(20))).toBe("x".repeat(20))
  })
  test("ids > 20 chars -> first 17 + ellipsis", () => {
    expect(shortId("x".repeat(21))).toBe("x".repeat(17) + "…")
    expect(shortId("ses_0123456789abcdefghij")).toBe("ses_0123456789abc…")
  })
})

describe("isEmptyReport", () => {
  test("all arrays empty -> true", () => {
    expect(isEmptyReport(report())).toBe(true)
  })
  test("any non-empty array -> false", () => {
    expect(isEmptyReport(report({ pushed: ["a"] }))).toBe(false)
    expect(isEmptyReport(report({ pulled: ["a"] }))).toBe(false)
    expect(isEmptyReport(report({ skipped: [{ id: "a", reason: "r" }] }))).toBe(false)
    expect(isEmptyReport(report({ errors: [{ id: "a", error: "e" }] }))).toBe(false)
  })
})

describe("formatSyncReport", () => {
  test("clean run -> success, counts only, title reflects kind", () => {
    const t = formatSyncReport("Push", report({ pushed: ["a", "b"] }))
    expect(t.title).toBe("Push complete")
    expect(t.variant).toBe("success")
    expect(t.message).toBe("2 pushed, 0 pulled, 0 skipped, 0 errors")
    expect(formatSyncReport("Pull", report()).title).toBe("Pull complete")
  })
  test("skips surfaced with reason; warning variant", () => {
    const t = formatSyncReport(
      "Pull",
      report({ skipped: [{ id: "s1", reason: "unmapped-project" }] }),
    )
    expect(t.variant).toBe("warning")
    expect(t.message).toContain("1 skipped")
    expect(t.message).toContain("skipped s1: unmapped-project")
  })
  test("errors surfaced with detail; error variant", () => {
    const t = formatSyncReport("Push", report({ errors: [{ id: "e1", error: "boom" }] }))
    expect(t.variant).toBe("error")
    expect(t.message).toContain("1 errors")
    expect(t.message).toContain("error e1: boom")
  })
  test("variant precedence: errors outrank skips", () => {
    const t = formatSyncReport(
      "Pull",
      report({
        skipped: [{ id: "s", reason: "r" }],
        errors: [{ id: "e", error: "x" }],
      }),
    )
    expect(t.variant).toBe("error")
  })
  test("more than 3 skips/errors -> first 3 details + '…and N more'", () => {
    const skipped = Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, reason: "r" }))
    const t = formatSyncReport("Pull", report({ skipped }))
    expect(t.message).toContain("…and 2 more skipped")
    const errors = Array.from({ length: 4 }, (_, i) => ({ id: `e${i}`, error: "x" }))
    const te = formatSyncReport("Push", report({ errors }))
    expect(te.message).toContain("…and 1 more error")
  })
  test("detail text longer than 80 chars is truncated with ellipsis", () => {
    const long = "y".repeat(100)
    const t = formatSyncReport("Push", report({ errors: [{ id: "e", error: long }] }))
    expect(t.message).toContain("error e: " + "y".repeat(79) + "…")
    expect(t.message).not.toContain("y".repeat(80))
  })
  test("message is a single line (no newlines)", () => {
    const t = formatSyncReport(
      "Pull",
      report({ skipped: [{ id: "s", reason: "r" }], errors: [{ id: "e", error: "x" }] }),
    )
    expect(t.message).not.toContain("\n")
  })
})

describe("nextFileMode / fileModeLabel", () => {
  test("full cycle undefined -> session -> directory -> undefined", () => {
    expect(nextFileMode(undefined)).toBe("session")
    expect(nextFileMode("session")).toBe("directory")
    expect(nextFileMode("directory")).toBeUndefined()
  })
  test("labels: undefined -> repo default, else the mode", () => {
    expect(fileModeLabel(undefined)).toBe("repo default")
    expect(fileModeLabel("session")).toBe("session")
    expect(fileModeLabel("directory")).toBe("directory")
  })
})

describe("rpcErrorMessage", () => {
  test("Error instance -> its message", () => {
    expect(rpcErrorMessage(new Error("kaboom"))).toBe("kaboom")
  })
  test("thrown plain {type,message} object -> message", () => {
    expect(rpcErrorMessage({ type: "sync_error", message: "readable failure" })).toBe(
      "readable failure",
    )
  })
  test("plain object with empty/non-string message -> String(err)", () => {
    expect(rpcErrorMessage({ message: "" })).toBe("[object Object]")
    expect(rpcErrorMessage({ message: 42 })).toBe("[object Object]")
    expect(rpcErrorMessage({ foo: 1 })).toBe("[object Object]")
  })
  test("primitives -> String(err)", () => {
    expect(rpcErrorMessage("plain string")).toBe("plain string")
    expect(rpcErrorMessage(null)).toBe("null")
    expect(rpcErrorMessage(undefined)).toBe("undefined")
    expect(rpcErrorMessage(42)).toBe("42")
  })
})

describe("unmappedSkips", () => {
  test("parses enriched reason into projectKey", () => {
    const out = unmappedSkips(report({ skipped: [{ id: "s1", reason: "unmapped-project:proj_a" }] }))
    expect(out).toEqual([{ id: "s1", projectKey: "proj_a" }])
  })
  test("bare reason kept keyless", () => {
    const out = unmappedSkips(report({ skipped: [{ id: "s1", reason: "unmapped-project" }] }))
    expect(out).toEqual([{ id: "s1", projectKey: undefined }])
  })
  test("dedups by projectKey across different sessions", () => {
    const out = unmappedSkips(
      report({
        skipped: [
          { id: "s1", reason: "unmapped-project:proj_a" },
          { id: "s2", reason: "unmapped-project:proj_a" },
          { id: "s3", reason: "unmapped-project:proj_b" },
        ],
      }),
    )
    expect(out).toEqual([
      { id: "s1", projectKey: "proj_a" },
      { id: "s3", projectKey: "proj_b" },
    ])
  })
  test("keyless skips dedup by id (same id once, distinct ids kept)", () => {
    const out = unmappedSkips(
      report({
        skipped: [
          { id: "s1", reason: "unmapped-project" },
          { id: "s1", reason: "unmapped-project" },
          { id: "s2", reason: "unmapped-project" },
        ],
      }),
    )
    expect(out).toEqual([
      { id: "s1", projectKey: undefined },
      { id: "s2", projectKey: undefined },
    ])
  })
  test("enriched with an empty key is treated as keyless", () => {
    const out = unmappedSkips(report({ skipped: [{ id: "s1", reason: "unmapped-project:" }] }))
    expect(out).toEqual([{ id: "s1", projectKey: undefined }])
  })
  test("ignores non-unmapped reasons; mixes enriched + bare", () => {
    const out = unmappedSkips(
      report({
        skipped: [
          { id: "a", reason: "running" },
          { id: "b", reason: "unmapped-project:proj_x" },
          { id: "c", reason: "live-conflict" },
          { id: "d", reason: "unmapped-project" },
        ],
      }),
    )
    expect(out).toEqual([
      { id: "b", projectKey: "proj_x" },
      { id: "d", projectKey: undefined },
    ])
  })
  test("no skips -> empty", () => {
    expect(unmappedSkips(report())).toEqual([])
  })
})
