import { execFile } from "node:child_process"
import { promisify } from "node:util"
import type { RunFn } from "./types"

const execFileAsync = promisify(execFile)

/**
 * Run a command with an argument array (never a shell string).
 * Resolves with { code, stdout, stderr } on success AND on non-zero exit;
 * rejects when no numeric exit code is available — spawn failure (e.g.
 * missing binary) or a signal-killed child — preserving the original error
 * as the cause.
 */
export const run: RunFn = async (cmd, args, opts) => {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd: opts?.cwd,
      windowsHide: true,
      // Session export JSON can be large; the 1 MB default would kill the child.
      maxBuffer: 64 * 1024 * 1024,
    })
    return { code: 0, stdout, stderr }
  } catch (err) {
    const e = err as {
      code?: number | string
      stdout?: string
      stderr?: string
      message?: string
    }
    // A numeric code means the process ran and exited non-zero.
    if (typeof e.code === "number") {
      return { code: e.code, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }
    }
    throw new Error(`Failed to execute "${cmd}": ${e.message ?? String(err)}`, { cause: err })
  }
}
