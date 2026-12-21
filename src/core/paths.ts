import { statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

/**
 * Injectable environment so the resolver can be unit-tested for any platform
 * without touching the real filesystem (same DI style as the exec wrapper).
 */
export type CliPathDeps = {
  platform: NodeJS.Platform
  env: Record<string, string | undefined>
  home: string
  /** True only for an existing REGULAR file (a dir named `opencode` doesn't count). */
  isFile: (file: string) => boolean
}

/** Path semantics follow the *target* platform, not the host running the code. */
function pathFor(platform: NodeJS.Platform): typeof path {
  return platform === "win32" ? path.win32 : path.posix
}

/** Known desktop/installer locations, best-effort per platform. */
function installCandidates({ platform, env, home }: CliPathDeps): string[] {
  const p = pathFor(platform)
  if (platform === "win32") {
    const local = env.LOCALAPPDATA ?? p.join(home, "AppData", "Local")
    return [p.join(local, "Programs", "ai.opencode.desktop", "opencode-cli.exe")]
  }
  if (platform === "darwin") {
    return [
      "/Applications/OpenCode.app/Contents/Resources/opencode-cli",
      "/Applications/OpenCode.app/Contents/MacOS/opencode-cli",
      p.join(home, ".opencode", "bin", "opencode"),
    ]
  }
  return [
    p.join(home, ".opencode", "bin", "opencode"),
    p.join(home, ".local", "bin", "opencode-cli"),
    "/opt/OpenCode/opencode-cli",
  ]
}

/**
 * PATH entries for the target platform: split on its delimiter, trimmed, and
 * unquoted — Windows PATH entries may be wrapped in double quotes
 * (`"C:\Program Files\tool"`), which would otherwise never match a real path.
 */
function pathDirs({ platform, env }: CliPathDeps): string[] {
  const p = pathFor(platform)
  return (env.PATH ?? "")
    .split(p.delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
    .filter((dir) => dir !== "")
}

/**
 * Scan PATH for a directly-spawnable binary. On Windows only `.exe` counts:
 * `run` uses execFile without a shell, which cannot launch `.cmd`/`.bat` shims.
 */
function findOnPath(deps: CliPathDeps): string | undefined {
  const p = pathFor(deps.platform)
  const exts = deps.platform === "win32" ? [".exe"] : [""]
  for (const dir of pathDirs(deps)) {
    for (const name of ["opencode", "opencode-cli"]) {
      for (const ext of exts) {
        const file = p.join(dir, name + ext)
        if (deps.isFile(file)) return file
      }
    }
  }
  return undefined
}

/** Resolve the CLI from injected environment facts; throws if nothing exists. */
export function resolveOpencodeCliPath(deps: CliPathDeps): string {
  const candidates = installCandidates(deps)
  for (const file of candidates) {
    if (deps.isFile(file)) return file
  }
  const onPath = findOnPath(deps)
  if (onPath) return onPath
  const dirs = pathDirs(deps)
  throw new Error(
    "opencode CLI not found. Install OpenCode (https://opencode.ai) or put " +
      "`opencode`/`opencode-cli` on PATH. Checked install locations: " +
      candidates.join(", ") +
      "; PATH dirs: " +
      (dirs.length > 0 ? dirs.join(", ") : "(PATH is empty)") +
      ".",
  )
}

/** Default candidate check: an existing REGULAR file, never a directory. */
function isRegularFile(file: string): boolean {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

/**
 * Locate the opencode CLI: known desktop install locations first, then
 * `opencode`/`opencode-cli` on PATH. Cross-platform; no author-specific paths.
 */
export function opencodeCliPath(): string {
  return resolveOpencodeCliPath({
    platform: process.platform,
    env: process.env,
    home: homedir(),
    isFile: isRegularFile,
  })
}
