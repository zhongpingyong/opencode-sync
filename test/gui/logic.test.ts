import { test, expect, describe } from "bun:test"
import {
  buildInitInput,
  buildSessionRows,
  decodeRpcResponse,
  describeSyncReport,
  extractRpcOutput,
  fileModeDescription,
  fileModeLabel,
  formatUpdated,
  groupUnmapped,
  isEmptyReport,
  keylessUnmappedLine,
  mergeUnmappedProjects,
  nextFileMode,
  parseCommandInput,
  projectLabel,
  resolveOutcome,
  rpcErrorMessage,
  shortId,
  truncate,
  unmappedPromptLine,
  unmappedSkips,
} from "../../gui/logic"
import type { SessionInfo, SyncReport as GuiSyncReport, Translate } from "../../gui/logic"
import { readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * Headless unit tests for the pure helpers behind the Desktop GUI shell.
 * No Desktop/rune runtime is loaded: gui/logic.ts has no imports, and the
 * GUI folder stays self-contained for the host plugin loader.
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

function report(over: Partial<GuiSyncReport> = {}): GuiSyncReport {
  return { pushed: [], pulled: [], skipped: [], errors: [], ...over }
}

/**
 * Catalog-backed translators mirroring the host I18n contract for en/zh:
 * flat key lookup, `{{name}}` substitution, and numeric `count` plurals
 * (`key.one` / `key.other`). Catalogs are the single source of wording.
 */
function loadCatalog(name: "en" | "zh"): Record<string, string> {
  const path = join(import.meta.dir, "../../gui/locales", `${name}.json`)
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, string>
}

const enCatalog = loadCatalog("en")
const zhCatalog = loadCatalog("zh")

function tOf(catalog: Record<string, string>): Translate {
  return (key, args) => {
    const plural =
      typeof args?.count === "number"
        ? catalog[`${key}.${args.count === 1 ? "one" : "other"}`]
        : undefined
    const template = plural ?? catalog[key] ?? key
    return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(args?.[name] ?? ""))
  }
}

const tEn = tOf(enCatalog)
const tZh = tOf(zhCatalog)

describe("formatUpdated", () => {
  test("epoch ms -> YYYY-MM-DD HH:mm in local time, zero-padded", () => {
    expect(formatUpdated(new Date(2024, 0, 5, 9, 7).getTime())).toBe("2024-01-05 09:07")
    expect(formatUpdated(new Date(2024, 11, 31, 23, 59).getTime())).toBe("2024-12-31 23:59")
    expect(formatUpdated(new Date(2025, 8, 1, 0, 0).getTime())).toBe("2025-09-01 00:00")
  })
})

describe("projectLabel", () => {
  test("posix and windows last components", () => {
    expect(projectLabel("/a/b/proj")).toBe("proj")
    expect(projectLabel("C:\\Users\\x\\proj")).toBe("proj")
    expect(projectLabel("C:/x\\proj")).toBe("proj")
    expect(projectLabel("proj")).toBe("proj")
  })
  test("tolerates trailing separators", () => {
    expect(projectLabel("/a/b/proj/")).toBe("proj")
    expect(projectLabel("C:\\x\\proj\\")).toBe("proj")
    expect(projectLabel("/a/b/proj///")).toBe("proj")
  })
  test("degenerate inputs fall back to the original directory", () => {
    expect(projectLabel("")).toBe("")
    expect(projectLabel("/")).toBe("/")
    expect(projectLabel("///")).toBe("///")
    expect(projectLabel("\\")).toBe("\\")
  })
})

describe("shortId / truncate", () => {
  test("shortId keeps ids up to 20 chars and shortens longer ones to 17 + ellipsis", () => {
    expect(shortId("ses_1")).toBe("ses_1")
    expect(shortId("a".repeat(20))).toBe("a".repeat(20))
    expect(shortId("a".repeat(21))).toBe(`${"a".repeat(17)}…`)
    expect(shortId("a".repeat(17) + "…")).toBe("a".repeat(17) + "…")
  })
  test("truncate keeps at most max characters", () => {
    expect(truncate("abc", 0)).toBe("")
    expect(truncate("abc", -5)).toBe("")
    expect(truncate("abc", 3)).toBe("abc")
    expect(truncate("abcd", 3)).toBe("ab…")
    expect(truncate("x".repeat(200), 80)).toHaveLength(80)
  })
})

