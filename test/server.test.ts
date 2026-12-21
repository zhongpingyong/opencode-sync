import { test, expect, describe, afterEach } from "bun:test"
import { mkdtemp, rm, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import plugin, {
  mapSession,
  listTopLevel,
  sessionTree,
  isRunning,
  liveUpdated,
} from "../src/server/index"
import { SyncRpc } from "../src/rpc"

/**
 * Headless wiring tests: a fake `ctx` (session/storage/location/rpc) exercises
 * the ctx.session mapping, running/idle logic, tree walk, pagination and the
 * registered handlers — no real CLI import/delete, no live server.
 */

type Row = {
  id: string
  parentID?: string
  projectID: string
  title?: string
  location: { directory: string }
  time: { created: number; updated: number; busy?: number; idle?: number }
}

function row(id: string, over: Partial<Row> = {}): Row {
  return {
    id,
    projectID: "proj_a",
    title: `Title ${id}`,
    location: { directory: "/proj" },
    time: { created: 1000, updated: 2000 },
    ...over,
  }
}

/** Minimal fake ctx; `list` pages via an optional cursor over a fixed row set. */
function fakeCtx(opts: {
  rows?: Row[]
  pageSize?: number
  directory?: string
  getThrows?: Set<string>
}) {
  const rows = opts.rows ?? []
  const pageSize = opts.pageSize ?? (rows.length || 1)
  const store = new Map<string, unknown>()
  let registered: any = null
  const ctx: any = {
    location: { directory: opts.directory ?? "/proj" },
    session: {
      async list(filter: any) {
        let matching = rows
        if (filter?.directory !== undefined) {
          matching = matching.filter((r) => r.location.directory === filter.directory)
        }
        if (filter?.parentID !== undefined) {
          matching = matching.filter((r) => r.parentID === filter.parentID)
        }
        const start = filter?.cursor ? Number(filter.cursor) : 0
        const page = matching.slice(start, start + pageSize)
        const next = start + pageSize < matching.length ? String(start + pageSize) : null
        return { data: page, cursor: { next } }
      },
      async get({ sessionID }: { sessionID: string }) {
        if (opts.getThrows?.has(sessionID)) throw new Error(`no session ${sessionID}`)
        const found = rows.find((r) => r.id === sessionID)
        if (!found) throw new Error(`no session ${sessionID}`)
        return found
      },
    },
    storage: {
      async get(key: string) {
        return store.get(key)
      },
      async set(key: string, value: unknown) {
        store.set(key, value)
      },
    },
    rpc: {
      async register(_def: any, handlers: any) {
        registered = handlers
        return { dispose: async () => {}, events: { emit: async () => {} } }
      },
    },
  }
  return { ctx, store, handlers: () => registered }
}

/** Fake RPC call context: error() builds a readable structured failure. */
const callCtx: any = {
  signal: new AbortController().signal,
  error: (type: string, message: string, data: unknown) => ({ type, message, data }),
}

const created: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ocsync-server-"))
  created.push(dir)
  return dir
}
afterEach(async () => {
  while (created.length > 0) {
    await rm(created.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

describe("mapSession", () => {
  test("maps API fields to core SessionInfo; title defaults to empty", () => {
    const info = mapSession(row("ses_1", { title: undefined }) as any)
    expect(info).toEqual({
      id: "ses_1",
      title: "",
      updated: 2000,
      created: 1000,
      projectId: "proj_a",
      directory: "/proj",
    })
  })
  test("carries parentID when present", () => {
    const info = mapSession(row("ses_2", { parentID: "ses_1" }) as any)
    expect(info.parentID).toBe("ses_1")
  })
})

describe("isRunning (busy/idle semantics)", () => {
  const mk = (time: Row["time"]) => fakeCtx({ rows: [row("s", { time })] }).ctx
  test("busy set, idle absent -> running", async () => {
    expect(await isRunning(mk({ created: 1, updated: 2, busy: 5 }), "s")).toBe(true)
  })
  test("busy > idle -> running", async () => {
    expect(await isRunning(mk({ created: 1, updated: 2, busy: 9, idle: 4 }), "s")).toBe(true)
  })
  test("busy < idle -> not running", async () => {
    expect(await isRunning(mk({ created: 1, updated: 2, busy: 3, idle: 8 }), "s")).toBe(false)
  })
  test("busy === idle -> not running", async () => {
    expect(await isRunning(mk({ created: 1, updated: 2, busy: 5, idle: 5 }), "s")).toBe(false)
  })
  test("busy absent -> not running", async () => {
    expect(await isRunning(mk({ created: 1, updated: 2 }), "s")).toBe(false)
  })
  test("absent session -> not running (never throws)", async () => {
    expect(await isRunning(fakeCtx({ rows: [] }).ctx, "gone")).toBe(false)
  })
})

describe("liveUpdated", () => {
  test("returns live time.updated", async () => {
    const ctx = fakeCtx({ rows: [row("s", { time: { created: 1, updated: 777 } })] }).ctx
    expect(await liveUpdated(ctx, "s")).toBe(777)
  })
  test("absent session -> undefined", async () => {
    expect(await liveUpdated(fakeCtx({ rows: [] }).ctx, "gone")).toBeUndefined()
  })
})

describe("sessionTree", () => {
  test("root + descendants, parents before children (BFS)", async () => {
    const rows = [
      row("root"),
      row("c1", { parentID: "root" }),
      row("c2", { parentID: "root" }),
      row("g1", { parentID: "c1" }),
    ]
    const tree = await sessionTree(fakeCtx({ rows }).ctx, "root")
    expect(tree.map((s) => s.id)).toEqual(["root", "c1", "c2", "g1"])
  })
  test("a cycle never loops forever (dedup by id)", async () => {
    const rows = [row("a", { parentID: "b" }), row("b", { parentID: "a" })]
    const tree = await sessionTree(fakeCtx({ rows }).ctx, "a")
    expect(tree.map((s) => s.id).sort()).toEqual(["a", "b"])
  })
  test("vanished root rejects readably", async () => {
    expect(sessionTree(fakeCtx({ rows: [] }).ctx, "gone")).rejects.toThrow()
  })
})

describe("listTopLevel", () => {
  test("filters out children and follows cursor pagination", async () => {
    const rows = [
      row("r1"),
      row("child", { parentID: "r1" }),
      row("r2"),
      row("r3"),
    ]
    const ctx = fakeCtx({ rows, pageSize: 2 }).ctx
    const top = await listTopLevel(ctx, "/proj")
    expect(top.map((s) => s.id)).toEqual(["r1", "r2", "r3"])
  })
  test("scopes by directory", async () => {
    const rows = [row("here"), row("elsewhere", { location: { directory: "/other" } })]
    const top = await listTopLevel(fakeCtx({ rows }).ctx, "/proj")
    expect(top.map((s) => s.id)).toEqual(["here"])
  })
})

describe("registered handlers", () => {
  test("plugin id is opencode-sync and setup registers all six methods", async () => {
    expect(plugin.id).toBe("opencode-sync")
    const { ctx, handlers } = fakeCtx({ rows: [] })
    await plugin.setup(ctx)
    const h = handlers()
    expect(Object.keys(h).sort()).toEqual(
      ["init", "listSessions", "mapProject", "pull", "push", "status"].sort(),
    )
    expect(SyncRpc.id).toBe("opencode-sync")
  })

  test("status before init -> not configured, empty repoDir/machineId", async () => {
    const { ctx, handlers } = fakeCtx({ rows: [] })
    await plugin.setup(ctx)
    const out = await handlers().status({}, callCtx)
    expect(out).toEqual({ configured: false, repoDir: "", machineId: "" })
  })

  test("listSessions handler returns mapped top-level sessions of ctx.location", async () => {
    const rows = [row("r1"), row("c", { parentID: "r1" })]
    const { ctx, handlers } = fakeCtx({ rows, directory: "/proj" })
    await plugin.setup(ctx)
    const out = await handlers().listSessions({}, callCtx)
    expect(out.sessions.map((s: any) => s.id)).toEqual(["r1"])
    expect(out.sessions[0].projectId).toBe("proj_a")
    expect(out.sessions[0].directory).toBe("/proj")
  })

  test("push before init -> readable sync_error, never throws", async () => {
    const { ctx, handlers } = fakeCtx({ rows: [] })
    await plugin.setup(ctx)
    const out = await handlers().push({ sessionIds: ["s"] }, callCtx)
    expect(out.type).toBe("sync_error")
    expect(out.message).toMatch(/not configured/i)
  })

  test("push with invalid input -> readable sync_error", async () => {
    const { ctx, handlers } = fakeCtx({ rows: [] })
    await plugin.setup(ctx)
    const out = await handlers().push({}, callCtx)
    expect(out.type).toBe("sync_error")
    expect(out.message).toMatch(/sessionIds/)
  })

  test("init (local, no remote) creates repo + config + machineId; status configured", async () => {
    const repoDir = await tempDir()
    const { ctx, handlers, store } = fakeCtx({ rows: [] })
    await plugin.setup(ctx)
    const out = await handlers().init({ repoDir }, callCtx)
    expect(out.ok).toBe(true)
    expect(out.repoDir).toBe(path.resolve(repoDir))
    expect(out.message).toMatch(/machineId/)
    expect(store.get("repoDir")).toBe(path.resolve(repoDir))
    expect(typeof store.get("machineId")).toBe("string")
    const cfg = JSON.parse(await readFile(path.join(repoDir, "sync.config.json"), "utf8"))
    expect(cfg.machineId).toBe(store.get("machineId"))
    const status = await handlers().status({}, callCtx)
    expect(status.configured).toBe(true)
    expect(status.machineId).toBe(store.get("machineId"))
  })

  test("mapProject after init records this machine's dir in config", async () => {
    const repoDir = await tempDir()
    const { ctx, handlers, store } = fakeCtx({ rows: [] })
    await plugin.setup(ctx)
    await handlers().init({ repoDir }, callCtx)
    const out = await handlers().mapProject({ projectKey: "proj_a", directory: "/some/dir" }, callCtx)
    expect(out).toEqual({ ok: true })
    const cfg = JSON.parse(await readFile(path.join(repoDir, "sync.config.json"), "utf8"))
    expect(cfg.projects.proj_a.dirs[store.get("machineId") as string]).toBe(path.resolve("/some/dir"))
  })

  test("mapProject before init -> readable sync_error", async () => {
    const { ctx, handlers } = fakeCtx({ rows: [] })
    await plugin.setup(ctx)
    const out = await handlers().mapProject({ projectKey: "p", directory: "/d" }, callCtx)
    expect(out.type).toBe("sync_error")
    expect(out.message).toMatch(/not configured/i)
  })
})

describe("review polish: defensive validation", () => {
  test("push rejects non-string sessionIds elements with a readable sync_error", async () => {
    const { ctx, handlers } = fakeCtx({ rows: [] })
    await plugin.setup(ctx)
    const out = await handlers().push({ sessionIds: ["ok", 42] }, callCtx)
    expect(out.type).toBe("sync_error")
    expect(out.message).toMatch(/string/)
  })

  test("pull rejects non-string sessionIds elements with a readable sync_error", async () => {
    const { ctx, handlers } = fakeCtx({ rows: [] })
    await plugin.setup(ctx)
    const out = await handlers().pull({ sessionIds: [7] }, callCtx)
    expect(out.type).toBe("sync_error")
    expect(out.message).toMatch(/string/)
  })

  test("pull rejects a non-array sessionIds value", async () => {
    const { ctx, handlers } = fakeCtx({ rows: [] })
    await plugin.setup(ctx)
    const out = await handlers().pull({ sessionIds: "nope" }, callCtx)
    expect(out.type).toBe("sync_error")
    expect(out.message).toMatch(/sessionIds/)
  })

  test("status: repoDir present but machineId missing -> NOT configured", async () => {
    const dir = await tempDir()
    const { ctx, handlers, store } = fakeCtx({ rows: [] })
    await plugin.setup(ctx)
    store.set("repoDir", dir)
    const out = await handlers().status({}, callCtx)
    expect(out.configured).toBe(false)
    expect(out.repoDir).toBe(dir)
  })

  test("init treats a whitespace-only repoUrl as absent (local init, no remote)", async () => {
    const repoDir = await tempDir()
    const { ctx, handlers } = fakeCtx({ rows: [] })
    await plugin.setup(ctx)
    const out = await handlers().init({ repoDir, repoUrl: "   " }, callCtx)
    expect(out.ok).toBe(true)
    expect(out.message).toMatch(/Local central repo/)
  })

  test("init treats an empty repoUrl as absent (local init)", async () => {
    const repoDir = await tempDir()
    const { ctx, handlers } = fakeCtx({ rows: [] })
    await plugin.setup(ctx)
    const out = await handlers().init({ repoDir, repoUrl: "" }, callCtx)
    expect(out.ok).toBe(true)
    expect(out.message).toMatch(/Local central repo/)
  })

  test("mapProject rejects an empty projectKey even after init", async () => {
    const repoDir = await tempDir()
    const { ctx, handlers } = fakeCtx({ rows: [] })
    await plugin.setup(ctx)
    await handlers().init({ repoDir }, callCtx)
    const out = await handlers().mapProject({ projectKey: "", directory: "/d" }, callCtx)
    expect(out.type).toBe("sync_error")
    expect(out.message).toMatch(/empty/i)
  })

  test("mapProject rejects an empty directory even after init", async () => {
    const repoDir = await tempDir()
    const { ctx, handlers } = fakeCtx({ rows: [] })
    await plugin.setup(ctx)
    await handlers().init({ repoDir }, callCtx)
    const out = await handlers().mapProject({ projectKey: "p", directory: "" }, callCtx)
    expect(out.type).toBe("sync_error")
    expect(out.message).toMatch(/empty/i)
  })
})

describe("Task 11: init wiring + pagination guard", () => {
  test("init resolves a relative repoDir against the location directory", async () => {
    const location = await tempDir()
    const { ctx, handlers } = fakeCtx({ rows: [], directory: location })
    await plugin.setup(ctx)
    const out = await handlers().init({ repoDir: "central" }, callCtx)
    expect(out.ok).toBe(true)
    expect(out.repoDir).toBe(path.join(location, "central"))
    expect(typeof out.machineId).toBe("string")
    expect(out.warnings.join(" ")).toMatch(/PRIVATE/i)
  })

  test("init rejects a non-boolean sanitize with a readable sync_error", async () => {
    const { ctx, handlers } = fakeCtx({ rows: [] })
    await plugin.setup(ctx)
    const out = await handlers().init({ sanitize: "yes" }, callCtx)
    expect(out.type).toBe("sync_error")
    expect(out.message).toMatch(/sanitize/)
  })

  test("listSessions aborts readably when the pagination cursor does not advance", async () => {
    const { ctx, handlers } = fakeCtx({ rows: [] })
    ctx.session.list = async () => ({ data: [], cursor: { next: "stuck" } })
    await plugin.setup(ctx)
    const out = await handlers().listSessions({}, callCtx)
    expect(out.type).toBe("sync_error")
    expect(out.message).toMatch(/pagination/i)
  })

  test("listSessions aborts readably after the page cap (runaway cursor)", async () => {
    const { ctx, handlers } = fakeCtx({ rows: [] })
    let n = 0
    ctx.session.list = async () => ({ data: [], cursor: { next: String(++n) } })
    await plugin.setup(ctx)
    const out = await handlers().listSessions({}, callCtx)
    expect(out.type).toBe("sync_error")
    expect(out.message).toMatch(/pages/i)
  })
})
