/**
 * opencode-sync Desktop window half (OpenCode GUI plugin contract 1.22).
 *
 * Registers the `/ocsync` slash command (plus a palette command) and a modal
 * dialog shell. Every backend call goes through
 * `Server.RpcAsync("opencode-sync", method, input, { directory })` to the
 * existing server RPC contract in `src/rpc.ts`:
 *   status, init, listSessions, push, pull, mapProject.
 *
 * Views:
 * - init form: central repo URL, local repo dir, sanitize flag.
 * - sync view: current repo status, multi-select conversation list,
 *   Push selected / Pull selected / Pull all / Refresh / Files mode cycle.
 *   When a Pull skips sessions for unmapped projects, each project gets an
 *   inline directory field; "Map & retry Pull" calls `mapProject` for each and
 *   retries the same Pull (same session ids, or all when it was Pull all).
 *
 * UI rules honored here:
 * - Render callbacks are synchronous; async work runs in `task.spawn`.
 * - After mutating local state read by render, `changed.Fire()` asks the
 *   window to redraw; the memo version includes every editor version read.
 * - Field text lives in `ctx.CreateEditor` objects owned by this setup.
 * - Paths in this folder are loaded by Desktop only from the plugin folder;
 *   `./logic` is a local module in the same folder (self-contained).
 */
import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import {
  buildInitInput,
  buildSessionRows,
  decodeRpcResponse,
  describeSyncReport,
  fileModeDescription,
  fileModeLabel,
  groupUnmapped,
  keylessUnmappedLine,
  nextFileMode,
  parseCommandInput,
  unmappedPromptLine,
  unmappedSkips,
} from "./logic"
import type {
  FileMode,
  InitOutput,
  ListSessionsOutput,
  MapProjectOutput,
  ReportOutcome,
  ResultTone,
  RpcResult,
  SessionInfo,
  SessionRow,
  StatusOutput,
  SyncReport,
} from "./logic"

type ViewName = "sync" | "init"
type BusyKind = "push" | "pull" | "pullAll" | "init" | "map" | null
type BadgeVariant = "neutral" | "accent" | "subtle" | "warning" | "danger" | "success"

/** One unmapped project awaiting a local directory in the dialog. */
type UnmappedDraft = {
  projectKey: string
  ids: string[]
  /** Index into the fixed `mapEditors` pool created during setup. */
  slot: number
  error: string
}

/** Unmapped groups past the fixed pool: shown as a manual-mapping note. */
type UnmappedOverflow = { projectKey: string; count: number }

/** Everything the dialog renders from (not reactive by itself: Fire `changed`). */
type ShellState = {
  view: ViewName
  /** Bumped whenever a load starts or the dialog closes, so late answers drop. */
  attempt: number
  status: StatusOutput | null
  sessions: SessionRow[]
  selected: Set<string>
  fileMode: FileMode | undefined
  loading: boolean
  busy: boolean
  busyKind: BusyKind
  error: string
  outcome: ReportOutcome | null
  unmapped: UnmappedDraft[]
  unmappedOverflow: UnmappedOverflow[]
  /** The session ids of the Pull waiting on project mapping; undefined = Pull all. */
  unmappedRetryIds: string[] | undefined
  initHint: string
  sanitize: boolean
}

