import { test, expect, describe } from "bun:test"
import {
  setupSync,
  type SyncRpcClient,
  type SyncTuiContext,
  type RawSyncRpcClient,
  type StatusOutput,
  type InitOutput,
  type ListSessionsOutput,
  type MapProjectOutput,
} from "../../src/tui/plugin"
import { SyncRpc } from "../../src/rpc"
import { buildSessionOptions } from "../../src/tui/format"
import type { SyncReport, SessionInfo, FileMode } from "../../src/core/types"
import type {
  ToastOptions,
  DialogSelectOptions,
  DialogPromptOptions,
  KeymapCommand,
  KeymapLayer,
} from "@opencode/plugin/tui/context"

/**
 * Headless flow tests for setupSync. A FAKE structural SyncTuiContext (no
 * Solid/TUI runtime) records keymap/dialog/toast/rpc calls. plugin.ts uses
 * type-only TUI imports, so it loads headlessly; the only runtime import is
 * ../rpc (Rpc.define from @opencode/plugin, already headless-safe).
 *
 * `run`/footer actions are fire-and-forget (`void dispatch(...)`); every fake
 * async method resolves via microtasks, so ONE macrotask tick (flush) drains
 * the whole chain deterministically. Deferred promises exercise the busy guard.
 */

type RpcHandlers = {
  status: (input: Record<string, never>) => Promise<StatusOutput>
  init: (input: { repoUrl?: string; repoDir?: string; sanitize?: boolean }) => Promise<InitOutput>
  listSessions: (input: Record<string, never>) => Promise<ListSessionsOutput>
  push: (input: { sessionIds: string[]; fileMode?: FileMode }) => Promise<SyncReport>
  pull: (input?: { sessionIds?: string[] }) => Promise<SyncReport>
  mapProject: (input: { projectKey: string; directory: string }) => Promise<MapProjectOutput>
}

type CapturedAction = {
  bind: string
  title: string
  side?: "left" | "right"
  selection?: "required" | "none"
  onTrigger: (value?: string) => void
}

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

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

function makeHarness() {
  const calls: { method: string; input: any }[] = []
  const toasts: ToastOptions[] = []
  const selectCalls: DialogSelectOptions<string>[] = []
  const promptCalls: DialogPromptOptions[] = []
  let clears = 0
  let layerFactory: (() => KeymapLayer) | undefined
  let layerCalls = 0
  let selectResult: string | undefined = undefined
  const promptResults: (string | undefined)[] = []
  let location: { directory: string } | undefined = { directory: "/current/proj" }

  const emptyReport = (): SyncReport => ({ pushed: [], pulled: [], skipped: [], errors: [] })

  const handlers: RpcHandlers = {
    status: async () => ({ configured: true, repoDir: "/central", machineId: "machine-1" }),
    init: async () => ({
      ok: true,
      repoDir: "/central",
      machineId: "machine-1",
      message: "Central repo ready.",
      warnings: [],
    }),
    listSessions: async () => ({ sessions: [] }),
    push: async () => emptyReport(),
    pull: async () => emptyReport(),
    mapProject: async () => ({ ok: true }),
  }

  const rpc: SyncRpcClient = {
    status: (input) => {
      calls.push({ method: "status", input })
      return handlers.status(input)
    },
    init: (input) => {
      calls.push({ method: "init", input })
      return handlers.init(input)
    },
    listSessions: (input) => {
      calls.push({ method: "listSessions", input })
      return handlers.listSessions(input)
    },
    push: (input) => {
      calls.push({ method: "push", input })
      return handlers.push(input)
    },
    pull: (input) => {
      calls.push({ method: "pull", input })
      return handlers.pull(input)
    },
    mapProject: (input) => {
      calls.push({ method: "mapProject", input })
      return handlers.mapProject(input)
    },
  }

  // Typed fake: SyncTuiContext catches drift in the dialog/keymap/toast/location
  // surface this plugin consumes. The rpc return is cast because the fake
  // implements the concrete SyncRpcClient mirror, not the host's unknown-typed
  // RawSyncRpcClient (which also carries an events surface). Real Context ->
  // SyncTuiContext assignability is checked by tsc at src/tui/index.tsx.
  const ctx: SyncTuiContext = {
    get location() {
      return location
    },
    client: { rpc: (_def) => rpc as unknown as RawSyncRpcClient },
    keymap: {
      layer: (factory: () => KeymapLayer) => {
        layerCalls++
        layerFactory = factory
      },
    },
    ui: {
      dialog: {
        select: async <Value,>(options: DialogSelectOptions<Value>) => {
          selectCalls.push(options as unknown as DialogSelectOptions<string>)
          return selectResult as Value | undefined
        },
        prompt: async (options: DialogPromptOptions) => {
          promptCalls.push(options)
          return promptResults.shift()
        },
        clear: () => {
          clears++
        },
      },
      toast: { show: (options: ToastOptions) => toasts.push(options) },
    },
  }

  function commands(): KeymapCommand[] {
    if (!layerFactory) throw new Error("keymap.layer was not called")
    return [...(layerFactory().commands ?? [])]
  }
  function command(id: string): KeymapCommand {
    const c = commands().find((x) => x.id === id)
    if (!c) throw new Error(`command ${id} not registered`)
    return c
  }
  function action(bind: string): CapturedAction {
    const opts = selectCalls[selectCalls.length - 1]
    const a = opts?.actions?.find((x) => x.bind === bind)
    if (!a) throw new Error(`footer action ${bind} not captured`)
    return a as unknown as CapturedAction
  }
  const flush = () => new Promise<void>((r) => setTimeout(r, 0))
  const rpcCalls = (method: string) => calls.filter((c) => c.method === method)
  const toastByTitle = (title: string) => toasts.find((t) => t.title === title)

  async function open() {
    command("opencode-sync.sync").run("")
    await flush()
  }

  return {
    ctx,
    rpc,
    calls,
    toasts,
    selectCalls,
    promptCalls,
    handlers,
    emptyReport,
    get clears() {
      return clears
    },
    get layerCalls() {
      return layerCalls
    },
    setSelectResult(v: string | undefined) {
      selectResult = v
    },
    setPromptResults(...vals: (string | undefined)[]) {
      promptResults.length = 0
      promptResults.push(...vals)
    },
    setLocation(l: { directory: string } | undefined) {
      location = l
    },
    commands,
    command,
    action,
    flush,
    rpcCalls,
    toastByTitle,
    open,
  }
}