describe("buildSessionRows", () => {
  test("newest first; title/description/help fields", () => {
    const rows = buildSessionRows([
      sess({ id: "ses_old", updated: 1000, title: "Alpha", directory: "/proj/alpha" }),
      sess({ id: "ses_new", updated: 3000, title: "Beta", directory: "C:\\work\\beta" }),
      sess({ id: "ses_mid", updated: 2000, title: "Gamma", directory: "/proj/gamma/" }),
    ], tEn)
    expect(rows.map((r) => r.id)).toEqual(["ses_new", "ses_mid", "ses_old"])
    expect(rows[0]).toEqual({
      id: "ses_new",
      title: "Beta",
      description: `${formatUpdated(3000)} · beta`,
      help: "C:\\work\\beta",
      updated: 3000,
      directory: "C:\\work\\beta",
    })
    expect(rows[1].description).toContain("· gamma")
  })
  test("blank or whitespace-only titles become (untitled)", () => {
    const rows = buildSessionRows([
      sess({ id: "a", title: "", updated: 2 }),
      sess({ id: "b", title: "   ", updated: 1 }),
    ], tEn)
    expect(rows.map((r) => r.title)).toEqual(["(untitled)", "(untitled)"])
  })
  test("updated tie -> title localeCompare, then id", () => {
    const same = buildSessionRows([
      sess({ id: "z", updated: 5, title: "beta" }),
      sess({ id: "a", updated: 5, title: "alpha" }),
    ], tEn)
    expect(same.map((r) => r.id)).toEqual(["a", "z"])
    const sameTitle = buildSessionRows([
      sess({ id: "b", updated: 5, title: "same" }),
      sess({ id: "a", updated: 5, title: "same" }),
    ], tEn)
    expect(sameTitle.map((r) => r.id)).toEqual(["a", "b"])
  })
  test("empty input -> empty list", () => {
    expect(buildSessionRows([], tEn)).toEqual([])
  })
})

describe("isEmptyReport", () => {
  test("true only when every bucket is empty", () => {
    expect(isEmptyReport(report())).toBe(true)
    expect(isEmptyReport(report({ pushed: ["a"] }))).toBe(false)
    expect(isEmptyReport(report({ pulled: ["a"] }))).toBe(false)
    expect(isEmptyReport(report({ skipped: [{ id: "a", reason: "r" }] }))).toBe(false)
    expect(isEmptyReport(report({ errors: [{ id: "a", error: "e" }] }))).toBe(false)
  })
})

describe("file mode cycle", () => {
  test("undefined -> session -> directory -> undefined", () => {
    const first = nextFileMode(undefined)
    expect(first).toBe("session")
    const second = nextFileMode(first)
    expect(second).toBe("directory")
    expect(nextFileMode(second)).toBeUndefined()
  })
  test("labels and descriptions", () => {
    expect(fileModeLabel(undefined, tEn)).toBe("repo default")
    expect(fileModeLabel("session", tEn)).toBe("session")
    expect(fileModeLabel("directory", tEn)).toBe("directory")
    expect(fileModeDescription(undefined, tEn)).toContain("repo default")
    expect(fileModeDescription(undefined, tEn)).toContain("Push now collects files: repo default")
    expect(fileModeDescription(undefined, tEn)).toContain("configured default")
    expect(fileModeDescription("session", tEn)).toBe("Push now collects files: session.")
    expect(fileModeDescription("directory", tEn)).toBe("Push now collects files: directory.")
  })
})

describe("parseCommandInput", () => {
  test("only a trimmed, case-insensitive 'init' opens the init form", () => {
    expect(parseCommandInput(undefined)).toBe("sync")
    expect(parseCommandInput("")).toBe("sync")
    expect(parseCommandInput("   ")).toBe("sync")
    expect(parseCommandInput("init")).toBe("init")
    expect(parseCommandInput("  INIT  ")).toBe("init")
    expect(parseCommandInput("Init")).toBe("init")
    expect(parseCommandInput("init now")).toBe("sync")
    expect(parseCommandInput("status")).toBe("sync")
  })
})

