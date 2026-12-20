import { existsSync } from "node:fs"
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
  exists: (file: string) => boolean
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
 * Scan PATH for a directly-spawnable binary. On Windows only `.exe` counts:
 * `run` uses execFile without a shell, which cannot launch `.cmd`/`.bat` shims.
 */
function findOnPath({ platform, env, exists }: CliPathDeps): string | undefined {
  const p = pathFor(platform)
  const exts = platform === "win32" ? [".exe"] : [""]
  for (const dir of (env.PATH ?? "").split(p.delimiter)) {
    if (!dir) continue
    for (const name of ["opencode", "opencode-cli"]) {
      for (const ext of exts) {
        const file = p.join(dir, name + ext)
        if (exists(file)) return file
      }
    }
  }
  return undefined
}

/** Resolve the CLI from injected environment facts; throws if nothing exists. */
export function resolveOpencodeCliPath(deps: CliPathDeps): string {
  const candidates = installCandidates(deps)
  for (const file of candidates) {
    if (deps.exists(file)) return file
  }
  const onPath = findOnPath(deps)
  if (onPath) return onPath
  throw new Error(
    "opencode CLI not found. Install OpenCode (https://opencode.ai) or put " +
      "`opencode`/`opencode-cli` on PATH. Checked: " +
      candidates.join(", ") +
      " and PATH entries.",
  )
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
    exists: existsSync,
  })
}