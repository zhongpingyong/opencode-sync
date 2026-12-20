/** Shared data types for the opencode-sync core modules. */

/** A session as reported by the OpenCode CLI / client. */
export type SessionInfo = {
  id: string
  title: string
  updated: number
  created: number
  projectId: string
  directory: string
  parentID?: string
}

export type ContentPart = {
  type: string
  name?: string
  state?: { input?: Record<string, unknown>; [k: string]: unknown }
  [k: string]: unknown
}

export type SessionMessage = {
  id: string
  type: string
  content?: ContentPart[]
  [k: string]: unknown
}

/** Result of `opencode session export` for one session. */
export type ExportBundle = {
  info: { id: string; title: string; [k: string]: unknown }
  messages: SessionMessage[]
}

/** How files are collected for a session: tool write/edit paths, or a whole directory. */
export type FileMode = "session" | "directory"

export type ManifestEntry = {
  sourceId: string
  rootId: string
  projectKey: string
  updated: number
  localId: Record<string, string>
  files: string[]
  fileMode: FileMode
  parentSourceId?: string
}

/** Central-repo manifest tracking synced sessions across machines. */
export type Manifest = {
  version: 1
  sessions: Record<string, ManifestEntry>
}

export type ProjectMapping = {
  name: string
  dirs: Record<string, string>
}

export type SyncConfig = {
  version: 1
  machineId: string
  projects: Record<string, ProjectMapping>
  fileMode: FileMode
  sanitize: boolean
  ignores: string[]
}

export type PushInput = { sessionIds: string[]; fileMode?: FileMode }

export type PullInput = { sessionIds?: string[] }

export type SyncReport = {
  pushed: string[]
  pulled: string[]
  skipped: { id: string; reason: string }[]
  errors: { id: string; error: string }[]
}

/** Exec wrapper injected into core modules (cli, git) so they are testable headlessly. */
export type RunFn = (
  cmd: string,
  args: string[],
  opts?: { cwd?: string },
) => Promise<{ code: number; stdout: string; stderr: string }>