describe("buildInitInput", () => {
  test("trims fields and omits empty ones", () => {
    expect(buildInitInput("  https://github.com/me/repo.git ", " /tmp/sync ", true)).toEqual({
      repoUrl: "https://github.com/me/repo.git",
      repoDir: "/tmp/sync",
      sanitize: true,
    })
  })
  test("sanitize is sent only when true", () => {
    expect(buildInitInput("", "", false)).toEqual({})
    expect(buildInitInput("   ", "  ", false)).toEqual({})
    expect(buildInitInput("  ", "", true)).toEqual({ sanitize: true })
    expect(buildInitInput("git@github.com:me/r.git", "", false)).toEqual({
      repoUrl: "git@github.com:me/r.git",
    })
  })
})

describe("describeSyncReport", () => {
  test("clean push -> success tone with zero counts", () => {
    const out = describeSyncReport("Push", report(), tEn)
    expect(out.tone).toBe("success")
    expect(out.toastTone).toBe("success")
    expect(out.title).toBe("Push complete")
    expect(out.lines).toEqual(["0 pushed, 0 pulled, 0 skipped, 0 errors"])
    expect(out.toastMessage).toBe("0 pushed, 0 pulled, 0 skipped, 0 errors")
  })
  test("clean pull keeps the plain success even when selectedOnly and empty", () => {
    const out = describeSyncReport("Pull", report({ pulled: ["a"] }), tEn, { selectedOnly: true })
    expect(out.tone).toBe("success")
    expect(out.title).toBe("Pull complete")
    expect(out.lines[0]).toBe("0 pushed, 1 pulled, 0 skipped, 0 errors")
  })
  test("selected-only pull with an empty report explains nothing matched", () => {
    const out = describeSyncReport("Pull", report(), tEn, { selectedOnly: true })
    expect(out.tone).toBe("info")
    expect(out.toastTone).toBe("info")
    expect(out.toastTitle).toBe("opencode-sync")
    expect(out.title).toBe("Pull complete")
    expect(out.lines).toEqual([
      "No incoming updates matched the selected conversation (it may not be in the central repo yet).",
    ])
    expect(out.toastMessage).toBe(out.lines[0])
  })
  test("skipped items -> warning tone with counts and inline/toast details", () => {
    const out = describeSyncReport(
      "Pull",
      report({ pulled: ["a"], skipped: [{ id: "ses_1", reason: "unmapped-project:p1" }] }),
      tEn, { selectedOnly: true },
    )
    expect(out.tone).toBe("warning")
    expect(out.toastTone).toBe("warning")
    expect(out.lines).toEqual([
      "0 pushed, 1 pulled, 1 skipped, 0 errors",
      "Skipped ses_1: unmapped-project:p1",
    ])
    expect(out.toastMessage).toBe(
      "0 pushed, 1 pulled, 1 skipped, 0 errors; skipped ses_1: unmapped-project:p1",
    )
  })
  test("errors win the tone over skipped and appear in inline lines and toast", () => {
    const out = describeSyncReport(
      "Push",
      report({
        pushed: ["a"],
        skipped: [{ id: "s1", reason: "no-messages" }],
        errors: [{ id: "e1", error: "network down" }],
      }), tEn,
    )
    expect(out.tone).toBe("error")
    expect(out.toastTone).toBe("error")
    expect(out.lines).toEqual([
      "1 pushed, 0 pulled, 1 skipped, 1 errors",
      "Skipped s1: no-messages",
      "Error e1: network down",
    ])
    expect(out.toastMessage).toBe(
      "1 pushed, 0 pulled, 1 skipped, 1 errors; skipped s1: no-messages; error e1: network down",
    )
  })
  test("errors only -> error tone", () => {
    const out = describeSyncReport("Push", report({ errors: [{ id: "e1", error: "boom" }] }), tEn)
    expect(out.tone).toBe("error")
    expect(out.lines[1]).toBe("Error e1: boom")
  })
  test("toast keeps at most 3 details per bucket, then a 'more' line", () => {
    const skipped = [1, 2, 3, 4, 5].map((n) => ({ id: `s${n}`, reason: "r" }))
    const errors = [1, 2, 3, 4].map((n) => ({ id: `e${n}`, error: "x" }))
    const out = describeSyncReport("Push", report({ skipped, errors }), tEn)
    expect(out.toastMessage).toBe(
      [
        "0 pushed, 0 pulled, 5 skipped, 4 errors",
        "skipped s1: r",
        "skipped s2: r",
        "skipped s3: r",
        "…and 2 more skipped",
        "error e1: x",
        "error e2: x",
        "error e3: x",
        "…and 1 more error",
      ].join("; "),
    )
  })
  test("toast detail text is truncated to 80 chars, inline detail text to 240", () => {
    const long = "x".repeat(300)
    const out = describeSyncReport("Push", report({ errors: [{ id: "e1", error: long }] }), tEn)
    expect(out.toastMessage.endsWith(`error e1: ${"x".repeat(79)}…`)).toBe(true)
    expect(out.lines[1]).toBe(`Error e1: ${"x".repeat(239)}…`)
  })
  test("inline details over 20 items get a summary tail line", () => {
    const skipped = Array.from({ length: 22 }, (_, i) => ({
      id: `s${String(i).padStart(2, "0")}`,
      reason: "r",
    }))
    const out = describeSyncReport("Push", report({ skipped }), tEn)
    expect(out.lines).toHaveLength(22) // counts + 20 details + tail
    expect(out.lines[out.lines.length - 1]).toBe("…and 2 more skipped/error item(s)")
  })
})