const RPC_ID = "opencode-sync"
/** How many unmapped projects get an inline directory field at once. */
const MAP_SLOTS = 8

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Dialog = ctx.GetService("Dialog")
  const Toast = ctx.GetService("Toast")
  const Composer = ctx.GetService("Composer")
  const Sessions = ctx.GetService("Sessions")

  const changed = ctx.CreateSignal()
  // Fixed setup order keeps hot-reload editor identity stable: the two form
  // fields first, then one local-directory field per unmapped-project slot.
  const repoUrlEditor = ctx.CreateEditor("")
  const repoDirEditor = ctx.CreateEditor("")
  const mapEditors = Array.from({ length: MAP_SLOTS }, () => ctx.CreateEditor(""))

  const state: ShellState = {
    view: "sync",
    attempt: 0,
    status: null,
    sessions: [],
    selected: new Set(),
    fileMode: undefined,
    loading: false,
    busy: false,
    busyKind: null,
    error: "",
    outcome: null,
    unmapped: [],
    unmappedOverflow: [],
    unmappedRetryIds: undefined,
    initHint: "",
    sanitize: false,
  }

  // ---------------------------------------------------------------------------
  // Small helpers (no render side effects)
  // ---------------------------------------------------------------------------

  function editorText(editor: Editor): string {
    const text = editor.Text()
    return typeof text === "string" ? text : ""
  }

  function errorText(err: unknown): string {
    if (err instanceof Error && err.message !== "") return err.message
    if (err !== null && typeof err === "object" && "message" in err) {
      const message = (err as { message?: unknown }).message
      if (typeof message === "string" && message !== "") return message
    }
    const text = String(err)
    return text !== "" ? text : "Unknown error"
  }

  /**
   * Workspace folder the dialog acts on: the composer's folder, falling back
   * to the routed session's directory. Passed as the RPC request location so
   * server handlers resolve relative paths and listSessions against it.
   */
  function currentDirectory(): string {
    try {
      const dir = Composer.Directory()
      if (typeof dir === "string" && dir.trim() !== "") return dir
    } catch {
      // Composer may be unavailable on some screens; try the routed session.
    }
    try {
      const routed = Sessions.Routed()
      if (routed !== null && typeof routed.directory === "string" && routed.directory.trim() !== "") {
        return routed.directory
      }
    } catch {
      // No routed session is fine: fall back to the server's default location.
    }
    return ""
  }

  /** One RPC round trip: never throws, returns the decoded output or an error. */
  async function callRpc<T>(method: string, input: unknown, directory: string): Promise<RpcResult<T>> {
    try {
      const options = directory !== "" ? { directory } : undefined
      const res = await Server.RpcAsync<T, unknown>(RPC_ID, method, input, options)
      return decodeRpcResponse<T>(res)
    } catch (err) {
      return { ok: false, error: errorText(err) }
    }
  }

  /** Fire-and-forget async entry with a last-resort error toast. */
  function spawn(fn: () => Promise<void>): void {
    task.spawn(async () => {
      try {
        await fn()
      } catch (err) {
        const message = errorText(err)
        state.loading = false
        state.busy = false
        state.busyKind = null
        state.error = message
        changed.Fire()
        Toast.Error("opencode-sync", message)
      }
    })
  }

  // ---------------------------------------------------------------------------
  // Outcome / toast helpers
  // ---------------------------------------------------------------------------

  function showToast(outcome: ReportOutcome): void {
    if (outcome.toastTone === "success") {
      Toast.Success(outcome.toastTitle, outcome.toastMessage)
    } else if (outcome.toastTone === "error") {
      Toast.Error(outcome.toastTitle, outcome.toastMessage)
    } else {
      Toast.Info(outcome.toastTitle, outcome.toastMessage)
    }
  }

  function showError(title: string, message: string): void {
    const outcome: ReportOutcome = {
      tone: "error",
      title,
      lines: [message],
      toastTone: "error",
      toastTitle: title,
      toastMessage: message,
    }
    state.outcome = outcome
    showToast(outcome)
  }

  function applySyncReport(kind: "Push" | "Pull", report: SyncReport, selectedOnly: boolean): void {
    const outcome = describeSyncReport(
      kind,
      report,
      kind === "Pull" ? { selectedOnly } : undefined,
    )
    state.outcome = outcome
    showToast(outcome)
  }

  // ---------------------------------------------------------------------------
  // State transitions
  // ---------------------------------------------------------------------------

  function applySessions(sessions: readonly SessionInfo[]): void {
    state.sessions = buildSessionRows(sessions)
    if (state.selected.size === 0) return
    const present = new Set(state.sessions.map((row) => row.id))
    const next = new Set<string>()
    for (const id of state.selected) {
      if (present.has(id)) next.add(id)
    }
    state.selected = next
  }

  function setSelected(id: string, checked: boolean): void {
    if (checked) state.selected.add(id)
    else state.selected.delete(id)
    changed.Fire()
  }

  function selectAll(): void {
    state.selected = new Set(state.sessions.map((row) => row.id))
    changed.Fire()
  }

  function clearSelection(): void {
    if (state.selected.size === 0) return
    state.selected = new Set()
    changed.Fire()
  }

  function toggleFileMode(): void {
    if (state.busy || state.loading) return
    state.fileMode = nextFileMode(state.fileMode)
    changed.Fire()
    Toast.Info("opencode-sync file mode", fileModeDescription(state.fileMode))
  }

  /** Reset transient dialog state when the host closes the dialog. */
  function resetOnDismiss(): void {
    state.attempt += 1
    state.loading = false
    state.error = ""
    state.outcome = null
    state.unmapped = []
    state.unmappedOverflow = []
    state.unmappedRetryIds = undefined
    state.initHint = ""
    state.sessions = []
    state.selected = new Set()
    state.status = null
    state.view = "sync"
    changed.Fire()
  }

  // ---------------------------------------------------------------------------
  // Loading status + conversations
  // ---------------------------------------------------------------------------

  async function loadAll(): Promise<void> {
    const attempt = state.attempt + 1
    state.attempt = attempt
    state.loading = true
    state.error = ""
    changed.Fire()

    if (!Server.IsLive()) {
      if (state.attempt !== attempt) return
      state.loading = false
      changed.Fire()
      return
    }

    const directory = currentDirectory()
    const statusRes = await callRpc<StatusOutput>("status", {}, directory)
    if (state.attempt !== attempt) return
    if (!statusRes.ok) {
      state.loading = false
      state.error = statusRes.error
      changed.Fire()
      Toast.Error("opencode-sync status failed", statusRes.error)
      return
    }

    state.status = statusRes.value
    if (!statusRes.value.configured) {
      state.loading = false
      state.view = "init"
      state.sessions = []
      state.selected = new Set()
      state.error = ""
      state.outcome = null
      state.unmapped = []
      state.unmappedOverflow = []
      state.unmappedRetryIds = undefined
      state.initHint =
        "Central repo not initialized on this machine yet — fill in the form below to set it up."
      if (statusRes.value.repoDir !== "" && editorText(repoDirEditor).trim() === "") {
        repoDirEditor.SetText(statusRes.value.repoDir)
      }
      changed.Fire()
      Toast.Info("opencode-sync", "Central repo not initialized — finish setup in the dialog.")
      return
    }

    const sessionsRes = await callRpc<ListSessionsOutput>("listSessions", {}, directory)
    if (state.attempt !== attempt) return
    state.loading = false
    if (!sessionsRes.ok) {
      state.error = sessionsRes.error
      changed.Fire()
      Toast.Error("opencode-sync listSessions failed", sessionsRes.error)
      return
    }
    applySessions(sessionsRes.value.sessions)
    state.error = ""
    changed.Fire()
  }

  /** After a Push/Pull: refresh the rows, keeping the outcome block intact. */
  async function refreshSessionsQuietly(): Promise<void> {
    if (!Server.IsLive()) return
    const res = await callRpc<ListSessionsOutput>("listSessions", {}, currentDirectory())
    if (!res.ok) {
      if (state.outcome !== null) {
        state.outcome.lines.push(`Conversations list could not refresh: ${res.error}`)
      }
      changed.Fire()
      return
    }
    applySessions(res.value.sessions)
    changed.Fire()
  }

  /** After a successful init: switch to sync view and load conversations. */
  async function loadSessionsAfterInit(): Promise<void> {
    const attempt = state.attempt + 1
    state.attempt = attempt
    state.loading = true
    changed.Fire()

    const res = await callRpc<ListSessionsOutput>("listSessions", {}, currentDirectory())
    if (state.attempt !== attempt) return
    state.loading = false
    if (!res.ok) {
      state.error = res.error
      if (state.outcome !== null) {
        state.outcome.lines.push(`Conversations list could not load: ${res.error}`)
      }
      changed.Fire()
      Toast.Error("opencode-sync listSessions failed", res.error)
      return
    }
    applySessions(res.value.sessions)
    state.error = ""
    changed.Fire()
  }

  // ---------------------------------------------------------------------------
  // Push / Pull / unmapped-project mapping / Init
  // ---------------------------------------------------------------------------

  async function doPush(): Promise<void> {
    if (state.busy) return
    const ids = Array.from(state.selected)
    if (ids.length === 0) return
    state.busy = true
    state.busyKind = "push"
    state.error = ""
    changed.Fire()
    try {
      const input: { sessionIds: string[]; fileMode?: FileMode } = { sessionIds: ids }
      if (state.fileMode !== undefined) input.fileMode = state.fileMode
      const res = await callRpc<SyncReport>("push", input, currentDirectory())
      if (!res.ok) {
        showError("Push failed", res.error)
        return
      }
      applySyncReport("Push", res.value, false)
      await refreshSessionsQuietly()
    } finally {
      state.busy = false
      state.busyKind = null
      changed.Fire()
    }
  }

  /** Rebuild unmapped drafts from a Pull report and remember what to retry. */
  function applyUnmapped(
    report: SyncReport,
    ids: string[] | undefined,
    failedErrors?: Map<string, string>,
  ): void {
    const skips = unmappedSkips(report)
    if (skips.length === 0) {
      state.unmapped = []
      state.unmappedOverflow = []
      state.unmappedRetryIds = undefined
      return
    }
    const groups = groupUnmapped(skips)
    if (groups.keyless.length > 0) {
      // No projectKey in the manifest: the inline dialog cannot map it.
      const line = keylessUnmappedLine(groups.keyless)
      if (state.outcome !== null) state.outcome.lines.push(line)
      Toast.Info("opencode-sync", line)
    }
    if (groups.projects.length === 0) {
      state.unmapped = []
      state.unmappedOverflow = []
      state.unmappedRetryIds = undefined
      return
    }
    const defaultDir = currentDirectory()
    const previous = new Map(state.unmapped.map((draft) => [draft.projectKey, draft]))
    const usedSlots = new Set<number>()
    const next: UnmappedDraft[] = []
    // Projects already awaiting a directory keep their slot and typed text:
    // a failed map call or mapping a sibling project must not wipe the input.
    for (const project of groups.projects) {
      const draft = previous.get(project.projectKey)
      if (draft === undefined || usedSlots.has(draft.slot)) continue
      usedSlots.add(draft.slot)
      next.push({
        projectKey: project.projectKey,
        ids: project.ids.slice(),
        slot: draft.slot,
        error: failedErrors?.get(project.projectKey) ?? draft.error,
      })
    }
    // New projects take the remaining slots, prefilled with the current folder.
    for (const project of groups.projects) {
      if (next.some((draft) => draft.projectKey === project.projectKey)) continue
      let slot = 0
      while (slot < MAP_SLOTS && usedSlots.has(slot)) slot += 1
      if (slot >= MAP_SLOTS) break
      usedSlots.add(slot)
      mapEditors[slot].SetText(defaultDir)
      next.push({
        projectKey: project.projectKey,
        ids: project.ids.slice(),
        slot,
        error: failedErrors?.get(project.projectKey) ?? "",
      })
    }
    next.sort(
      (a, b) =>
        groups.projects.findIndex((p) => p.projectKey === a.projectKey) -
        groups.projects.findIndex((p) => p.projectKey === b.projectKey),
    )
    state.unmappedRetryIds = ids
    state.unmapped = next
    state.unmappedOverflow = groups.projects
      .filter((project) => !next.some((draft) => draft.projectKey === project.projectKey))
      .map((project) => ({ projectKey: project.projectKey, count: project.ids.length }))
  }

  /**
   * Run a Pull RPC and apply the report. On RPC failure the outcome turns into
   * an error and `state.unmapped` is left untouched (so a failed retry keeps
   * the drafts the user already filled in).
   */
  async function runPull(
    ids: string[] | undefined,
    failureTitle: string,
    failedErrors?: Map<string, string>,
  ): Promise<boolean> {
    const input: { sessionIds?: string[] } = ids !== undefined ? { sessionIds: ids } : {}
    const res = await callRpc<SyncReport>("pull", input, currentDirectory())
    if (!res.ok) {
      showError(failureTitle, res.error)
      return false
    }
    applySyncReport("Pull", res.value, ids !== undefined)
    applyUnmapped(res.value, ids, failedErrors)
    return true
  }

  async function doPull(ids: string[] | undefined, kind: "pull" | "pullAll"): Promise<void> {
    if (state.busy) return
    if (ids !== undefined && ids.length === 0) return
    state.busy = true
    state.busyKind = kind
    state.error = ""
    state.unmapped = []
    state.unmappedOverflow = []
    state.unmappedRetryIds = undefined
    changed.Fire()
    try {
      const ok = await runPull(ids, kind === "pullAll" ? "Pull all failed" : "Pull failed")
      if (ok) await refreshSessionsQuietly()
    } finally {
      state.busy = false
      state.busyKind = null
      changed.Fire()
    }
  }

  /** Map every pending project, then retry the original Pull once. */
  async function submitUnmapped(): Promise<void> {
    if (state.busy) return
    const drafts = state.unmapped
    if (drafts.length === 0) return

    let hasEmpty = false
    for (const draft of drafts) {
      draft.error =
        editorText(mapEditors[draft.slot]).trim() === "" ? "Enter a local directory." : ""
      if (draft.error !== "") hasEmpty = true
    }
    if (hasEmpty) {
      changed.Fire()
      Toast.Error("Map & retry Pull", "Enter a local directory for every unmapped project.")
      return
    }

    state.busy = true
    state.busyKind = "map"
    changed.Fire()
    try {
      const failedErrors = new Map<string, string>()
      let mappedAny = false
      for (const draft of drafts) {
        const directory = editorText(mapEditors[draft.slot]).trim()
        const res = await callRpc<MapProjectOutput>(
          "mapProject",
          { projectKey: draft.projectKey, directory },
          currentDirectory(),
        )
        if (res.ok && res.value.ok === true) {
          mappedAny = true
          draft.error = ""
          Toast.Success(`Mapped project ${draft.projectKey}`, directory)
        } else {
          const message = res.ok ? "The server did not confirm the mapping." : res.error
          failedErrors.set(draft.projectKey, message)
          draft.error = message
          Toast.Error(`Mapping project ${draft.projectKey} failed`, message)
        }
      }
      // Keep failed drafts (with their errors) visible; mapped ones drop out.
      state.unmapped = drafts.filter((draft) => failedErrors.has(draft.projectKey))
      changed.Fire()
      if (!mappedAny) return

      await runPull(state.unmappedRetryIds, "Pull retry failed", failedErrors)
      await refreshSessionsQuietly()
    } finally {
      state.busy = false
      state.busyKind = null
      changed.Fire()
    }
  }

  async function submitInit(): Promise<void> {
    if (state.busy) return
    if (!Server.IsLive()) {
      showError("Init failed", "The OpenCode server is offline. Reconnect and try again.")
      changed.Fire()
      return
    }
    const input = buildInitInput(
      editorText(repoUrlEditor),
      editorText(repoDirEditor),
      state.sanitize,
    )
    state.busy = true
    state.busyKind = "init"
    state.error = ""
    state.initHint = ""
    changed.Fire()
    try {
      const res = await callRpc<InitOutput>("init", input, currentDirectory())
      if (!res.ok) {
        showError("Init failed", res.error)
        return
      }
      const out = res.value
      const warnings = Array.isArray(out.warnings)
        ? out.warnings.filter((w) => typeof w === "string" && w.trim() !== "")
        : []
      const lines: string[] = []
      if (typeof out.message === "string" && out.message.trim() !== "") lines.push(out.message)
      for (const warning of warnings) lines.push(warning)

      if (!out.ok) {
        const outcome: ReportOutcome = {
          tone: "warning",
          title: "Init did not complete",
          lines: lines.length > 0 ? lines : ["The server reported that init did not complete."],
          toastTone: "warning",
          toastTitle: "Init did not complete",
          toastMessage:
            typeof out.message === "string" && out.message.trim() !== ""
              ? out.message
              : "Initialization did not complete.",
        }
        state.outcome = outcome
        showToast(outcome)
        return
      }

      state.status = {
        configured: true,
        repoDir: out.repoDir,
        machineId: out.machineId,
      }
      state.view = "sync"
      state.sessions = []
      state.selected = new Set()
      state.error = ""
      state.unmapped = []
      state.unmappedOverflow = []
      state.unmappedRetryIds = undefined
      const outcome: ReportOutcome = {
        tone: "success",
        title: "Initialization complete",
        lines: lines.length > 0 ? lines : [`Central repo ready at ${out.repoDir}.`],
        toastTone: "success",
        toastTitle: "opencode-sync initialized",
        toastMessage:
          typeof out.message === "string" && out.message.trim() !== ""
            ? out.message
            : `Central repo ready at ${out.repoDir}.`,
      }
      state.outcome = outcome
      Toast.Success(outcome.toastTitle, outcome.toastMessage)
      if (warnings.length > 0) Toast.Info("opencode-sync", warnings.join(" · "))
      changed.Fire()
      // The repo is configured now: release busy before showing the list spinner.
      state.busy = false
      state.busyKind = null
      await loadSessionsAfterInit()
    } finally {
      state.busy = false
      state.busyKind = null
      changed.Fire()
    }
  }

  // ---------------------------------------------------------------------------
  // Open entry points for commands
  // ---------------------------------------------------------------------------

  /** `/ocsync` (default): fresh sync view; loads status then conversations. */
  function openSync(): void {
    state.view = "sync"
    state.status = null
    state.sessions = []
    state.selected = new Set()
    state.loading = false
    state.error = ""
    state.outcome = null
    state.unmapped = []
    state.unmappedOverflow = []
    state.unmappedRetryIds = undefined
    state.initHint = ""
    Dialog.Open("sync")
    changed.Fire()
    spawn(loadAll)
  }

  /** `/ocsync init` (and the palette command): open the init form directly. */
  function openInit(): void {
    const attempt = state.attempt + 1
    state.attempt = attempt
    state.view = "init"
    state.loading = false
    state.error = ""
    state.outcome = null
    state.unmapped = []
    state.unmappedOverflow = []
    state.unmappedRetryIds = undefined
    state.initHint = ""
    state.status = null
    state.sessions = []
    state.selected = new Set()
    Dialog.Open("sync")
    changed.Fire()
    // Quietly fetch status so the form can show/prefill an existing config.
    task.spawn(async () => {
      if (!Server.IsLive()) return
      const res = await callRpc<StatusOutput>("status", {}, currentDirectory())
      if (state.attempt !== attempt || state.view !== "init") return
      if (!res.ok) return
      state.status = res.value
      if (res.value.configured && res.value.repoDir !== "" && editorText(repoDirEditor).trim() === "") {
        repoDirEditor.SetText(res.value.repoDir)
      }
      changed.Fire()
    })
  }

  // Connection changes can affect Server.IsLive()/button states while the dialog is open.
  Server.Connected.Connect(() => {
    if (Dialog.IsOpen("sync")) changed.Fire()
  })

  // ---------------------------------------------------------------------------
  // Render (synchronous; only reads state + editor versions)
  // ---------------------------------------------------------------------------

  function toneBadge(tone: ResultTone): { label: string; variant: BadgeVariant } {
    if (tone === "success") return { label: "success", variant: "success" }
    if (tone === "warning") return { label: "warning", variant: "warning" }
    if (tone === "error") return { label: "error", variant: "danger" }
    return { label: "info", variant: "neutral" }
  }

  function toneBorder(tone: ResultTone): "border-weak" | "status-success" | "status-warning" | "status-danger" {
    if (tone === "success") return "status-success"
    if (tone === "warning") return "status-warning"
    if (tone === "error") return "status-danger"
    return "border-weak"
  }

  function renderOutcome(key: string, outcome: ReportOutcome): UiNode {
    const badge = toneBadge(outcome.tone)
    const lineNodes = outcome.lines.map((line, index) =>
      ui.text(line, {
        key: `${key}-line-${index}`,
        size: 12,
        color: "text-weak",
        wrap: true,
      }),
    )
    return ui.col(
      {
        key,
        w: "full",
        gap: 4,
        px: 12,
        py: 10,
        radius: 8,
        fill: "surface-1",
        border: toneBorder(outcome.tone),
      },
      [
        ui.row({ key: `${key}-head`, w: "full", gap: 8, align: "center" }, [
          ui.badge({ key: `${key}-badge`, text: badge.label, variant: badge.variant }),
          ui.text(outcome.title, {
            key: `${key}-title`,
            size: 13,
            weight: "semibold",
            color: "text-strong",
            grow: 1,
            wrap: true,
          }),
        ]),
        ...lineNodes,
      ],
    )
  }

  function offlineOutcome(): ReportOutcome {
    const message = "The OpenCode server is offline. Reconnect to load or sync conversations."
    return {
      tone: "warning",
      title: "Server offline",
      lines: [message],
      toastTone: "warning",
      toastTitle: "Server offline",
      toastMessage: message,
    }
  }

  function renderStatusRow(): UiNode | null {
    const status = state.status
    if (status === null) return null
    const hasDir = typeof status.repoDir === "string" && status.repoDir !== ""
    const hasMachine = typeof status.machineId === "string" && status.machineId !== ""
    return ui.row(
      { key: "ocsync-status", w: "full", gap: 8, align: "center", wrap: true },
      [
        ui.badge({
          key: "ocsync-status-badge",
          text: status.configured ? "configured" : "not configured",
          variant: status.configured ? "success" : "warning",
        }),
        ui.text(hasDir ? status.repoDir : "(no local repo directory)", {
          key: "ocsync-status-dir",
          size: 12,
          color: "text-weak",
          mono: true,
          truncate: true,
          grow: 1,
          help: hasDir ? status.repoDir : undefined,
        }),
        ui.text(hasMachine ? `machine ${status.machineId}` : "machine unknown", {
          key: "ocsync-status-machine",
          size: 11.5,
          color: "text-weaker",
          noWrap: true,
        }),
      ],
    )
  }

  function renderUnmapped(view: View, live: boolean): UiNode {
    const projects = state.unmapped
    const projectNodes = projects.map((draft) => {
      const count = draft.ids.length
      return ui.col({ key: `ocsync-map-${draft.projectKey}`, w: "full", gap: 4 }, [
        ui.text(
          `Project ${draft.projectKey} · ${count} conversation${count === 1 ? "" : "s"} skipped`,
          {
            key: `ocsync-map-title-${draft.projectKey}`,
            size: 12,
            weight: "medium",
            color: "text-base",
            wrap: true,
          },
        ),
        ui.field({
          key: `ocsync-map-field-${draft.projectKey}`,
          editor: mapEditors[draft.slot],
          placeholder: "Local directory for this project",
          mono: true,
          invalid: draft.error !== "",
          disabled: state.busy,
          w: "full",
        }),
        draft.error !== ""
          ? ui.text(draft.error, {
              key: `ocsync-map-err-${draft.projectKey}`,
              size: 11.5,
              color: "status-danger",
              wrap: true,
            })
          : ui.text("Local folder on this machine for this project.", {
              key: `ocsync-map-hint-${draft.projectKey}`,
              size: 11.5,
              color: "text-weak",
              wrap: true,
            }),
      ])
    })
    const overflow = state.unmappedOverflow
    const overflowNodes =
      overflow.length === 0
        ? []
        : [
            ui.text(
              `More unmapped projects than this dialog can map at once: ${overflow
                .map((project) => `${project.projectKey} (${project.count})`)
                .join(", ")}. Add these to sync.config.json (projects) manually, then Pull again.`,
              {
                key: "ocsync-unmapped-overflow",
                size: 11.5,
                color: "status-warning",
                wrap: true,
              },
            ),
          ]
    return ui.col(
      {
        key: "ocsync-unmapped",
        w: "full",
        gap: 8,
        px: 12,
        py: 10,
        radius: 8,
        fill: "surface-1",
        border: "status-warning",
      },
      [
        ui.row({ key: "ocsync-unmapped-head", w: "full", gap: 8, align: "start" }, [
          ui.badge({ key: "ocsync-unmapped-badge", text: "mapping needed", variant: "warning" }),
          ui.text(unmappedPromptLine(projects), {
            key: "ocsync-unmapped-title",
            size: 12,
            weight: "medium",
            color: "text-base",
            grow: 1,
            wrap: true,
          }),
        ]),
        ...projectNodes,
        ...overflowNodes,
        ui.row(
          { key: "ocsync-unmapped-actions", w: "full", gap: 8, align: "center", justify: "end" },
          [
            ui.button({
              key: "ocsync-map-retry",
              text: "Map & retry Pull",
              icon: "check",
              variant: "primary",
              disabled: state.busy || state.loading || !live,
              loading: state.busyKind === "map",
              onPress: view.Handler(() => {
                spawn(submitUnmapped)
              }),
            }),
          ],
        ),
      ],
    )
  }

  function renderSyncBody(view: View, live: boolean): UiNode {
    const children: (UiNode | null | undefined | false)[] = []
    children.push(renderStatusRow())
    if (!live) children.push(renderOutcome("ocsync-offline", offlineOutcome()))
    if (state.error !== "") {
      const outcome: ReportOutcome = {
        tone: "error",
        title: "Load failed",
        lines: [state.error],
        toastTone: "error",
        toastTitle: "Load failed",
        toastMessage: state.error,
      }
      children.push(renderOutcome("ocsync-error", outcome))
    }
    if (state.outcome !== null) children.push(renderOutcome("ocsync-outcome", state.outcome))
    if (state.unmapped.length > 0) children.push(renderUnmapped(view, live))

    if (state.loading && state.sessions.length === 0 && state.error === "") {
      children.push(
        ui.row({ key: "ocsync-loading", w: "full", gap: 8, align: "center", py: 12 }, [
          ui.loader({ key: "ocsync-loading-spinner", size: 14 }),
          ui.text("Loading conversations…", {
            key: "ocsync-loading-text",
            size: 12,
            color: "text-weak",
          }),
        ]),
      )
    } else {
      children.push(renderSessionList(view))
    }

    return ui.col(
      {
        key: "ocsync-body",
        w: "full",
        grow: 1,
        minH: 0,
        px: 16,
        pt: 4,
        pb: 12,
        gap: 10,
        scrollY: true,
      },
      children,
    )
  }

  function renderSessionList(view: View): UiNode {
    const header = ui.row(
      {
        key: "ocsync-list-header",
        w: "full",
        gap: 8,
        align: "center",
        justify: "between",
      },
      [
        ui.row({ key: "ocsync-list-heading", gap: 8, align: "center", grow: 1 }, [
          ui.text("Conversations", {
            key: "ocsync-list-title",
            size: 12,
            weight: "semibold",
            color: "text-strong",
          }),
          ui.text(`${state.sessions.length}`, {
            key: "ocsync-list-count",
            size: 11.5,
            color: "text-weaker",
          }),
          state.selected.size > 0
            ? ui.badge({
                key: "ocsync-list-selected-count",
                text: `${state.selected.size} selected`,
                variant: "accent",
              })
            : null,
        ]),
        ui.row({ key: "ocsync-list-actions", gap: 4, align: "center" }, [
          ui.button({
            key: "ocsync-select-all",
            text: "Select all",
            variant: "ghost",
            size: "small",
            disabled: state.busy || state.loading || state.sessions.length === 0,
            onPress: view.Handler(() => {
              selectAll()
            }),
          }),
          ui.button({
            key: "ocsync-clear-selection",
            text: "Clear",
            variant: "ghost",
            size: "small",
            disabled: state.busy || state.loading || state.selected.size === 0,
            onPress: view.Handler(() => {
              clearSelection()
            }),
          }),
        ]),
      ],
    )

    if (state.sessions.length === 0) {
      const where = currentDirectory()
      return ui.col({ key: "ocsync-list-empty-wrap", w: "full", gap: 6 }, [
        header,
        ui.col(
          {
            key: "ocsync-list-empty",
            w: "full",
            gap: 4,
            px: 12,
            py: 16,
            align: "center",
            fill: "surface-1",
            border: "border-weak",
            radius: 8,
          },
          [
            ui.text("No conversations found", {
              key: "ocsync-empty-title",
              size: 13,
              weight: "medium",
              color: "text-base",
            }),
            ui.text(
              where !== ""
                ? `Listed from ${where}. Use Pull all to import incoming conversations from the central repo.`
                : "Use Pull all to import incoming conversations from the central repo.",
              {
                key: "ocsync-empty-desc",
                size: 11.5,
                color: "text-weak",
                textAlign: "center",
                wrap: true,
              },
            ),
          ],
        ),
      ])
    }

    const rows = state.sessions.map((row) =>
      ui.checkbox({
        key: row.id,
        w: "full",
        text: row.title,
        description: row.description,
        help: row.help,
        checked: state.selected.has(row.id),
        surface: "layer-1",
        disabled: state.busy || state.loading,
        onChange: view.Handler((event) => {
          setSelected(row.id, event.checked === true)
        }),
      }),
    )

    return ui.col({ key: "ocsync-list-wrap", w: "full", gap: 6 }, [
      header,
      ui.col(
        {
          key: "ocsync-list",
          w: "full",
          gap: 2,
          px: 6,
          py: 6,
          fill: "surface-1",
          border: "border-weak",
          radius: 8,
        },
        rows,
      ),
    ])
  }

  function renderSyncFooter(view: View, live: boolean): UiNode {
    const selectedCount = state.selected.size
    const blocked = state.busy || state.loading || !live
    return ui.row(
      {
        key: "ocsync-sync-footer",
        w: "full",
        px: 16,
        py: 12,
        gap: 8,
        align: "center",
        justify: "between",
        wrap: true,
        shrink: false,
      },
      [
        ui.row({ key: "ocsync-sync-footer-left", gap: 8, align: "center", wrap: true }, [
          ui.button({
            key: "ocsync-file-mode",
            text: `Files: ${fileModeLabel(state.fileMode)}`,
            icon: "folder",
            variant: "neutral",
            disabled: blocked,
            help: fileModeDescription(state.fileMode),
            onPress: view.Handler(() => {
              toggleFileMode()
            }),
          }),
          ui.button({
            key: "ocsync-refresh",
            text: "Refresh",
            icon: "refresh",
            variant: "ghost",
            disabled: state.busy || state.loading || !live,
            loading: state.loading && state.busyKind === null,
            help: "Reload repo status and the conversation list.",
            onPress: view.Handler(() => {
              spawn(loadAll)
            }),
          }),
        ]),
        ui.row({ key: "ocsync-sync-footer-right", gap: 8, align: "center", wrap: true }, [
          ui.button({
            key: "ocsync-pull-all",
            text: "Pull all",
            icon: "download",
            variant: "neutral",
            disabled: blocked,
            loading: state.busyKind === "pullAll",
            help: "Fetch everything incoming from the central repo (imports new conversations and file updates).",
            onPress: view.Handler(() => {
              spawn(() => doPull(undefined, "pullAll"))
            }),
          }),
          ui.button({
            key: "ocsync-pull-selected",
            text: "Pull selected",
            icon: "download",
            variant: "neutral",
            disabled: blocked || selectedCount === 0,
            loading: state.busyKind === "pull",
            help: "Pull incoming updates for the selected conversations.",
            onPress: view.Handler(() => {
              spawn(() => doPull(Array.from(state.selected), "pull"))
            }),
          }),
          ui.button({
            key: "ocsync-push-selected",
            text: "Push selected",
            icon: "cloud-upload",
            variant: "primary",
            disabled: blocked || selectedCount === 0,
            loading: state.busyKind === "push",
            help: "Push the selected conversations (with their child sessions) and generated files.",
            onPress: view.Handler(() => {
              spawn(doPush)
            }),
          }),
        ]),
      ],
    )
  }

  function renderInitBody(view: View, live: boolean): UiNode {
    const children: (UiNode | null | undefined | false)[] = []
    if (!live) children.push(renderOutcome("ocsync-init-offline", offlineOutcome()))
    if (state.initHint !== "") {
      const hint: ReportOutcome = {
        tone: "info",
        title: "Setup needed",
        lines: [state.initHint],
        toastTone: "info",
        toastTitle: "opencode-sync",
        toastMessage: state.initHint,
      }
      children.push(renderOutcome("ocsync-init-hint", hint))
    }
    if (state.status !== null && state.status.configured) {
      const configured: ReportOutcome = {
        tone: "info",
        title: "Already initialized on this machine",
        lines: [
          `Local repo: ${state.status.repoDir}`,
          `Machine id: ${state.status.machineId}`,
          "Running init again is safe and resumable; it updates these settings without discarding synced data.",
        ],
        toastTone: "info",
        toastTitle: "opencode-sync",
        toastMessage: "Already initialized on this machine.",
      }
      children.push(renderOutcome("ocsync-init-configured", configured))
    }
    if (state.outcome !== null) children.push(renderOutcome("ocsync-init-outcome", state.outcome))

    children.push(
      ui.text(
        "Initialize the central sync repo on this machine. Use a PRIVATE repo (for example a private GitHub repository): synced conversations and generated files can contain sensitive content.",
        {
          key: "ocsync-init-intro",
          size: 12,
          color: "text-weak",
          wrap: true,
        },
      ),
      ui.col({ key: "ocsync-init-url", w: "full", gap: 4 }, [
        ui.text("Central repo URL", {
          key: "ocsync-init-url-label",
          size: 12,
          weight: "medium",
          color: "text-strong",
        }),
        ui.field({
          key: "ocsync-init-url-field",
          editor: repoUrlEditor,
          placeholder: "git@github.com:you/opencode-sync.git",
          mono: true,
          disabled: state.busy,
          w: "full",
        }),
        ui.text(
          "Remote URL of a PRIVATE git repo. Leave empty for a local-only repo, or to keep the current remote when re-running init.",
          {
            key: "ocsync-init-url-help",
            size: 11.5,
            color: "text-weak",
            wrap: true,
          },
        ),
      ]),
      ui.col({ key: "ocsync-init-dir", w: "full", gap: 4 }, [
        ui.text("Local repo directory (optional)", {
          key: "ocsync-init-dir-label",
          size: 12,
          weight: "medium",
          color: "text-strong",
        }),
        ui.field({
          key: "ocsync-init-dir-field",
          editor: repoDirEditor,
          placeholder: "~/.opencode-sync (default)",
          mono: true,
          disabled: state.busy,
          w: "full",
        }),
        ui.text(
          "Where the central repo lives on this machine. Relative paths resolve from the current project folder. Leave empty for the default (~/.opencode-sync).",
          {
            key: "ocsync-init-dir-help",
            size: 11.5,
            color: "text-weak",
            wrap: true,
          },
        ),
      ]),
      ui.checkbox({
        key: "ocsync-init-sanitize",
        text: "Sanitize exported conversations",
        description:
          "Redact sensitive content when exporting (recommended if the repo is shared; once enabled it stays on).",
        checked: state.sanitize,
        surface: "base",
        disabled: state.busy,
        onChange: view.Handler((event) => {
          state.sanitize = event.checked === true
          changed.Fire()
        }),
      }),
      ui.text(
        "Note: sync exports conversations and generated files into the central repo. Never use a public repo.",
        {
          key: "ocsync-init-note",
          size: 11.5,
          color: "text-weaker",
          wrap: true,
        },
      ),
    )

    return ui.col(
      {
        key: "ocsync-init-body",
        w: "full",
        grow: 1,
        minH: 0,
        px: 16,
        pt: 4,
        pb: 12,
        gap: 12,
        scrollY: true,
      },
      children,
    )
  }

  function renderInitFooter(view: View, live: boolean): UiNode {
    return ui.row(
      {
        key: "ocsync-init-footer",
        w: "full",
        px: 16,
        py: 12,
        gap: 8,
        align: "center",
        justify: "between",
        wrap: true,
        shrink: false,
      },
      [
        ui.text("Uses git and the opencode CLI; nothing is uploaded until you Push.", {
          key: "ocsync-init-footnote",
          size: 11,
          color: "text-weaker",
          grow: 1,
          wrap: true,
        }),
        ui.row({ key: "ocsync-init-footer-actions", gap: 8, align: "center" }, [
          ui.button({
            key: "ocsync-init-cancel",
            text: "Cancel",
            variant: "neutral",
            disabled: state.busy,
            onPress: view.Handler(() => {
              Dialog.Close()
            }),
          }),
          ui.button({
            key: "ocsync-init-submit",
            text: "Initialize",
            icon: "check",
            variant: "primary",
            disabled: state.busy || !live,
            loading: state.busyKind === "init",
            onPress: view.Handler(() => {
              spawn(submitInit)
            }),
          }),
        ]),
      ],
    )
  }

  function renderDialog(view: View): UiNode {
    const live = Server.IsLive()
    const isInit = state.view === "init"
    const header = ui.dialogHeader({
      key: "ocsync-header",
      title: "opencode-sync",
      description: isInit
        ? "Set up your private central repo on this machine."
        : "Sync conversations and their generated files through your private central repo.",
      wrapTitle: false,
    })
    const body = isInit ? renderInitBody(view, live) : renderSyncBody(view, live)
    const footer = isInit ? renderInitFooter(view, live) : renderSyncFooter(view, live)
    return ui.col({ key: "ocsync-root", w: "full", h: "full" }, [header, body, footer])
  }

  // ---------------------------------------------------------------------------
  // Register dialog + commands
  // ---------------------------------------------------------------------------

  ctx.AddDialog({
    id: "sync",
    title: "opencode-sync",
    size: "large",
    render: (view) => {
      const draftVersions = mapEditors.map((editor) => editor.Version()).join(".")
      const version = [
        changed.Version(),
        Server.IsLive() ? 1 : 0,
        repoUrlEditor.Version(),
        repoDirEditor.Version(),
        draftVersions,
      ].join("|")
      return view.Memo("ocsync-dialog", version, () => renderDialog(view))
    },
    onDismiss: () => {
      resetOnDismiss()
    },
  })

  ctx.AddCommand({
    id: "sync",
    title: "opencode-sync: Sync conversations",
    description:
      "Open the opencode-sync dialog to push/pull selected conversations and generated files through your central repo. Use '/ocsync init' to initialize.",
    keywords: "sync push pull repo backup conversations files",
    group: "opencode-sync",
    slash: { name: "ocsync", arguments: true },
    run: (input?: string) => {
      if (parseCommandInput(input) === "init") {
        openInit()
      } else {
        openSync()
      }
    },
  })

  ctx.AddCommand({
    id: "init",
    title: "opencode-sync: Initialize central repo",
    description: "Create or clone the central sync repo and record this machine's identity.",
    keywords: "init setup central repo",
    group: "opencode-sync",
    run: () => {
      openInit()
    },
  })
})
