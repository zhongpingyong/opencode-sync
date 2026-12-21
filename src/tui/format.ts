/**
 * Pure formatting/selection helpers for the opencode-sync TUI (Task 10).
 *
 * No TUI runtime imports here: everything is unit-testable headlessly with
 * bun:test. Shapes mirror `@opencode/plugin/tui` `DialogSelectOption` /
 * `ToastOptions` (verified against the installed 2.6.6 dist/tui/context.d.ts)
 * but stay structural so this module never loads the Solid-based TUI entry.
 */
import type { FileMode, SessionInfo, SyncReport } from "../core/types"

/** One sync-dialog row; structurally a `DialogSelectOption<string>`. */
export type SessionOption = {
  title: string
  value: string
  description: string
  footer: string
}

export type ToastVariant = "info" | "success" | "warning" | "error"
export type ReportToast = { title: string; message: string; variant: ToastVariant }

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

/**
 * Dialog rows for top-level conversations: title + updated + project label,
 * newest first. The value is the session id; selecting a root syncs its whole
 * child tree (the server/engine handles the tree, never the TUI).
 */
export function buildSessionOptions(sessions: readonly SessionInfo[]): SessionOption[] {
  // Sort by the DISPLAY title (empty titles render as "(untitled)"), so the
  // tie-break order matches what the user sees, not the raw empty string.
  return sessions
    .map((s) => ({
      updated: s.updated,
      id: s.id,
      option: {
        title: s.title.trim() === "" ? "(untitled)" : s.title,
        value: s.id,
        description: `${formatUpdated(s.updated)} · ${projectLabel(s.directory)}`,
        footer: s.directory,
      },
    }))
    .sort(
      (a, b) =>
        b.updated - a.updated ||
        a.option.title.localeCompare(b.option.title) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    .map((x) => x.option)
}

/** Shortened session id for toast detail lines (ids are long, toasts are not). */
export function shortId(id: string): string {
  return id.length <= 20 ? id : `${id.slice(0, 17)}…`
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

const MAX_DETAILS = 3
const MAX_DETAIL_TEXT = 80

function detailLines(items: { id: string; text: string }[], label: string): string[] {
  const lines = items
    .slice(0, MAX_DETAILS)
    .map((x) => `${label} ${shortId(x.id)}: ${truncate(x.text, MAX_DETAIL_TEXT)}`)
  if (items.length > MAX_DETAILS) lines.push(`…and ${items.length - MAX_DETAILS} more ${label}`)
  return lines
}

export function isEmptyReport(report: SyncReport): boolean {
  return (
    report.pushed.length + report.pulled.length + report.skipped.length + report.errors.length === 0
  )
}

/**
 * SyncReport -> toast. Global constraint: never silently lose a conversation —
 * skipped/errors are ALWAYS surfaced (counts plus up to 3 detail lines each).
 * Single-line message (toast rendering of newlines is not guaranteed).
 * Variant: errors outrank skips; a clean run is success.
 */
export function formatSyncReport(kind: "Push" | "Pull", report: SyncReport): ReportToast {
  const parts = [
    `${report.pushed.length} pushed, ${report.pulled.length} pulled, ` +
      `${report.skipped.length} skipped, ${report.errors.length} errors`,
    ...detailLines(
      report.skipped.map((s) => ({ id: s.id, text: s.reason })),
      "skipped",
    ),
    ...detailLines(
      report.errors.map((e) => ({ id: e.id, text: e.error })),
      "error",
    ),
  ]
  const variant: ToastVariant =
    report.errors.length > 0 ? "error" : report.skipped.length > 0 ? "warning" : "success"
  return { title: `${kind} complete`, message: parts.join("; "), variant }
}

/**
 * File-mode toggle cycle: undefined (the central repo's configured default)
 * -> "session" -> "directory" -> undefined. An explicit mode is sent with
 * push; undefined leaves the server's config.fileMode in charge.
 */
export function nextFileMode(current: FileMode | undefined): FileMode | undefined {
  if (current === undefined) return "session"
  if (current === "session") return "directory"
  return undefined
}

export function fileModeLabel(mode: FileMode | undefined): string {
  return mode === undefined ? "repo default" : mode
}

/**
 * RPC failures arrive as THROWN PLAIN OBJECTS `{type, message, data?}` — not
 * Error instances (verified in @opencode/client dist makeRpc). Handle both.
 */
export function rpcErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "object" && err !== null && "message" in err) {
    const m = (err as { message?: unknown }).message
    if (typeof m === "string" && m !== "") return m
  }
  return String(err)
}

export type UnmappedSkip = { id: string; projectKey?: string }

/**
 * Unmapped-project skips, deduped by project key. The server enriches the
 * engine's bare `unmapped-project` reason to `unmapped-project:<projectKey>`
 * (manifest lookup) so the TUI can offer mapProject without asking the user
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
    const dedupKey = projectKey ?? `id:${s.id}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    out.push({ id: s.id, projectKey })
  }
  return out
}
