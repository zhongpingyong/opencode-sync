/**
 * Pure helpers and types for the opencode-sync Desktop GUI shell.
 *
 * No host/runtime imports live here: every function is unit-testable with
 * `bun:test` and consumed by `init.ts`. Shapes mirror
 * the RPC contract in `src/rpc.ts` / core types in `src/core/types.ts` so the
 * GUI folder stays self-contained when OpenCode Desktop loads it.
 */

export type FileMode = "session" | "directory"

export type SessionInfo = {
  id: string
  title: string
  updated: number
  created: number
  projectId: string
  directory: string
  parentID?: string
}

export type SyncReport = {
  pushed: string[]
  pulled: string[]
  skipped: { id: string; reason: string }[]
  errors: { id: string; error: string }[]
}

export type StatusOutput = {
  configured: boolean
  repoDir: string
  machineId: string
}

export type InitOutput = {
  ok: boolean
  repoDir: string
  machineId: string
  message: string
  warnings: string[]
}

export type ListSessionsOutput = { sessions: SessionInfo[] }
export type MapProjectOutput = { ok: boolean }

export type InitInput = {
  repoUrl?: string
  repoDir?: string
  sanitize?: boolean
}

export type ResultTone = "info" | "success" | "warning" | "error"

export type SessionRow = {
  id: string
  title: string
  description: string
  help: string
  updated: number
  directory: string
}

export type UnmappedSkip = { id: string; projectKey?: string }

export type UnmappedProject = {
  projectKey: string
  ids: string[]
}

export type UnmappedGroups = {
  keyless: string[]
  projects: UnmappedProject[]
}

export type ReportOutcome = {
  tone: ResultTone
  title: string
  lines: string[]
  toastTone: ResultTone
  toastTitle: string
  toastMessage: string
}

/** Structural subset of the Desktop `ServerResponse` returned by `Server.RpcAsync`. */
export type ServerResponseLike = {
  ok: boolean
  status: number
  json?: unknown
  text?: string
  error?: string
}

export type RpcResult<T> = { ok: true; value: T } | { ok: false; error: string }

/**
 * Injected translator so this module stays pure: `init.ts` passes the host
 * `I18n.T`, tests pass a catalog-backed function. Keys resolve against
 * `gui/locales/<id>.json`; `{{name}}` placeholders come from `args`.
 */
export type Translate = (key: string, args?: Record<string, string | number>) => string

const pad = (n: number): string => String(n).padStart(2, "0")