describe("keymap registration", () => {
  test("registers one layer with opencode-sync.sync + opencode-sync.init", () => {
    const h = makeHarness()
    setupSync(h.ctx)
    expect(h.layerCalls).toBe(1)
    expect(h.commands().map((c) => c.id).sort()).toEqual([
      "opencode-sync.init",
      "opencode-sync.sync",
    ])
  })
  test("sync command: slash ocsync arguments:true, palette, group", () => {
    const h = makeHarness()
    setupSync(h.ctx)
    const sync = h.command("opencode-sync.sync")
    expect(sync.slash).toEqual({ name: "ocsync", arguments: true })
    expect(sync.palette).toBe(true)
    expect(sync.group).toBe("opencode-sync")
    expect(typeof sync.run).toBe("function")
  })
  test("init command: palette, no slash, runnable", () => {
    const h = makeHarness()
    setupSync(h.ctx)
    const init = h.command("opencode-sync.init")
    expect(init.slash).toBeUndefined()
    expect(init.palette).toBe(true)
    expect(typeof init.run).toBe("function")
  })
})

describe("init flow (dispatch 'init')", () => {
  test("/ocsync init prompts URL+dir, calls init with trimmed values, success toast", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.setPromptResults("  git@github.com:you/repo.git  ", "  /central  ")
    h.command("opencode-sync.sync").run("init")
    await h.flush()
    expect(h.promptCalls.map((p) => p.title)).toEqual([
      "opencode-sync: central repo URL",
      "opencode-sync: central repo directory",
      "opencode-sync: sanitize exports (optional)",
    ])
    expect(h.rpcCalls("init")).toEqual([
      { method: "init", input: { repoUrl: "git@github.com:you/repo.git", repoDir: "/central" } },
    ])
    const t = h.toastByTitle("opencode-sync init")
    expect(t?.variant).toBe("success")
    expect(t?.message).toBe("Central repo ready.")
  })
  test("whitespace-padded 'init' still dispatches to init", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.setPromptResults("", "")
    h.command("opencode-sync.sync").run("  init  ")
    await h.flush()
    expect(h.rpcCalls("init").length).toBe(1)
  })
  test("opencode-sync.init command runs the same flow", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.setPromptResults("git@x:y.git", "/d")
    h.command("opencode-sync.init").run()
    await h.flush()
    expect(h.rpcCalls("init")[0].input).toEqual({ repoUrl: "git@x:y.git", repoDir: "/d" })
  })
  test("blank URL+dir -> init({}) (local-only, no repoUrl/repoDir)", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.setPromptResults("   ", "")
    h.command("opencode-sync.sync").run("init")
    await h.flush()
    expect(h.rpcCalls("init")[0].input).toEqual({})
  })
  test("URL given, dir blank -> init({repoUrl}) only", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.setPromptResults("git@x:y.git", "  ")
    h.command("opencode-sync.sync").run("init")
    await h.flush()
    expect(h.rpcCalls("init")[0].input).toEqual({ repoUrl: "git@x:y.git" })
  })
  test("Esc on the URL prompt cancels: no init, no toast", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.setPromptResults(undefined)
    h.command("opencode-sync.sync").run("init")
    await h.flush()
    expect(h.promptCalls.length).toBe(1)
    expect(h.rpcCalls("init").length).toBe(0)
    expect(h.toasts.length).toBe(0)
  })
  test("Esc on the dir prompt cancels: no init", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.setPromptResults("git@x:y.git", undefined)
    h.command("opencode-sync.sync").run("init")
    await h.flush()
    expect(h.promptCalls.length).toBe(2)
    expect(h.rpcCalls("init").length).toBe(0)
  })
  test("init ok:false -> warning toast", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.setPromptResults("", "")
    h.handlers.init = async () => ({
      ok: false,
      repoDir: "/central",
      machineId: "machine-1",
      message: "Could not clone.",
      warnings: [],
    })
    h.command("opencode-sync.sync").run("init")
    await h.flush()
    const t = h.toastByTitle("opencode-sync init")
    expect(t?.variant).toBe("warning")
    expect(t?.message).toBe("Could not clone.")
  })
  test("init throws a plain {message} object -> error toast (never silent)", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.setPromptResults("", "")
    h.handlers.init = async () => {
      throw { type: "sync_error", message: "init exploded" }
    }
    h.command("opencode-sync.sync").run("init")
    await h.flush()
    const t = h.toastByTitle("opencode-sync init failed")
    expect(t?.variant).toBe("error")
    expect(t?.message).toBe("init exploded")
  })
  test("/ocsync with no args opens sync (status), NOT init", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.command("opencode-sync.sync").run("")
    await h.flush()
    expect(h.rpcCalls("status").length).toBe(1)
    expect(h.rpcCalls("init").length).toBe(0)
  })
  test("sanitize prompt 'yes' -> init({sanitize:true})", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.setPromptResults("git@x:y.git", "/d", "YES")
    h.command("opencode-sync.sync").run("init")
    await h.flush()
    expect(h.rpcCalls("init")[0].input).toEqual({
      repoUrl: "git@x:y.git",
      repoDir: "/d",
      sanitize: true,
    })
  })
  test("sanitize prompt Esc/empty means no: init proceeds WITHOUT sanitize", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.setPromptResults("git@x:y.git", "/d", undefined)
    h.command("opencode-sync.sync").run("init")
    await h.flush()
    expect(h.rpcCalls("init")[0].input).toEqual({ repoUrl: "git@x:y.git", repoDir: "/d" })
  })
  test("init warnings (private repo) surface as warning toasts", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.setPromptResults("", "")
    h.handlers.init = async () => ({
      ok: true,
      repoDir: "/central",
      machineId: "machine-1",
      message: "Central repo ready.",
      warnings: ["Use a PRIVATE GitHub repo."],
    })
    h.command("opencode-sync.sync").run("init")
    await h.flush()
    const warning = h.toasts.find((t) => t.variant === "warning")
    expect(warning?.message).toBe("Use a PRIVATE GitHub repo.")
  })
  test("fake rpc client mirrors exactly the SyncRpc contract method names (drift guard)", () => {
    const h = makeHarness()
    expect(Object.keys(h.rpc).sort()).toEqual(Object.keys(SyncRpc.methods).sort())
  })
})

