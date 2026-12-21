import { test, expect } from "bun:test"
import { existsSync, statSync } from "node:fs"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { opencodeCliPath, resolveOpencodeCliPath, type CliPathDeps } from "../../src/core/paths"

/** Fake filesystem/platform so the resolver is testable hermetically on any OS. */
function deps(overrides: Partial<CliPathDeps> & { existing?: string[] }): CliPathDeps {
  const existing = new Set(overrides.existing ?? [])
  return {
    platform: overrides.platform ?? "linux",
    env: overrides.env ?? {},
    home: overrides.home ?? "/home/tester",
    isFile: (file) => existing.has(file),
  }
}

test("win32: prefers the known desktop install location over PATH", () => {
  const local = "C:\\Users\\tester\\AppData\\Local"
  const desktop = path.win32.join(local, "Programs", "ai.opencode.desktop", "opencode-cli.exe")
  const onPath = path.win32.join("C:\\bin", "opencode.exe")
  const d = deps({
    platform: "win32",
    home: "C:\\Users\\tester",
    env: { LOCALAPPDATA: local, PATH: "C:\\bin" },
    existing: [desktop, onPath],
  })
  expect(resolveOpencodeCliPath(d)).toBe(desktop)
})

test("win32: falls back to opencode.exe on PATH when the desktop install is absent", () => {
  const onPath = path.win32.join("C:\\bin", "opencode.exe")
  const d = deps({
    platform: "win32",
    home: "C:\\Users\\tester",
    env: { LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local", PATH: "C:\\other;C:\\bin" },
    existing: [onPath],
  })
  expect(resolveOpencodeCliPath(d)).toBe(onPath)
})

test("win32: falls back to opencode-cli.exe on PATH too", () => {
  const onPath = path.win32.join("C:\\bin", "opencode-cli.exe")
  const d = deps({
    platform: "win32",
    home: "C:\\Users\\tester",
    env: { PATH: "C:\\bin" },
    existing: [onPath],
  })
  expect(resolveOpencodeCliPath(d)).toBe(onPath)
})

test("win32: ignores .cmd shims on PATH (execFile cannot spawn them without a shell)", () => {
  const d = deps({
    platform: "win32",
    home: "C:\\Users\\tester",
    env: { PATH: "C:\\bin" },
    existing: [path.win32.join("C:\\bin", "opencode.cmd")],
  })
  expect(() => resolveOpencodeCliPath(d)).toThrow(/not found/i)
})

test("darwin: finds the desktop app bundle CLI", () => {
  const bundled = "/Applications/OpenCode.app/Contents/Resources/opencode-cli"
  const d = deps({ platform: "darwin", existing: [bundled] })
  expect(resolveOpencodeCliPath(d)).toBe(bundled)
})

test("linux: finds the ~/.opencode/bin install", () => {
  const installed = path.posix.join("/home/tester", ".opencode", "bin", "opencode")
  const d = deps({ platform: "linux", existing: [installed] })
  expect(resolveOpencodeCliPath(d)).toBe(installed)
})

test("posix: falls back to opencode on PATH", () => {
  const d = deps({
    platform: "linux",
    env: { PATH: "/usr/local/bin:/usr/bin" },
    existing: ["/usr/bin/opencode"],
  })
  expect(resolveOpencodeCliPath(d)).toBe("/usr/bin/opencode")
})

test("throws a clear actionable error when nothing is found", () => {
  const d = deps({ platform: "linux", env: { PATH: "/usr/bin" }, existing: [] })
  expect(() => resolveOpencodeCliPath(d)).toThrow(/opencode/i)
  expect(() => resolveOpencodeCliPath(d)).toThrow(/PATH/)
})

test("the not-found error names the scanned PATH dirs (actionable detail)", () => {
  const d = deps({ platform: "linux", env: { PATH: "/usr/bin:/opt/tools" }, existing: [] })
  let message = ""
  try {
    resolveOpencodeCliPath(d)
  } catch (err) {
    message = (err as Error).message
  }
  expect(message).toContain("/usr/bin")
  expect(message).toContain("/opt/tools")
})

test("win32: quoted PATH entries are unquoted before scanning", () => {
  const onPath = path.win32.join("C:\\my tools", "opencode.exe")
  const d = deps({
    platform: "win32",
    home: "C:\\Users\\tester",
    env: { PATH: '"C:\\my tools";C:\\other' },
    existing: [onPath],
  })
  expect(resolveOpencodeCliPath(d)).toBe(onPath)
})

test("a candidate that is a DIRECTORY does not count (statSync().isFile semantics)", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "ocsync-paths-"))
  try {
    // A directory named like the binary must not satisfy the resolver.
    const fakeBinDir = path.join(base, "bin")
    await mkdir(path.join(fakeBinDir, "opencode.exe"), { recursive: true })
    const d = deps({
      platform: "win32",
      home: base,
      env: { LOCALAPPDATA: path.join(base, "absent"), PATH: fakeBinDir },
      isFile: (file) => {
        try {
          return statSync(file).isFile()
        } catch {
          return false
        }
      },
    })
    expect(() => resolveOpencodeCliPath(d)).toThrow(/not found/i)
  } finally {
    await rm(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

// Environment fact for this repo's dev machine (see task brief): the desktop
// CLI is installed. Skipped elsewhere so the suite stays portable.
test.skipIf(process.platform !== "win32")("real machine: resolves an existing CLI binary", () => {
  const cli = opencodeCliPath()
  expect(existsSync(cli)).toBe(true)
})