/** Epoch ms -> "YYYY-MM-DD HH:mm" in local time; no locale/ICU dependence. */
export function formatUpdated(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Last path component of a directory, tolerating both / and \ separators. */
export function projectLabel(directory: string): string {
  const trimmed = directory.replace(/[\\/]+$/, "")
  const i = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"))
  const base = i >= 0 ? trimmed.slice(i + 1) : trimmed
  return base === "" ? directory : base
}

/** Shortened session id for toasts and detail lines (ids are long). */
export function shortId(id: string): string {
  return id.length <= 20 ? id : `${id.slice(0, 17)}…`
}

/** Ellipsis truncation that keeps at most `max` characters. */
export function truncate(text: string, max: number): string {
  if (max <= 0) return ""
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/**
 * Rows for the multi-select conversation list: title + updated + project
 * label, newest first (display title, updated timestamp, then id).
 */
export function buildSessionRows(sessions: readonly SessionInfo[], t: Translate): SessionRow[] {
  return sessions
    .map((s) => ({
      updated: s.updated,
      row: {
        id: s.id,
        title: s.title.trim() === "" ? t("session.untitled") : s.title,
        description: `${formatUpdated(s.updated)} · ${projectLabel(s.directory)}`,
        help: s.directory,
        updated: s.updated,
        directory: s.directory,
      },
    }))
    .sort(
      (a, b) =>
        b.updated - a.updated ||
        a.row.title.localeCompare(b.row.title) ||
        (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0),
    )
    .map((x) => x.row)
}

export function isEmptyReport(report: SyncReport): boolean {
  return (
    report.pushed.length + report.pulled.length + report.skipped.length + report.errors.length === 0
  )
}

/**
 * File-mode toggle cycle: undefined (the central repo's configured default)
 * -> "session" -> "directory" -> undefined.
 */
export function nextFileMode(current: FileMode | undefined): FileMode | undefined {
  if (current === undefined) return "session"
  if (current === "session") return "directory"
  return undefined
}

export function fileModeLabel(mode: FileMode | undefined, t: Translate): string {
  return mode === undefined ? t("fileMode.default") : mode
}

export function fileModeDescription(mode: FileMode | undefined, t: Translate): string {
  const label = fileModeLabel(mode, t)
  return mode === undefined
    ? t("fileMode.descDefault", { mode: label })
    : t("fileMode.desc", { mode: label })
}

export function parseCommandInput(input?: string): "init" | "sync" {
  return (input ?? "").trim().toLowerCase() === "init" ? "init" : "sync"
}

/** Build the init RPC input: trim fields, omit empty ones, send sanitize only when true. */
export function buildInitInput(repoUrl: string, repoDir: string, sanitize: boolean): InitInput {
  const url = repoUrl.trim()
  const dir = repoDir.trim()
  return {
    ...(url !== "" ? { repoUrl: url } : {}),
    ...(dir !== "" ? { repoDir: dir } : {}),
    ...(sanitize ? { sanitize: true } : {}),
  }
}

export type ToastDetail = { title: string; message: string }

const MAX_DETAILS = 3
const MAX_DETAIL_TEXT = 80
const MAX_INLINE_DETAILS = 20
const MAX_INLINE_DETAIL_TEXT = 240

function detailLines(
  items: { id: string; text: string }[],
  kind: "skipped" | "error",
  t: Translate,
): string[] {
  const detailKey = kind === "skipped" ? "report.toastSkipped" : "report.toastError"
  const moreKey = kind === "skipped" ? "report.moreSkipped" : "report.moreError"
  const lines = items.slice(0, MAX_DETAILS).map((x) => {
    const text = truncate(x.text, MAX_DETAIL_TEXT)
    const args: Record<string, string | number> =
      kind === "skipped"
        ? { id: shortId(x.id), reason: text }
        : { id: shortId(x.id), error: text }
    return t(detailKey, args)
  })
  if (items.length > MAX_DETAILS) lines.push(t(moreKey, { count: items.length - MAX_DETAILS }))
  return lines
}

/**
 * SyncReport -> inline result + toast text. Global constraint: skipped/errors
 * are never silently lost (counts plus inline detail lines; toast keeps the
 * first few details on one line). For a selected Pull with an empty report,
 * an info message explains that nothing incoming matched the selection.
 */
export function describeSyncReport(
  kind: "Push" | "Pull",
  report: SyncReport,
  t: Translate,
  options?: { selectedOnly?: boolean },
): ReportOutcome {
  if (kind === "Pull" && options?.selectedOnly === true && isEmptyReport(report)) {
    const message = t("report.selectedEmpty")
    return {
      tone: "info",
      title: t("report.title.Pull"),
      lines: [message],
      toastTone: "info",
      toastTitle: "opencode-sync",
      toastMessage: message,
    }
  }

  const counts = t("report.counts", {
    pushed: report.pushed.length,
    pulled: report.pulled.length,
    skipped: report.skipped.length,
    errors: report.errors.length,
  })
  const toastDetails = [
    ...detailLines(
      report.skipped.map((s) => ({ id: s.id, text: s.reason })),
      "skipped",
      t,
    ),
    ...detailLines(
      report.errors.map((e) => ({ id: e.id, text: e.error })),
      "error",
      t,
    ),
  ]
  const inlineDetails = [
    ...report.skipped.map((s) =>
      t("report.skippedDetail", {
        id: shortId(s.id),
        reason: truncate(s.reason, MAX_INLINE_DETAIL_TEXT),
      }),
    ),
    ...report.errors.map((e) =>
      t("report.errorDetail", {
        id: shortId(e.id),
        error: truncate(e.error, MAX_INLINE_DETAIL_TEXT),
      }),
    ),
  ]
  const shownInline = inlineDetails.slice(0, MAX_INLINE_DETAILS)
  if (inlineDetails.length > MAX_INLINE_DETAILS) {
    shownInline.push(t("report.moreInline", { count: inlineDetails.length - MAX_INLINE_DETAILS }))
  }

  const tone: ResultTone =
    report.errors.length > 0 ? "error" : report.skipped.length > 0 ? "warning" : "success"
  const title = t(kind === "Push" ? "report.title.Push" : "report.title.Pull")
  return {
    tone,
    title,
    lines: [counts, ...shownInline],
    toastTone: tone,
    toastTitle: title,
    toastMessage: [counts, ...toastDetails].join("; "),
  }
}

/**
 * Stored outcome inputs. The dialog keeps these (not resolved strings) so a
 * live interface-language switch re-resolves every line in the new locale.
 * Server-provided messages/warnings pass through untranslated.
 */
export type OutcomeSource =
  | { tag: "sync"; kind: "Push" | "Pull"; report: SyncReport; selectedOnly: boolean }
  | { tag: "error"; titleKey: string; message: string }
  | { tag: "initComplete"; message: string; warnings: string[]; repoDir: string }
  | { tag: "initNotComplete"; message: string; warnings: string[] }

/** Extra inline lines appended to an outcome (kept as keys/ids, resolved late). */
export type ExtraLine =
  | { tag: "message"; key: string; args?: Record<string, string | number> }
  | { tag: "keyless"; ids: string[] }

function initResultLines(message: string, warnings: readonly string[]): string[] {
  const lines: string[] = []
  if (message !== "") lines.push(message)
  for (const warning of warnings) lines.push(warning)
  return lines
}

/** Resolve a stored outcome (plus extra lines) against the current locale. */
export function resolveOutcome(
  source: OutcomeSource,
  extraLines: readonly ExtraLine[],
  t: Translate,
): ReportOutcome {
  let outcome: ReportOutcome
  if (source.tag === "sync") {
    outcome = describeSyncReport(
      source.kind,
      source.report,
      t,
      source.kind === "Pull" ? { selectedOnly: source.selectedOnly } : undefined,
    )
  } else if (source.tag === "error") {
    const title = t(source.titleKey)
    outcome = {
      tone: "error",
      title,
      lines: [source.message],
      toastTone: "error",
      toastTitle: title,
      toastMessage: source.message,
    }
  } else if (source.tag === "initNotComplete") {
    const lines = initResultLines(source.message, source.warnings)
    outcome = {
      tone: "warning",
      title: t("init.notComplete"),
      lines: lines.length > 0 ? lines : [t("init.notCompleteServer")],
      toastTone: "warning",
      toastTitle: t("init.notComplete"),
      toastMessage: source.message !== "" ? source.message : t("init.notCompleteToast"),
    }
  } else {
    const lines = initResultLines(source.message, source.warnings)
    const ready = t("init.ready", { repoDir: source.repoDir })
    outcome = {
      tone: "success",
      title: t("init.complete"),
      lines: lines.length > 0 ? lines : [ready],
      toastTone: "success",
      toastTitle: t("toast.initialized"),
      toastMessage: source.message !== "" ? source.message : ready,
    }
  }
  if (extraLines.length > 0) {
    outcome.lines = [
      ...outcome.lines,
      ...extraLines.map((line) =>
        line.tag === "keyless" ? keylessUnmappedLine(line.ids, t) : t(line.key, line.args),
      ),
    ]
  }
  return outcome
}

/**
 * Unmapped-project skips, deduped by project key. The server enriches the
 * engine's bare `unmapped-project` reason to `unmapped-project:<projectKey>`
 * (manifest lookup) so the UI can offer mapProject without asking the user
 * for an opaque key. A bare reason (key unknown) is kept without a key.
 */
export function unmappedSkips(report: SyncReport): UnmappedSkip[] {
  const out: UnmappedSkip[] = []
  const seen = new Set<string>()
  for (const s of report.skipped) {
    if (s.reason !== "unmapped-project" && !s.reason.startsWith("unmapped-project:")) continue
    const rawKey = s.reason.startsWith("unmapped-project:")
      ? s.reason.slice("unmapped-project:".length)
      : ""
    const projectKey = rawKey === "" ? undefined : rawKey
    // Dedup the same (id, projectKey) pair only; several conversations can
    // share one project key and all of them stay in that project's group.
    const dedupKey = `${projectKey ?? ""}|${s.id}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    out.push({ id: s.id, projectKey })
  }
  return out
}

/** Group unmapped skips by project key (insertion order preserved). */
export function groupUnmapped(skips: readonly UnmappedSkip[]): UnmappedGroups {
  const keyless: string[] = []
  const keylessSeen = new Set<string>()
  const projects: UnmappedProject[] = []
  const byKey = new Map<string, UnmappedProject>()

  for (const skip of skips) {
    if (skip.projectKey === undefined) {
      if (!keylessSeen.has(skip.id)) {
        keylessSeen.add(skip.id)
        keyless.push(skip.id)
      }
      continue
    }
    let project = byKey.get(skip.projectKey)
    if (project === undefined) {
      project = { projectKey: skip.projectKey, ids: [] }
      byKey.set(skip.projectKey, project)
      projects.push(project)
    }
    if (!project.ids.includes(skip.id)) project.ids.push(skip.id)
  }

  return { keyless, projects }
}

/** Merge two project lists, deduping by projectKey and id and preserving order. */
export function mergeUnmappedProjects(
  first: readonly UnmappedProject[],
  second: readonly UnmappedProject[],
): UnmappedProject[] {
  const out: UnmappedProject[] = []
  const byKey = new Map<string, UnmappedProject>()
  for (const source of [first, second]) {
    for (const item of source) {
      let target = byKey.get(item.projectKey)
      if (target === undefined) {
        target = { projectKey: item.projectKey, ids: [] }
        byKey.set(item.projectKey, target)
        out.push(target)
      }
      for (const id of item.ids) {
        if (!target.ids.includes(id)) target.ids.push(id)
      }
    }
  }
  return out
}

/** Inline warning line for skips whose project key is unknown (cannot mapProject). */
export function keylessUnmappedLine(ids: readonly string[], t: Translate): string {
  const shown = ids
    .slice(0, 3)
    .map(shortId)
    .join(", ")
  const more = ids.length > 3 ? t("unmapped.moreSuffix", { count: ids.length - 3 }) : ""
  return t("unmapped.keyless", { count: ids.length, ids: `${shown}${more}` })
}

/** Inline prompt line listing projects that still need a local folder mapping. */
export function unmappedPromptLine(projects: readonly UnmappedProject[], t: Translate): string {
  return t("unmapped.prompt", { projects: projects.map((p) => p.projectKey).join(", ") })
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

/**
 * GUI `Server.RpcAsync` returns the RPC endpoint's HTTP body (`{ output }`)
 * as `res.json`; accept a bare output too so both shapes stay harmless.
 */
export function extractRpcOutput<T>(json: unknown): T | undefined {
  if (json === null || json === undefined) return undefined
  if (typeof json === "object" && "output" in json) {
    return (json as { output?: T | null }).output ?? undefined
  }
  return json as T
}

/**
 * Human-readable message from a failed `Server.RpcAsync` response:
 * server `RpcError` (`data.message` / `message`), then transport `error`,
 * then a compact single-line `text` fallback.
 */
export function rpcErrorMessage(res: ServerResponseLike, t: Translate): string {
  const json = res.json
  if (json !== null && typeof json === "object") {
    const obj = json as Record<string, unknown>
    const data = obj.data
    if (data !== null && typeof data === "object") {
      const fromData = nonEmptyString((data as Record<string, unknown>).message)
      if (fromData !== undefined) return fromData
    }
    const fromMessage = nonEmptyString(obj.message)
    if (fromMessage !== undefined) return fromMessage
    const fromError = nonEmptyString(obj.error)
    if (fromError !== undefined) return fromError
  }
  const transportError = nonEmptyString(res.error)
  if (transportError !== undefined) return transportError
  const text = nonEmptyString(res.text)
  if (text !== undefined) return truncate(text.replace(/\s+/g, " "), 300)
  return res.status > 0
    ? t("rpc.httpStatus", { status: res.status })
    : t("rpc.unreachable")
}

/** Decode a `Server.RpcAsync` response into the controller's typed result. */
export function decodeRpcResponse<T>(res: ServerResponseLike, t: Translate): RpcResult<T> {
  if (res.ok) {
    const value = extractRpcOutput<T>(res.json)
    if (value === undefined || value === null) {
      return { ok: false, error: t("rpc.empty") }
    }
    return { ok: true, value }
  }
  return { ok: false, error: rpcErrorMessage(res, t) }
}