describe("dispatch last-resort guard", () => {
  test("a rejecting host dialog surfaces an error toast, never an unhandled rejection", async () => {
    const h = makeHarness()
    // Sabotage the select dialog: the host contract resolves undefined on Esc,
    // but a hypothetical rejection must still end in a readable toast.
    const origSelect = h.ctx.ui.dialog.select
    ;(h.ctx.ui.dialog as { select: unknown }).select = async () => {
      throw new Error("dialog exploded")
    }
    setupSync(h.ctx)
    h.command("opencode-sync.sync").run("")
    await h.flush()
    const t = h.toasts.find((x) => x.variant === "error")
    expect(t?.message).toBe("dialog exploded")
    ;(h.ctx.ui.dialog as { select: unknown }).select = origSelect
  })
})

describe("openSync status gate", () => {
  test("configured:false -> info toast + init flow, no select", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.handlers.status = async () => ({ configured: false, repoDir: "", machineId: "" })
    h.setPromptResults("", "")
    h.command("opencode-sync.sync").run("")
    await h.flush()
    expect(h.toastByTitle("opencode-sync")?.message).toMatch(/not initialized/i)
    expect(h.rpcCalls("init").length).toBe(1)
    expect(h.selectCalls.length).toBe(0)
  })
  test("status throws -> error toast, no select/init", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.handlers.status = async () => {
      throw { type: "sync_error", message: "status down" }
    }
    h.command("opencode-sync.sync").run("")
    await h.flush()
    const t = h.toastByTitle("opencode-sync status failed")
    expect(t?.variant).toBe("error")
    expect(t?.message).toBe("status down")
    expect(h.selectCalls.length).toBe(0)
    expect(h.rpcCalls("init").length).toBe(0)
  })
})

