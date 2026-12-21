import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import type { SyncConfig } from "./types"

const CONFIG_FILE = "sync.config.json"

/**
 * Documented defaults for a fresh central repo: no machine identity yet,
 * no project mappings, session-scoped file collection, no sanitization,
 * and the usual build/VCS noise ignored.
 */
function defaultConfig(): SyncConfig {
  return {
    version: 1,
    machineId: "",
    projects: {},
    fileMode: "session",
    sanitize: false,
    ignores: ["node_modules", ".git"],
  }
}

/**
 * Read `<repoDir>/sync.config.json`. Missing or empty/whitespace-only file ->
 * defaults. Invalid JSON throws: never silently discard user configuration.
 */
export async function readConfig(repoDir: string): Promise<SyncConfig> {
  let text: string
  try {
    text = await readFile(path.join(repoDir, CONFIG_FILE), "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return defaultConfig()
    throw err
  }
  if (text.trim() === "") return defaultConfig()
  return JSON.parse(text) as SyncConfig
}

/** Write the config as pretty JSON, creating `repoDir` if needed. */
export async function writeConfig(repoDir: string, c: SyncConfig): Promise<void> {
  await mkdir(repoDir, { recursive: true })
  await writeFile(path.join(repoDir, CONFIG_FILE), JSON.stringify(c, null, 2) + "\n", "utf8")
}

/** This machine's dir for a project; undefined when project or machine unmapped. */
export function resolveProjectDir(config: SyncConfig, projectKey: string, machineId: string): string | undefined {
  return config.projects[projectKey]?.dirs[machineId]
}

/**
 * Return a NEW config with `machineId -> dir` added for `projectKey`.
 * Other machines' dirs, other projects, and all other fields are preserved;
 * the input config is never mutated. A missing project entry is created with
 * `projectKey` as its name.
 */
export function setProjectDir(config: SyncConfig, projectKey: string, machineId: string, dir: string): SyncConfig {
  const existing = config.projects[projectKey]
  return {
    ...config,
    projects: {
      ...config.projects,
      [projectKey]: {
        name: existing?.name ?? projectKey,
        dirs: { ...existing?.dirs, [machineId]: dir },
      },
    },
  }
}