describe("unmappedSkips", () => {
  test("keeps only unmapped-project reasons and parses the project key", () => {
    const skips = unmappedSkips(
      report({
        skipped: [
          { id: "a", reason: "unmapped-project:p1" },
          { id: "b", reason: "no-messages" },
          { id: "c", reason: "unmapped-project" },
          { id: "d", reason: "unmapped-project:" },
          { id: "e", reason: "unmapped-project:p:with:colons" },
        ],
      }),
    )
    expect(skips).toEqual([
      { id: "a", projectKey: "p1" },
      { id: "c", projectKey: undefined },
      { id: "d", projectKey: undefined },
      { id: "e", projectKey: "p:with:colons" },
    ])
  })
  test("dedups the same (id, projectKey) pair but keeps multiple ids per project", () => {
    const skips = unmappedSkips(
      report({
        skipped: [
          { id: "a", reason: "unmapped-project:p1" },
          { id: "a", reason: "unmapped-project:p1" },
          { id: "b", reason: "unmapped-project:p1" },
          { id: "a", reason: "unmapped-project:p2" },
          { id: "a", reason: "unmapped-project" },
          { id: "a", reason: "unmapped-project" },
        ],
      }),
    )
    expect(skips).toEqual([
      { id: "a", projectKey: "p1" },
      { id: "b", projectKey: "p1" },
      { id: "a", projectKey: "p2" },
      { id: "a", projectKey: undefined },
    ])
  })
})

describe("groupUnmapped", () => {
  test("groups keyed skips by project (insertion order) and dedups ids", () => {
    const groups = groupUnmapped([
      { id: "a", projectKey: "p1" },
      { id: "b", projectKey: "p2" },
      { id: "c", projectKey: "p1" },
      { id: "a", projectKey: "p1" },
      { id: "k1", projectKey: undefined },
      { id: "k2", projectKey: undefined },
      { id: "k1", projectKey: undefined },
    ])
    expect(groups.keyless).toEqual(["k1", "k2"])
    expect(groups.projects).toEqual([
      { projectKey: "p1", ids: ["a", "c"] },
      { projectKey: "p2", ids: ["b"] },
    ])
  })
  test("keyless skips use per-id dedup, not projectKey-style (id, key) dedup", () => {
    // Same id with two different project keys, then a keyless occurrence:
    // the keyless bucket has its own seen set.
    const groups = groupUnmapped([
      { id: "a", projectKey: "p1" },
      { id: "a", projectKey: "p2" },
      { id: "a", projectKey: undefined },
      { id: "a", projectKey: undefined },
    ])
    expect(groups.keyless).toEqual(["a"])
    expect(groups.projects).toEqual([
      { projectKey: "p1", ids: ["a"] },
      { projectKey: "p2", ids: ["a"] },
    ])
  })
  test("empty input -> empty groups", () => {
    expect(groupUnmapped([])).toEqual({ keyless: [], projects: [] })
  })
})