describe("openSync dialog shape", () => {
  test("configured -> listSessions + select with newest-first options and 4 footer actions", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    const sessions = [
      sess({ id: "old", updated: 1000, title: "Alpha", directory: "/proj/alpha" }),
      sess({ id: "new", updated: 3000, title: "Beta", directory: "/proj/beta" }),
    ]
    h.handlers.listSessions = async () => ({ sessions })
    h.command("opencode-sync.sync").run("")
    await h.flush()
    expect(h.rpcCalls("listSessions").length).toBe(1)
    expect(h.selectCalls.length).toBe(1)
    const opts = h.selectCalls[0]
    expect(opts.options).toEqual(buildSessionOptions(sessions))
    expect(opts.options.map((o) => o.value)).toEqual(["new", "old"])
    expect(opts.title).toContain("repo default")
    const actions = opts.actions ?? []
    expect(actions.map((a) => a.bind)).toEqual(["p", "l", "a", "f"])
    expect(actions.map((a) => a.title)).toEqual(["Push", "Pull", "Pull all", "File mode"])
    expect(actions.find((a) => a.bind === "p")?.selection).toBe("required")
    expect(actions.find((a) => a.bind === "l")?.selection).toBe("required")
    expect(actions.find((a) => a.bind === "a")?.selection).toBe("none")
    expect(actions.find((a) => a.bind === "f")?.selection).toBe("none")
  })
  test("listSessions throws -> error toast, no select", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.handlers.listSessions = async () => {
      throw { type: "sync_error", message: "list failed" }
    }
    h.command("opencode-sync.sync").run("")
    await h.flush()
    const t = h.toastByTitle("opencode-sync listSessions failed")
    expect(t?.variant).toBe("error")
    expect(t?.message).toBe("list failed")
    expect(h.selectCalls.length).toBe(0)
  })
})

