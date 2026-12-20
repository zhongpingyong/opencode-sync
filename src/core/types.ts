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

/**
 * Dependency bundle for the sync engine (Task 8). Every collaborator is
 * injected so the engine is pure orchestration, unit-testable headlessly with
 * fakes (no real CLI/git). Function signatures mirror the core modules minus
 * their RunFn/exec injection; the server part (Task 9) wires them to
 * `ctx.session` + cli/git/config.
 */
export type SyncDeps = {
  /** Central repo working dir: manifest.json, sync.config.json, projects/. */
  repoDir: string
  /** This machine's stable id, used for localId and per-machine dir mappings. */
  machineId: string
  /**
   * LOCAL, non-committed backup root — must NOT be inside repoDir (the engine
   * enforces this). Subdirs: `sessions/` (replaced conversation copies),
   * `files/` (pre-overwrite file backups), `scratch/` (transient exports).
   */
  backupDir: string
  listSessions: (directory: string) => Promise<SessionInfo[]>
  /** Root + ALL descendants of rootId, root first (parents before children). */
  sessionTree: (rootId: string) => Promise<SessionInfo[]>
  exportSession: (id: string, sanitize?: boolean) => Promise<ExportBundle>
  /** Import preserves the bundle's info.id; duplicates reject (verified v2.6.6). */
  importSession: (file: string, directory: string) => Promise<{ id: string }>
  /** Deletes the session AND its child sessions (verified v2.6.6). */
  deleteSession: (id: string) => Promise<void>
  isRunning: (id: string) => Promise<boolean>
  /** LIVE current `updated` (epoch ms) of a local session; undefined when absent. */
  liveUpdated: (id: string) => Promise<number | undefined>
  extractWrittenPaths: (bundle: ExportBundle) => string[]
  collectFiles: (paths: string[], projectDir: string, destDir: string) => Promise<string[]>
  collectDirectory: (projectDir: string, destDir: string, ignores: string[]) => Promise<string[]>
  restoreFilesAdditive: (
    relPaths: string[],
    srcDir: string,
    destDir: string,
    backupDir: string,
  ) => Promise<{ restored: string[]; backedUp: string[] }>
  backupFile: (filePath: string, backupDir: string) => Promise<string | null>
  readManifest: (repoDir: string) => Promise<Manifest>
  writeManifest: (repoDir: string, m: Manifest) => Promise<void>
  readConfig: (repoDir: string) => Promise<SyncConfig>
  writeConfig: (repoDir: string, c: SyncConfig) => Promise<void>
  resolveProjectDir: (config: SyncConfig, projectKey: string, machineId: string) => string | undefined
  git: {
    pull: (dir: string) => Promise<void>
    add: (dir: string, paths: string[]) => Promise<void>
    commit: (dir: string, msg: string) => Promise<void>
    push: (dir: string) => Promise<void>
    status: (dir: string) => Promise<string>
  }
}