describe("mergeUnmappedProjects", () => {
  test("merges by projectKey preserving order and deduping ids", () => {
    const merged = mergeUnmappedProjects(
      [
        { projectKey: "p1", ids: ["a", "b"] },
        { projectKey: "p2", ids: ["c"] },
      ],
      [
        { projectKey: "p2", ids: ["c", "d"] },
        { projectKey: "p3", ids: ["e"] },
        { projectKey: "p1", ids: ["a", "f"] },
      ],
    )
    expect(merged).toEqual([
      { projectKey: "p1", ids: ["a", "b", "f"] },
      { projectKey: "p2", ids: ["c", "d"] },
      { projectKey: "p3", ids: ["e"] },
    ])
  })
  test("does not alias the inputs and handles empty lists", () => {
    const first = [{ projectKey: "p1", ids: ["a"] }]
    const merged = mergeUnmappedProjects(first, [])
    expect(merged).toEqual(first)
    merged[0].ids.push("b")
    expect(first[0].ids).toEqual(["a"])
    expect(mergeUnmappedProjects([], [])).toEqual([])
  })
})

describe("unmapped prompt lines", () => {
  test("keylessUnmappedLine lists the first three short ids and a remainder count", () => {
    expect(keylessUnmappedLine(["ses_1"], tEn)).toBe(
      "Unknown project key for 1 skipped conversation(s) (ses_1); " +
        "add the mapping to sync.config.json (projects) manually, then Pull again.",
    )
    const longId = "ses_" + "z".repeat(40)
    expect(keylessUnmappedLine([longId], tEn)).toContain(`(${shortId(longId)})`)
    const many = ["a", "b", "c", "d", "e"]
    expect(keylessUnmappedLine(many, tEn)).toContain("(a, b, c, +2 more)")
    expect(keylessUnmappedLine(many, tEn)).toContain("for 5 skipped conversation(s)")
  })
  test("unmappedPromptLine names every project key", () => {
    expect(
      unmappedPromptLine([
        { projectKey: "p1", ids: ["a"] },
        { projectKey: "p2", ids: ["b", "c"] },
      ], tEn),
    ).toBe(
      "Project mapping needed: p1, p2 — enter local folder(s) below, then click Map & retry Pull.",
    )
  })
})

describe("extractRpcOutput", () => {
  test("unwraps the { output } RPC HTTP body", () => {
    expect(extractRpcOutput({ output: { configured: true } })).toEqual({ configured: true })
  })
  test("accepts a bare output object", () => {
    expect(extractRpcOutput({ configured: false })).toEqual({ configured: false })
    expect(extractRpcOutput(false)).toBe(false)
  })
  test("null / undefined / null output -> undefined", () => {
    expect(extractRpcOutput(null)).toBeUndefined()
    expect(extractRpcOutput(undefined)).toBeUndefined()
    expect(extractRpcOutput({ output: null })).toBeUndefined()
    expect(extractRpcOutput({ output: undefined })).toBeUndefined()
  })
})

describe("rpcErrorMessage", () => {
  test("server RpcError: prefers data.message", () => {
    expect(
      rpcErrorMessage({
        ok: false,
        status: 400,
        json: {
          _tag: "RpcError",
          type: "sync_error",
          message: "outer message",
          data: { message: "inner detail" },
        },
        text: "",
      }, tEn),
    ).toBe("inner detail")
  })
  test("falls back through json.message, json.error, transport error", () => {
    expect(
      rpcErrorMessage({ ok: false, status: 400, json: { message: "bad input" }, text: "" }, tEn),
    ).toBe("bad input")
    expect(
      rpcErrorMessage({ ok: false, status: 400, json: { error: "json error" }, text: "" }, tEn),
    ).toBe("json error")
    expect(
      rpcErrorMessage({
        ok: false,
        status: 400,
        json: { data: { message: "   " }, message: "  " },
        error: "fetch failed",
        text: "raw body",
      }, tEn),
    ).toBe("fetch failed")
  })
  test("text fallback collapses whitespace and truncates to 300 chars", () => {
    expect(
      rpcErrorMessage({ ok: false, status: 500, json: "not-an-object", text: "  line1\n\n  line2\t" }, tEn),
    ).toBe("line1 line2")
    const msg = rpcErrorMessage({ ok: false, status: 500, text: "x".repeat(400) }, tEn)
    expect(msg).toHaveLength(300)
    expect(msg.endsWith("…")).toBe(true)
  })
  test("status / unreachable fallbacks when nothing else is available", () => {
    expect(rpcErrorMessage({ ok: false, status: 503, text: "  " }, tEn)).toBe(
      "Request failed (HTTP 503)",
    )
    expect(rpcErrorMessage({ ok: false, status: 0, text: "" }, tEn)).toBe(
      "Could not reach the OpenCode server.",
    )
    expect(
      rpcErrorMessage({ ok: false, status: 0, json: { data: { message: "" } }, error: "  " }, tEn),
    ).toBe("Could not reach the OpenCode server.")
  })
})