describe("footer actions and Enter", () => {
  test("Push (p) calls rpc.push with the selected id; Push complete toast", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.handlers.push = async () => ({ pushed: ["s1"], pulled: [], skipped: [], errors: [] })
    await h.open()
    h.action("p").onTrigger("s1")
    await h.flush()
    expect(h.rpcCalls("push")).toEqual([{ method: "push", input: { sessionIds: ["s1"] } }])
    const t = h.toastByTitle("Push complete")
    expect(t?.variant).toBe("success")
    expect(t?.message).toContain("1 pushed")
  })
  test("Pull (l) calls rpc.pull with [id]", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.handlers.pull = async () => ({ pushed: [], pulled: ["s2"], skipped: [], errors: [] })
    await h.open()
    h.action("l").onTrigger("s2")
    await h.flush()
    expect(h.rpcCalls("pull")).toEqual([{ method: "pull", input: { sessionIds: ["s2"] } }])
    expect(h.toastByTitle("Pull complete")?.variant).toBe("success")
  })
  test("Pull all (a) calls rpc.pull with {} (no sessionIds)", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.handlers.pull = async () => ({ pushed: [], pulled: ["x"], skipped: [], errors: [] })
    await h.open()
    h.action("a").onTrigger()
    await h.flush()
    expect(h.rpcCalls("pull")).toEqual([{ method: "pull", input: {} }])
  })
  test("Enter (select resolves a value) pushes that session", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.setSelectResult("s9")
    h.command("opencode-sync.sync").run("")
    await h.flush()
    expect(h.rpcCalls("push")).toEqual([{ method: "push", input: { sessionIds: ["s9"] } }])
  })
  test("Esc (select resolves undefined) does not push/pull", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.setSelectResult(undefined)
    h.command("opencode-sync.sync").run("")
    await h.flush()
    expect(h.rpcCalls("push").length).toBe(0)
    expect(h.rpcCalls("pull").length).toBe(0)
  })
})

describe("file-mode toggle", () => {
  test("f cycles session -> directory -> repo default with info toasts", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    await h.open()
    h.action("f").onTrigger()
    await h.flush()
    expect(h.toastByTitle("opencode-sync file mode")?.message).toContain("session")
    h.action("f").onTrigger()
    await h.flush()
    expect(h.toasts.filter((t) => t.title === "opencode-sync file mode").at(-1)?.message).toContain(
      "directory",
    )
    h.action("f").onTrigger()
    await h.flush()
    expect(h.toasts.filter((t) => t.title === "opencode-sync file mode").at(-1)?.message).toContain(
      "repo default",
    )
  })
  test("push sends fileMode only when an explicit mode is set", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    await h.open()
    // undefined -> no fileMode
    h.action("p").onTrigger("s")
    await h.flush()
    expect(h.rpcCalls("push").at(-1)?.input).toEqual({ sessionIds: ["s"] })
    // session
    h.action("f").onTrigger()
    h.action("p").onTrigger("s")
    await h.flush()
    expect(h.rpcCalls("push").at(-1)?.input).toEqual({ sessionIds: ["s"], fileMode: "session" })
    // directory
    h.action("f").onTrigger()
    h.action("p").onTrigger("s")
    await h.flush()
    expect(h.rpcCalls("push").at(-1)?.input).toEqual({ sessionIds: ["s"], fileMode: "directory" })
    // back to undefined
    h.action("f").onTrigger()
    h.action("p").onTrigger("s")
    await h.flush()
    expect(h.rpcCalls("push").at(-1)?.input).toEqual({ sessionIds: ["s"] })
  })
})

describe("busy guard", () => {
  test("an in-flight push blocks a second push and a pull; resets after completion", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    const d = deferred<SyncReport>()
    h.handlers.push = () => d.promise
    await h.open()
    h.action("p").onTrigger("s1") // starts, busy=true, awaits pending push
    await h.flush()
    expect(h.rpcCalls("push").length).toBe(1)
    // second push blocked
    h.action("p").onTrigger("s2")
    await h.flush()
    expect(h.rpcCalls("push").length).toBe(1)
    // pull blocked too
    h.action("l").onTrigger("s3")
    await h.flush()
    expect(h.rpcCalls("pull").length).toBe(0)
    expect(h.toasts.filter((t) => t.message.includes("already running")).length).toBe(2)
    // complete the first push -> busy resets
    d.resolve({ pushed: ["s1"], pulled: [], skipped: [], errors: [] })
    await h.flush()
    expect(h.toastByTitle("Push complete")?.variant).toBe("success")
    h.action("p").onTrigger("s4")
    await h.flush()
    expect(h.rpcCalls("push").length).toBe(2)
  })
  test("an in-flight pull blocks a push", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    const d = deferred<SyncReport>()
    h.handlers.pull = () => d.promise
    await h.open()
    h.action("a").onTrigger() // Pull all, busy=true, pending
    await h.flush()
    h.action("p").onTrigger("s1")
    await h.flush()
    expect(h.rpcCalls("push").length).toBe(0)
    expect(h.toasts.some((t) => t.message.includes("already running"))).toBe(true)
    d.resolve(h.emptyReport())
    await h.flush()
  })
})

