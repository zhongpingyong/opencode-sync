/**
 * opencode-sync TUI logic (Task 10): the `/ocsync` slash command, the
 * single-select sync dialog with Push/Pull footer actions, the init flow and
 * the unmapped-project mapping flow.
 *
 * v1 DESIGN (recorded): `dialog.select` returns a SINGLE value (no native
 * multi-select). The dialog lists top-level conversations; footer actions
 * sync the highlighted session PLUS its child tree (the server handles the
 * tree); the user repeats for more. Multi-select via custom dialog.show JSX
 * is a deferred enhancement.
 *
 * Verified against installed @opencode/plugin@2.6.6 dist/tui (context.d.ts,
 * plugin.d.ts) and the host TUI bundle:
 * - `keymap.layer(() => ({commands}))`; KeymapCommand.slash `{name, arguments:
 *   true}` keeps the command in the prompt and passes raw input to run.
 * - `dialog.select<Value>` footer actions `{bind, title, side?, selection?,
 *   onTrigger}`; triggering does NOT close the dialog; `selection:"required"`
 *   passes the highlighted value, `selection:"none"` takes none. `bind` is an
 *   OpenTUI key string (single chars like "p" are valid).
 * - `client.rpc(SyncRpc)` returns typed methods; RPC errors THROW plain
 *   `{type, message, data?}` objects (see rpcErrorMessage).
 *
 * All TUI imports here are TYPE-ONLY (erased at runtime): solid-js/@opentui
 * are host-provided peers, not installed in this repo, so tests exercise this
 * module with a fake structural context instead of loading the TUI entry.
 */
import type {
  DialogPromptOptions,
  DialogSelectOptions,
  KeymapLayer,
  ToastOptions,
} from "@opencode/plugin/tui/context"
import type { LocationRef, RpcClient } from "@opencode/client"
import { SyncRpc, type SyncRpcDefinition } from "../rpc"
import type { FileMode, SessionInfo, SyncReport } from "../core/types"
import {
  buildSessionOptions,
  fileModeLabel,
  formatSyncReport,
  isEmptyReport,
  nextFileMode,
  rpcErrorMessage,
  shortId,
  unmappedSkips,
  type ToastVariant,
} from "./format"

/**
 * Portable JSON-schema RPC carries NO client-side types: `Rpc.Input/Output`
 * of a portable schema are `unknown` (verified @opencode/schema dist/rpc.d.ts).
 * This typed surface mirrors the locked contract in src/rpc.ts exactly; the
 * single cast below is the same pattern the server handlers use for inputs.
 */
export type StatusOutput = { configured: boolean; repoDir: string; machineId: string }
export type InitOutput = {
  ok: boolean
  repoDir: string
  machineId: string
  message: string
  warnings: string[]
}
export type ListSessionsOutput = { sessions: SessionInfo[] }
export type MapProjectOutput = { ok: boolean }
export type SyncRpcClient = {
  status: (input: Record<string, never>) => Promise<StatusOutput>
  init: (input: { repoUrl?: string; repoDir?: string; sanitize?: boolean }) => Promise<InitOutput>
  listSessions: (input: Record<string, never>) => Promise<ListSessionsOutput>
  push: (input: { sessionIds: string[]; fileMode?: FileMode }) => Promise<SyncReport>
  pull: (input?: { sessionIds?: string[] }) => Promise<SyncReport>
  mapProject: (input: { projectKey: string; directory: string }) => Promise<MapProjectOutput>
}

/** The raw (unknown-typed) client surface the host actually provides. */
export type RawSyncRpcClient = RpcClient<SyncRpcDefinition>

/**
 * Structural subset of the TUI `Context` this plugin uses. The real Context
 * is assignable (checked by tsc at the Plugin.define call in index.tsx).
 */
export interface SyncTuiContext {
  readonly location: LocationRef | undefined
  readonly client: { readonly rpc: (definition: SyncRpcDefinition) => RawSyncRpcClient }
  readonly keymap: { readonly layer: (factory: () => KeymapLayer) => void }
  readonly ui: {
    readonly dialog: {
      readonly select: <Value>(options: DialogSelectOptions<Value>) => Promise<Value | undefined>
      readonly prompt: (options: DialogPromptOptions) => Promise<string | undefined>
      readonly clear: () => void
    }
    readonly toast: { readonly show: (options: ToastOptions) => void }
  }
}

/** Mutable per-setup state: the file-mode override and an in-flight guard. */
type SyncState = { fileMode: FileMode | undefined; busy: boolean }

