import { test, expect, afterEach } from "bun:test"
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { readConfig, writeConfig, resolveProjectDir, setProjectDir } from "../../src/core/config"
import type { SyncConfig } from "../../src/core/types"

/** Real temp dirs, all cleaned up after each test (same pattern as sessionFiles.test.ts). */
const created: string[] = []
async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `ocsync-config-${label}-`))
  created.push(dir)
  return dir
}
afterEach(async () => {
  while (created.length > 0) {
    const dir = created.pop()!
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

const DEFAULTS: SyncConfig = {
  version: 1,
  machineId: "",
  projects: {},
  fileMode: "session",
  sanitize: false,
  ignores: ["node_modules", ".git"],
}

const ME = "machine-1"

function sampleConfig(): SyncConfig {
  return {
    version: 1,
    machineId: ME,
    projects: {
      demo: { name: "demo", dirs: { [ME]: "/home/me/demo", "machine-2": "D:\\work\\demo" } },
      other: { name: "other", dirs: { "machine-2": "/srv/other" } },
    },
    fileMode: "directory",
    sanitize: true,
    ignores: ["node_modules", ".git", "dist"],
  }
}

/** Recursively freeze so any in-place mutation by setProjectDir throws. */
function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === "object") {
    for (const v of Object.values(obj as Record<string, unknown>)) deepFreeze(v)
    Object.freeze(obj)
  }
  return obj
}

// ---------------------------------------------------------------------------
// readConfig / writeConfig
// ---------------------------------------------------------------------------

test("readConfig: missing file -> documented defaults", async () => {
  const dir = await tempDir("missing")
  expect(await readConfig(dir)).toEqual(DEFAULTS)
})

test("readConfig: empty or whitespace-only file -> defaults", async () => {
  const dir = await tempDir("empty")
  await writeFile(path.join(dir, "sync.config.json"), "", "utf8")
  expect(await readConfig(dir)).toEqual(DEFAULTS)
  await writeFile(path.join(dir, "sync.config.json"), " \n", "utf8")
  expect(await readConfig(dir)).toEqual(DEFAULTS)
})

test("writeConfig/readConfig: round-trip, pretty JSON, creates missing dirs", async () => {
  const dir = await tempDir("roundtrip")
  const repoDir = path.join(dir, "nested", "repo") // does not exist yet
  const c = sampleConfig()
  await writeConfig(repoDir, c)
  expect(await readConfig(repoDir)).toEqual(c)
  const text = await readFile(path.join(repoDir, "sync.config.json"), "utf8")
  expect(text).toContain('\n  "') // pretty-printed indentation, not a single line
  expect(JSON.parse(text)).toEqual(c)
})

test("writeConfig: overwrites an existing config", async () => {
  const dir = await tempDir("overwrite")
  await writeConfig(dir, DEFAULTS)
  const c = sampleConfig()
  await writeConfig(dir, c)
  expect(await readConfig(dir)).toEqual(c)
})

// ---------------------------------------------------------------------------
// resolveProjectDir
// ---------------------------------------------------------------------------

test("resolveProjectDir: returns this machine's dir; undefined when unmapped", () => {
  const c = sampleConfig()
  expect(resolveProjectDir(c, "demo", ME)).toBe("/home/me/demo")
  expect(resolveProjectDir(c, "demo", "machine-2")).toBe("D:\\work\\demo")
  expect(resolveProjectDir(c, "demo", "machine-3")).toBeUndefined() // project known, machine unmapped
  expect(resolveProjectDir(c, "unknown", ME)).toBeUndefined() // project unknown
  expect(resolveProjectDir(DEFAULTS, "demo", ME)).toBeUndefined()
})

// ---------------------------------------------------------------------------
// setProjectDir
// ---------------------------------------------------------------------------

test("setProjectDir: adds mapping for a new project without mutating the input", () => {
  const input = deepFreeze(sampleConfig())
  const before = structuredClone(input)
  const out = setProjectDir(input, "fresh", ME, "/home/me/fresh")
  expect(out).not.toBe(input)
  expect(out.projects.fresh).toEqual({ name: "fresh", dirs: { [ME]: "/home/me/fresh" } })
  expect(input).toEqual(before) // input untouched (frozen, so mutation would throw)
  // other projects preserved
  expect(out.projects.demo).toEqual(before.projects.demo)
  expect(out.projects.other).toEqual(before.projects.other)
  expect(out.machineId).toBe(ME)
  expect(out.fileMode).toBe("directory")
  expect(out.ignores).toEqual(before.ignores)
})

test("setProjectDir: keeps other machines' dirs and the existing project name", () => {
  const input = deepFreeze(sampleConfig())
  const before = structuredClone(input)
  const out = setProjectDir(input, "demo", "machine-3", "/new/machine3/demo")
  expect(out.projects.demo).toEqual({
    name: "demo",
    dirs: { [ME]: "/home/me/demo", "machine-2": "D:\\work\\demo", "machine-3": "/new/machine3/demo" },
  })
  expect(input).toEqual(before)
})

test("setProjectDir: overwrites only this machine's dir for the project", () => {
  const input = deepFreeze(sampleConfig())
  const out = setProjectDir(input, "demo", ME, "/moved/demo")
  expect(out.projects.demo.dirs).toEqual({ [ME]: "/moved/demo", "machine-2": "D:\\work\\demo" })
  expect(out.projects.other).toEqual(input.projects.other)
})

test("setProjectDir: works from default config (no projects yet)", () => {
  const out = setProjectDir(DEFAULTS, "demo", ME, "/home/me/demo")
  expect(out.projects).toEqual({ demo: { name: "demo", dirs: { [ME]: "/home/me/demo" } } })
  expect(DEFAULTS.projects).toEqual({}) // defaults not clobbered
})