describe("handleUnmapped (mapProject then retry pull)", () => {
  function unmappedReport(key: string | undefined, id = "s1"): SyncReport {
    return {
      pushed: [],
      pulled: [],
      skipped: [{ id, reason: key === undefined ? "unmapped-project" : `unmapped-project:${key}` }],
      errors: [],
    }
  }

  test("enriched skip -> clear, prompt(value=location), mapProject, retry same pull, report", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    let pullCount = 0
    h.handlers.pull = async () => {
      pullCount++
      return pullCount === 1
        ? unmappedReport("proj_a")
        : { pushed: [], pulled: ["s1"], skipped: [], errors: [] }
    }
    h.setPromptResults("/local/proj_a")
    await h.open()
    h.action("l").onTrigger("s1")
    await h.flush()
    expect(h.clears).toBe(1)
    expect(h.promptCalls.length).toBe(1)
    expect(h.promptCalls[0].title).toContain("map project proj_a")
    expect(h.promptCalls[0].value).toBe("/current/proj")
    expect(h.rpcCalls("mapProject")).toEqual([
      { method: "mapProject", input: { projectKey: "proj_a", directory: "/local/proj_a" } },
    ])
    expect(h.toastByTitle("opencode-sync")?.message).toContain("Mapped project proj_a")
    expect(h.rpcCalls("pull")).toEqual([
      { method: "pull", input: { sessionIds: ["s1"] } },
      { method: "pull", input: { sessionIds: ["s1"] } },
    ])
    // The original report (with the unmapped skip) is surfaced first as a
    // warning, then the successful retry as success — never silent.
    const pullToasts = h.toasts.filter((t) => t.title === "Pull complete")
    expect(pullToasts.length).toBe(2)
    expect(pullToasts[0].variant).toBe("warning")
    expect(pullToasts.at(-1)?.variant).toBe("success")
  })

  test("Pull all (ids undefined) retries with {} ", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    let n = 0
    h.handlers.pull = async () =>
      ++n === 1 ? unmappedReport("proj_a") : { pushed: [], pulled: ["s1"], skipped: [], errors: [] }
    h.setPromptResults("/d")
    await h.open()
    h.action("a").onTrigger()
    await h.flush()
    expect(h.rpcCalls("pull")).toEqual([
      { method: "pull", input: {} },
      { method: "pull", input: {} },
    ])
  })

  test("keyless (bare) skip -> warning, no mapProject/prompt/retry", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.handlers.pull = async () => unmappedReport(undefined)
    await h.open()
    h.action("l").onTrigger("s1")
    await h.flush()
    expect(h.toasts.some((t) => t.variant === "warning" && /key is unknown/i.test(t.message))).toBe(
      true,
    )
    expect(h.rpcCalls("mapProject").length).toBe(0)
    expect(h.promptCalls.length).toBe(0)
    expect(h.rpcCalls("pull").length).toBe(1)
  })

  test("Esc on the map prompt (undefined) -> no mapProject, no retry", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.handlers.pull = async () => unmappedReport("proj_a")
    h.setPromptResults(undefined)
    await h.open()
    h.action("l").onTrigger("s1")
    await h.flush()
    expect(h.promptCalls.length).toBe(1)
    expect(h.rpcCalls("mapProject").length).toBe(0)
    expect(h.rpcCalls("pull").length).toBe(1)
  })

  test("blank dir on the map prompt -> no mapProject, no retry", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.handlers.pull = async () => unmappedReport("proj_a")
    h.setPromptResults("   ")
    await h.open()
    h.action("l").onTrigger("s1")
    await h.flush()
    expect(h.rpcCalls("mapProject").length).toBe(0)
    expect(h.rpcCalls("pull").length).toBe(1)
  })

  test("mapProject ok:false -> warning, no retry", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.handlers.pull = async () => unmappedReport("proj_a")
    h.handlers.mapProject = async () => ({ ok: false })
    h.setPromptResults("/d")
    await h.open()
    h.action("l").onTrigger("s1")
    await h.flush()
    expect(h.toasts.some((t) => t.variant === "warning" && /did not succeed/i.test(t.message))).toBe(
      true,
    )
    expect(h.rpcCalls("pull").length).toBe(1)
  })

  test("mapProject throws -> error toast, no retry", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.handlers.pull = async () => unmappedReport("proj_a")
    h.handlers.mapProject = async () => {
      throw { type: "sync_error", message: "map boom" }
    }
    h.setPromptResults("/d")
    await h.open()
    h.action("l").onTrigger("s1")
    await h.flush()
    const t = h.toastByTitle("opencode-sync mapProject failed")
    expect(t?.variant).toBe("error")
    expect(t?.message).toBe("map boom")
    expect(h.rpcCalls("pull").length).toBe(1)
  })

  test("retry pull throws -> error toast (never silent)", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    let n = 0
    h.handlers.pull = async () => {
      if (++n === 1) return unmappedReport("proj_a")
      throw { type: "sync_error", message: "retry boom" }
    }
    h.setPromptResults("/d")
    await h.open()
    h.action("l").onTrigger("s1")
    await h.flush()
    const t = h.toastByTitle("opencode-sync pull retry failed")
    expect(t?.variant).toBe("error")
    expect(t?.message).toBe("retry boom")
  })

  test("multiple unmapped projects -> prompt+mapProject each, retry once", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    let n = 0
    h.handlers.pull = async () =>
      ++n === 1
        ? {
            pushed: [],
            pulled: [],
            skipped: [
              { id: "s1", reason: "unmapped-project:proj_a" },
              { id: "s2", reason: "unmapped-project:proj_b" },
            ],
            errors: [],
          }
        : { pushed: [], pulled: ["s1", "s2"], skipped: [], errors: [] }
    h.setPromptResults("/dir_a", "/dir_b")
    await h.open()
    h.action("l").onTrigger("s1")
    await h.flush()
    expect(h.rpcCalls("mapProject").map((c) => c.input)).toEqual([
      { projectKey: "proj_a", directory: "/dir_a" },
      { projectKey: "proj_b", directory: "/dir_b" },
    ])
    expect(h.rpcCalls("pull").length).toBe(2)
  })

  test("location undefined -> map prompt value undefined, flow still works", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.setLocation(undefined)
    let n = 0
    h.handlers.pull = async () =>
      ++n === 1 ? unmappedReport("proj_a") : { pushed: [], pulled: ["s1"], skipped: [], errors: [] }
    h.setPromptResults("/d")
    await h.open()
    h.action("l").onTrigger("s1")
    await h.flush()
    expect(h.promptCalls[0].value).toBeUndefined()
    expect(h.rpcCalls("mapProject").length).toBe(1)
  })
})