describe("decodeRpcResponse", () => {
  test("ok + { output } body -> typed value", () => {
    const res = decodeRpcResponse<{ configured: boolean; repoDir: string }>({
      ok: true,
      status: 200,
      json: { output: { configured: true, repoDir: "C:\\repo" } },
      text: "",
    }, tEn)
    expect(res).toEqual({ ok: true, value: { configured: true, repoDir: "C:\\repo" } })
  })
  test("ok + bare body -> typed value", () => {
    expect(
      decodeRpcResponse<{ sessions: [] }>({
        ok: true,
        status: 200,
        json: { sessions: [] },
        text: "",
      }, tEn),
    ).toEqual({ ok: true, value: { sessions: [] } })
  })
  test("ok but empty body -> ok:false with empty-response error", () => {
    for (const json of [undefined, null, { output: null }]) {
      expect(decodeRpcResponse({ ok: true, status: 200, json, text: "" }, tEn)).toEqual({
        ok: false,
        error: "The server returned an empty response.",
      })
    }
  })
  test("failed response surfaces the server message", () => {
    expect(
      decodeRpcResponse({
        ok: false,
        status: 400,
        json: {
          _tag: "RpcError",
          type: "sync_error",
          message: "repository not configured",
          data: { message: "repository not configured" },
        },
        text: "",
      }, tEn),
    ).toEqual({ ok: false, error: "repository not configured" })
  })
  test("transport failure surfaces the error/text", () => {
    expect(decodeRpcResponse({ ok: false, status: 0, text: "", error: "ECONNREFUSED" }, tEn)).toEqual({
      ok: false,
      error: "ECONNREFUSED",
    })
    expect(decodeRpcResponse({ ok: false, status: 502, text: "<html>bad gateway</html>" }, tEn)).toEqual({
      ok: false,
      error: "<html>bad gateway</html>",
    })
  })
})

describe("catalog parity", () => {
  test("en and zh catalogs expose exactly the same keys", () => {
    expect(Object.keys(zhCatalog).sort()).toEqual(Object.keys(enCatalog).sort())
  })
  test("every catalog value is a non-empty string", () => {
    for (const catalog of [enCatalog, zhCatalog]) {
      for (const [key, value] of Object.entries(catalog)) {
        expect(typeof value).toBe("string")
        expect(value.trim()).not.toBe("")
        expect(key).not.toBe("")
      }
    }
  })
})