export function setupSync(ctx: SyncTuiContext): void {
  const rpc = ctx.client.rpc(SyncRpc) as unknown as SyncRpcClient
  const state: SyncState = { fileMode: undefined, busy: false }

  function toast(title: string, message: string, variant: ToastVariant): void {
    ctx.ui.toast.show({ title, message, variant })
  }

  function reportToast(kind: "Push" | "Pull", report: SyncReport): void {
    const t = formatSyncReport(kind, report)
    toast(t.title, t.message, t.variant)
  }

  /** `/ocsync init` (or the opencode-sync.init command): prompt, init, toast. */
  async function runInit(): Promise<void> {
    const url = await ctx.ui.dialog.prompt({
      title: "opencode-sync: central repo URL",
      description:
        "Git remote URL of your central sync repo (e.g. git@github.com:you/opencode-sync.git). " +
        "Use a PRIVATE repo. Leave empty for a local-only repo. Esc cancels.",
      placeholder: "git@github.com:you/opencode-sync.git",
    })
    if (url === undefined) return
    const dir = await ctx.ui.dialog.prompt({
      title: "opencode-sync: central repo directory",
      description:
        "Local working directory for the central repo on this machine. " +
        "Leave empty for the default (~/.opencode-sync). Esc cancels.",
      placeholder: "~/.opencode-sync",
    })
    if (dir === undefined) return
    // Optional sanitize flag, wired through init into the repo config and on
    // to every export. Esc/empty means "no" (it does not cancel the init).
    const sanitizeAnswer = await ctx.ui.dialog.prompt({
      title: "opencode-sync: sanitize exports (optional)",
      description:
        "Type 'yes' to sanitize exported conversations (recommended when the repo is shared). " +
        "Leave empty or press Esc for no.",
      placeholder: "no",
    })
    const sanitize = /^(y|yes|true)$/i.test((sanitizeAnswer ?? "").trim())
    try {
      const out = await rpc.init({
        ...(url.trim() !== "" ? { repoUrl: url.trim() } : {}),
        ...(dir.trim() !== "" ? { repoDir: dir.trim() } : {}),
        ...(sanitize ? { sanitize: true } : {}),
      })
      toast("opencode-sync init", out.message, out.ok ? "success" : "warning")
      for (const warning of out.warnings ?? []) {
        toast("opencode-sync", warning, "warning")
      }
    } catch (err) {
      toast("opencode-sync init failed", rpcErrorMessage(err), "error")
    }
  }

  async function doPush(id: string): Promise<void> {
    if (state.busy) {
      toast("opencode-sync", "A sync is already running — wait for it to finish.", "info")
      return
    }
    state.busy = true
    try {
      const report = await rpc.push({
        sessionIds: [id],
        ...(state.fileMode !== undefined ? { fileMode: state.fileMode } : {}),
      })
      reportToast("Push", report)
    } catch (err) {
      toast("opencode-sync push failed", rpcErrorMessage(err), "error")
    } finally {
      state.busy = false
    }
  }

  /**
   * After a pull: offer mapProject for every unmapped project (the server
   * enriches the skip reason with the manifest's projectKey), then retry the
   * SAME pull once. The select dialog is closed first so prompts own the UI.
   */
  async function handleUnmapped(report: SyncReport, ids: string[] | undefined): Promise<void> {
    const unmapped = unmappedSkips(report)
    if (unmapped.length === 0) return
    const keyless = unmapped.filter((u) => u.projectKey === undefined)
    if (keyless.length > 0) {
      toast(
        "opencode-sync",
        `${keyless.length} session(s) skipped: project not mapped on this machine and the ` +
          "project key is unknown. Map the project manually, then pull again.",
        "warning",
      )
    }
    const mappable = unmapped.filter(
      (u): u is { id: string; projectKey: string } => u.projectKey !== undefined,
    )
    if (mappable.length === 0) return
    ctx.ui.dialog.clear()
    let mappedAny = false
    for (const u of mappable) {
      const dir = await ctx.ui.dialog.prompt({
        title: `opencode-sync: map project ${u.projectKey}`,
        description:
          `Session ${shortId(u.id)} was skipped on pull: project "${u.projectKey}" has no ` +
          "directory on this machine. Enter the local directory for it (Esc skips).",
        value: ctx.location?.directory,
      })
      if (dir === undefined || dir.trim() === "") continue
      try {
        const out = await rpc.mapProject({ projectKey: u.projectKey, directory: dir.trim() })
        if (out.ok) {
          mappedAny = true
          toast("opencode-sync", `Mapped project ${u.projectKey} → ${dir.trim()}.`, "success")
        } else {
          toast("opencode-sync", `Mapping project ${u.projectKey} did not succeed.`, "warning")
        }
      } catch (err) {
        toast("opencode-sync mapProject failed", rpcErrorMessage(err), "error")
      }
    }
    if (!mappedAny) return
    try {
      const retry = await rpc.pull(ids !== undefined ? { sessionIds: ids } : {})
      reportToast("Pull", retry)
    } catch (err) {
      toast("opencode-sync pull retry failed", rpcErrorMessage(err), "error")
    }
  }

  async function doPull(ids: string[] | undefined): Promise<void> {
    if (state.busy) {
      toast("opencode-sync", "A sync is already running — wait for it to finish.", "info")
      return
    }
    state.busy = true
    try {
      const report = await rpc.pull(ids !== undefined ? { sessionIds: ids } : {})
      if (isEmptyReport(report) && ids !== undefined) {
        toast(
          "opencode-sync",
          "No incoming updates matched the selected conversation (it may not be in the central repo yet).",
          "info",
        )
      } else {
        reportToast("Pull", report)
      }
      await handleUnmapped(report, ids)
    } catch (err) {
      toast("opencode-sync pull failed", rpcErrorMessage(err), "error")
    } finally {
      state.busy = false
    }
  }

  function toggleFileMode(): void {
    state.fileMode = nextFileMode(state.fileMode)
    toast(
      "opencode-sync file mode",
      `Push now collects files: ${fileModeLabel(state.fileMode)}` +
        (state.fileMode === undefined ? " (the central repo's configured default)" : "") +
        ".",
      "info",
    )
  }

  /** `/ocsync`: status gate, then the single-select sync dialog. */
  async function openSync(): Promise<void> {
    let status: StatusOutput
    try {
      status = await rpc.status({})
    } catch (err) {
      toast("opencode-sync status failed", rpcErrorMessage(err), "error")
      return
    }
    if (!status.configured) {
      toast("opencode-sync", "Central repo not initialized on this machine — starting init.", "info")
      await runInit()
      return
    }
    let sessions: SessionInfo[]
    try {
      sessions = (await rpc.listSessions({})).sessions
    } catch (err) {
      toast("opencode-sync listSessions failed", rpcErrorMessage(err), "error")
      return
    }
    const selected = await ctx.ui.dialog.select<string>({
      title: `opencode-sync — files: ${fileModeLabel(state.fileMode)}`,
      placeholder:
        "Highlight a conversation: Push (p) / Pull (l) sync it AND its child sessions; " +
        "Pull all (a) fetches everything incoming; f toggles file mode; Enter pushes; Esc closes.",
      options: buildSessionOptions(sessions),
      actions: [
        {
          bind: "p",
          title: "Push",
          side: "right",
          selection: "required",
          onTrigger: (id) => {
            void doPush(id)
          },
        },
        {
          bind: "l",
          title: "Pull",
          side: "right",
          selection: "required",
          onTrigger: (id) => {
            void doPull([id])
          },
        },
        {
          bind: "a",
          title: "Pull all",
          side: "right",
          selection: "none",
          onTrigger: () => {
            void doPull(undefined)
          },
        },
        {
          bind: "f",
          title: "File mode",
          side: "left",
          selection: "none",
          onTrigger: () => toggleFileMode(),
        },
      ],
    })
    // Enter submits the highlighted row: treat it as Push (the primary action).
    if (selected !== undefined) await doPush(selected)
  }

  async function dispatch(input?: string): Promise<void> {
    try {
      if ((input ?? "").trim() === "init") {
        await runInit()
        return
      }
      await openSync()
    } catch (err) {
      // Last-resort guard: a host dialog/RPC rejection never escapes silently.
      toast("opencode-sync", rpcErrorMessage(err), "error")
    }
  }

  /** Fire-and-forget with a catch: no unhandled rejection can escape a command. */
  function fire(promise: Promise<void>): void {
    promise.catch((err) => toast("opencode-sync", rpcErrorMessage(err), "error"))
  }

  ctx.keymap.layer(() => ({
    commands: [
      {
        id: "opencode-sync.sync",
        title: "Sync conversations (opencode-sync)",
        description:
          "Push/pull the selected conversation and its child sessions via the central repo. /ocsync init initializes.",
        group: "opencode-sync",
        palette: true,
        slash: { name: "ocsync", arguments: true },
        run: (input?: string) => {
          fire(dispatch(input))
        },
      },
      {
        id: "opencode-sync.init",
        title: "Initialize opencode-sync central repo",
        description: "Create/clone the central sync repo and record this machine's identity.",
        group: "opencode-sync",
        palette: true,
        run: () => {
          fire(runInit())
        },
      },
    ],
  }))
}