describe("rpc errors surface as error toasts (never silent)", () => {
  test("push throws plain {type,message} -> push failed error toast", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.handlers.push = async () => {
      throw { type: "sync_error", message: "push boom" }
    }
    await h.open()
    h.action("p").onTrigger("s1")
    await h.flush()
    const t = h.toastByTitle("opencode-sync push failed")
    expect(t?.variant).toBe("error")
    expect(t?.message).toBe("push boom")
  })
  test("push throws an Error instance -> its message", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.handlers.push = async () => {
      throw new Error("error-instance push")
    }
    await h.open()
    h.action("p").onTrigger("s1")
    await h.flush()
    expect(h.toastByTitle("opencode-sync push failed")?.message).toBe("error-instance push")
  })
  test("pull throws -> pull failed error toast", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.handlers.pull = async () => {
      throw { type: "sync_error", message: "pull boom" }
    }
    await h.open()
    h.action("l").onTrigger("s1")
    await h.flush()
    const t = h.toastByTitle("opencode-sync pull failed")
    expect(t?.variant).toBe("error")
    expect(t?.message).toBe("pull boom")
  })
})

describe("doPull empty-report surfacing", () => {
  test("empty report with a selected id -> info toast (not silent)", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.handlers.pull = async () => h.emptyReport()
    await h.open()
    h.action("l").onTrigger("s1")
    await h.flush()
    expect(h.toastByTitle("opencode-sync")?.message).toMatch(/No incoming updates/i)
    expect(h.toastByTitle("Pull complete")).toBeUndefined()
  })
  test("empty report on Pull all -> Pull complete success (0 counts)", async () => {
    const h = makeHarness()
    setupSync(h.ctx)
    h.handlers.pull = async () => h.emptyReport()
    await h.open()
    h.action("a").onTrigger()
    await h.flush()
    const t = h.toastByTitle("Pull complete")
    expect(t?.variant).toBe("success")
    expect(t?.message).toBe("0 pushed, 0 pulled, 0 skipped, 0 errors")
  })
})