describe("zh localization", () => {
  test("describeSyncReport titles and counts come from the zh catalog", () => {
    const out = describeSyncReport("Push", report({ errors: [{ id: "e1", error: "x" }] }), tZh)
    expect(out.title).toBe("推送完成")
    expect(out.toastTitle).toBe("推送完成")
    expect(out.lines[0]).toBe("已推送 0，已拉取 0，已跳过 0，错误 1")
    expect(out.lines[1]).toBe("错误 e1：x")
    expect(out.toastMessage).toBe("已推送 0，已拉取 0，已跳过 0，错误 1; 错误 e1：x")
    const pull = describeSyncReport("Pull", report(), tZh, { selectedOnly: true })
    expect(pull.title).toBe("拉取完成")
    expect(pull.lines).toEqual([
      "没有与所选会话匹配的待拉取更新（该会话可能尚未进入中央仓库）。",
    ])
  })
  test("skipped details keep the technical reason code but localize the wrapper", () => {
    const out = describeSyncReport(
      "Pull",
      report({ skipped: [{ id: "s1", reason: "local-newer" }] }),
      tZh,
    )
    expect(out.lines[1]).toBe("已跳过 s1：local-newer")
    expect(out.toastMessage).toContain("已跳过 s1：local-newer")
  })
  test("overflow tails are localized", () => {
    const skipped = [1, 2, 3, 4, 5].map((n) => ({ id: `s${n}`, reason: "r" }))
    const out = describeSyncReport("Push", report({ skipped }), tZh)
    expect(out.toastMessage).toContain("…另有 2 个已跳过")
    const many = Array.from({ length: 22 }, (_, i) => ({ id: `s${i}`, reason: "r" }))
    const inline = describeSyncReport("Push", report({ skipped: many }), tZh)
    expect(inline.lines[inline.lines.length - 1]).toBe("…另有 2 个跳过/错误项")
  })
  test("fileMode label/description are localized; mode names stay literal", () => {
    expect(fileModeLabel(undefined, tZh)).toBe("仓库默认")
    expect(fileModeLabel("session", tZh)).toBe("session")
    expect(fileModeDescription(undefined, tZh)).toContain("仓库默认")
    expect(fileModeDescription(undefined, tZh)).toBe(
      "推送时将收集文件：仓库默认（中央仓库配置的默认值）。",
    )
    expect(fileModeDescription("directory", tZh)).toBe("推送时将收集文件：directory。")
  })
  test("unmapped prompt and keyless lines are localized with placeholders filled", () => {
    const prompt = unmappedPromptLine(
      [
        { projectKey: "p1", ids: ["a"] },
        { projectKey: "p2", ids: ["b", "c"] },
      ],
      tZh,
    )
    expect(prompt).toContain("需要项目映射：p1, p2")
    expect(prompt).toContain("映射并重试拉取")
    const keyless = keylessUnmappedLine(["a", "b", "c", "d", "e"], tZh)
    expect(keyless).toContain("5 个被跳过会话的项目键未知")
    expect(keyless).toContain("（a, b, c，另 +2 个）")
  })
  test("untitled session rows use the zh catalog", () => {
    const rows = buildSessionRows([sess({ id: "a", title: "  " })], tZh)
    expect(rows[0].title).toBe("（无标题）")
  })
  test("rpc fallback messages are localized", () => {
    expect(
      decodeRpcResponse({ ok: true, status: 200, json: undefined, text: "" }, tZh),
    ).toEqual({ ok: false, error: "服务器返回了空响应。" })
    expect(rpcErrorMessage({ ok: false, status: 503, text: "  " }, tZh)).toBe(
      "请求失败（HTTP 503）",
    )
    expect(rpcErrorMessage({ ok: false, status: 0, text: "" }, tZh)).toBe(
      "无法连接 OpenCode 服务器。",
    )
  })
  test("server-provided messages pass through untranslated", () => {
    expect(
      rpcErrorMessage({ ok: false, status: 400, json: { message: "repository not configured" } }, tZh),
    ).toBe("repository not configured")
  })
  test("plural forms resolve via numeric count (en one/other, zh other)", () => {
    expect(tEn("map.projectTitle", { key: "p1", count: 1 })).toBe(
      "Project p1 · 1 conversation skipped",
    )
    expect(tEn("map.projectTitle", { key: "p1", count: 2 })).toBe(
      "Project p1 · 2 conversations skipped",
    )
    expect(tZh("map.projectTitle", { key: "p1", count: 1 })).toBe(
      "项目 p1 · 已跳过 1 个会话",
    )
    expect(tZh("map.projectTitle", { key: "p1", count: 3 })).toBe(
      "项目 p1 · 已跳过 3 个会话",
    )
  })
})

describe("resolveOutcome (locale-neutral stored sources)", () => {
  test("sync source matches describeSyncReport; extra lines append inline only", () => {
    const rep = report({ skipped: [{ id: "s1", reason: "r" }] })
    const source = { tag: "sync" as const, kind: "Push" as const, report: rep, selectedOnly: false }
    const base = resolveOutcome(source, [], tEn)
    expect(base).toEqual(describeSyncReport("Push", rep, tEn))
    const withExtra = resolveOutcome(
      source,
      [{ tag: "message", key: "list.refreshFailed", args: { error: "boom" } }],
      tEn,
    )
    expect(withExtra.lines).toEqual([
      ...base.lines,
      "Conversations list could not refresh: boom",
    ])
    expect(withExtra.toastMessage).toBe(base.toastMessage)
  })
  test("the same stored source re-resolves under a different locale", () => {
    const source = {
      tag: "sync" as const,
      kind: "Push" as const,
      report: report({ skipped: [{ id: "s1", reason: "local-newer" }] }),
      selectedOnly: false,
    }
    const en = resolveOutcome(source, [], tEn)
    const zh = resolveOutcome(source, [], tZh)
    expect(en.title).toBe("Push complete")
    expect(zh.title).toBe("推送完成")
    expect(en.lines[1]).toBe("Skipped s1: local-newer")
    expect(zh.lines[1]).toBe("已跳过 s1：local-newer")
  })
  test("error source localizes the title key and passes the message through", () => {
    const source = { tag: "error" as const, titleKey: "push.failed", message: "network down" }
    const en = resolveOutcome(source, [], tEn)
    expect(en.tone).toBe("error")
    expect(en.title).toBe("Push failed")
    expect(en.toastTitle).toBe("Push failed")
    expect(en.lines).toEqual(["network down"])
    expect(resolveOutcome(source, [], tZh).title).toBe("推送失败")
    expect(resolveOutcome(source, [], tZh).lines).toEqual(["network down"])
  })
  test("initComplete falls back to the ready line, appends warnings, keeps server message", () => {
    const empty = {
      tag: "initComplete" as const,
      message: "",
      warnings: [],
      repoDir: "C:\\repo",
    }
    const en = resolveOutcome(empty, [], tEn)
    expect(en.tone).toBe("success")
    expect(en.title).toBe("Initialization complete")
    expect(en.toastTitle).toBe("opencode-sync initialized")
    expect(en.lines).toEqual(["Central repo ready at C:\\repo."])
    expect(en.toastMessage).toBe("Central repo ready at C:\\repo.")
    const zh = resolveOutcome(empty, [], tZh)
    expect(zh.title).toBe("初始化完成")
    expect(zh.lines[0]).toBe("中央仓库已就绪：C:\\repo。")
    const withMessage = resolveOutcome({ ...empty, message: "done", warnings: ["w1"] }, [], tEn)
    expect(withMessage.lines).toEqual(["done", "w1"])
    expect(withMessage.toastMessage).toBe("done")
    // Warnings alone are lines: the ready fallback only applies when empty.
    const warningsOnly = resolveOutcome({ ...empty, warnings: ["w1"] }, [], tEn)
    expect(warningsOnly.lines).toEqual(["w1"])
  })
  test("initNotComplete fallbacks are localized", () => {
    const source = { tag: "initNotComplete" as const, message: "", warnings: [] }
    const en = resolveOutcome(source, [], tEn)
    expect(en.tone).toBe("warning")
    expect(en.title).toBe("Init did not complete")
    expect(en.lines).toEqual(["The server reported that init did not complete."])
    expect(en.toastMessage).toBe("Initialization did not complete.")
    const zh = resolveOutcome(source, [], tZh)
    expect(zh.title).toBe("初始化未完成")
    expect(zh.lines).toEqual(["服务器报告初始化未完成。"])
    expect(zh.toastMessage).toBe("初始化未完成。")
    const withMessage = resolveOutcome({ ...source, message: "disk full" }, [], tZh)
    expect(withMessage.lines).toEqual(["disk full"])
    expect(withMessage.toastMessage).toBe("disk full")
  })
  test("keyless extra lines resolve with the current translator", () => {
    const source = {
      tag: "sync" as const,
      kind: "Pull" as const,
      report: report({ skipped: [{ id: "a", reason: "unmapped-project" }] }),
      selectedOnly: true,
    }
    const extra = [{ tag: "keyless" as const, ids: ["a", "b"] }]
    const en = resolveOutcome(source, extra, tEn)
    expect(en.lines[en.lines.length - 1]).toBe(keylessUnmappedLine(["a", "b"], tEn))
    const zh = resolveOutcome(source, extra, tZh)
    expect(zh.lines[zh.lines.length - 1]).toBe(keylessUnmappedLine(["a", "b"], tZh))
    expect(zh.lines[zh.lines.length - 1]).toContain("2 个被跳过会话的项目键未知")
  })
})
