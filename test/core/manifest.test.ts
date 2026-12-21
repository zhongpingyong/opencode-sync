import { test, expect, afterEach } from "bun:test"
import { mkdtemp, rm, readFile, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { readManifest, writeManifest, diffIncoming } from "../../src/core/manifest"
import type { Manifest, ManifestEntry } from "../../src/core/types"

/** Real temp dirs, all cleaned up after each test (same pattern as sessionFiles.test.ts). */
const created: string[] = []
async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `ocsync-manifest-${label}-`))
  created.push(dir)
  return dir
}
afterEach(async () => {
  while (created.length > 0) {
    const dir = created.pop()!
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

const EMPTY: Manifest = { version: 1, sessions: {} }

/** Minimal valid entry; localId maps machineId -> local session id. */
function entry(sourceId: string, updated: number, localId: Record<string, string> = {}): ManifestEntry {
  return { sourceId, rootId: sourceId, projectKey: "demo", updated, localId, files: [], fileMode: "session" }
}

// ---------------------------------------------------------------------------
// readManifest / writeManifest
// ---------------------------------------------------------------------------

test("readManifest: missing file -> empty manifest", async () => {
  const dir = await tempDir("missing")
  expect(await readManifest(dir)).toEqual(EMPTY)
})

test("readManifest: empty or whitespace-only file -> empty manifest", async () => {
  const dir = await tempDir("empty")
  await writeFile(path.join(dir, "manifest.json"), "", "utf8")
  expect(await readManifest(dir)).toEqual(EMPTY)
  await writeFile(path.join(dir, "manifest.json"), "  \n\t", "utf8")
  expect(await readManifest(dir)).toEqual(EMPTY)
})

test("writeManifest/readManifest: round-trip, pretty JSON, creates missing dirs", async () => {
  const dir = await tempDir("roundtrip")
  const repoDir = path.join(dir, "nested", "repo") // does not exist yet
  const m: Manifest = {
    version: 1,
    sessions: {
      ses_a: {
        ...entry("ses_a", 100, { "machine-1": "ses_a" }),
        files: ["src/a.ts"],
      },
      ses_b: { ...entry("ses_b", 200, { "machine-1": "ses_b", "machine-2": "local_b" }), parentSourceId: "ses_a" },
    },
  }
  await writeManifest(repoDir, m)
  expect(await readManifest(repoDir)).toEqual(m)
  const text = await readFile(path.join(repoDir, "manifest.json"), "utf8")
  expect(text).toContain('\n  "') // pretty-printed indentation, not a single line
  expect(JSON.parse(text)).toEqual(m)
})

test("writeManifest: overwrites an existing manifest", async () => {
  const dir = await tempDir("overwrite")
  await writeManifest(dir, { version: 1, sessions: { old: entry("old", 1) } })
  const next: Manifest = { version: 1, sessions: { new: entry("new", 2) } }
  await writeManifest(dir, next)
  expect(await readManifest(dir)).toEqual(next)
})

// ---------------------------------------------------------------------------
// diffIncoming (Review Focus 1: compare against LIVE local updated, not manifest)
// ---------------------------------------------------------------------------

const ME = "machine-1"

test("diffIncoming: no local copy on this machine -> fresh", () => {
  const local: Manifest = {
    version: 1,
    sessions: {
      // entry exists but only another machine has a local copy
      ses_other: entry("ses_other", 50, { "machine-2": "ses_other" }),
    },
  }
  const incoming = [entry("ses_unknown", 10), entry("ses_other", 999)]
  expect(diffIncoming(incoming, local, ME, {})).toEqual({
    fresh: ["ses_unknown", "ses_other"],
    updated: [],
    unchanged: [],
    localNewer: [],
  })
})

test("diffIncoming: incoming > live -> updated even when manifest timestamp is higher", () => {
  // Manifest stored updated=999 (stale/other-machine value); LIVE local is 100.
  const local: Manifest = { version: 1, sessions: { ses_a: entry("ses_a", 999, { [ME]: "ses_a" }) } }
  const result = diffIncoming([entry("ses_a", 200)], local, ME, { ses_a: 100 })
  expect(result.updated).toEqual(["ses_a"])
  expect(result.localNewer).toEqual([])
  expect(result.unchanged).toEqual([])
  expect(result.fresh).toEqual([])
})

test("diffIncoming: incoming === live -> unchanged (manifest timestamp ignored)", () => {
  const local: Manifest = { version: 1, sessions: { ses_a: entry("ses_a", 1, { [ME]: "ses_a" }) } }
  const result = diffIncoming([entry("ses_a", 300)], local, ME, { ses_a: 300 })
  expect(result).toEqual({ fresh: [], updated: [], unchanged: ["ses_a"], localNewer: [] })
})

test("diffIncoming: incoming < live -> localNewer even when manifest timestamp matches incoming", () => {
  // Manifest says updated=200 (last sync), but local has unsynced work at 500.
  const local: Manifest = { version: 1, sessions: { ses_a: entry("ses_a", 200, { [ME]: "ses_a" }) } }
  const result = diffIncoming([entry("ses_a", 200)], local, ME, { ses_a: 500 })
  expect(result.localNewer).toEqual(["ses_a"])
  expect(result.updated).toEqual([])
  expect(result.unchanged).toEqual([])
})

test("diffIncoming: local session vanished (live undefined) -> updated (re-import)", () => {
  const local: Manifest = { version: 1, sessions: { ses_a: entry("ses_a", 100, { [ME]: "ses_a" }) } }
  const result = diffIncoming([entry("ses_a", 50)], local, ME, {})
  expect(result).toEqual({ fresh: [], updated: ["ses_a"], unchanged: [], localNewer: [] })
})

test("diffIncoming: mixed batch sorts every sourceId into exactly one category", () => {
  const local: Manifest = {
    version: 1,
    sessions: {
      ses_newer: entry("ses_newer", 10, { [ME]: "ses_newer" }),
      ses_same: entry("ses_same", 10, { [ME]: "ses_same" }),
      ses_older: entry("ses_older", 10, { [ME]: "ses_older" }),
      ses_vanished: entry("ses_vanished", 10, { [ME]: "ses_vanished" }),
      ses_othermachine: entry("ses_othermachine", 10, { "machine-2": "ses_othermachine" }),
    },
  }
  const incoming = [
    entry("ses_fresh", 1),
    entry("ses_newer", 200),
    entry("ses_same", 100),
    entry("ses_older", 50),
    entry("ses_vanished", 5),
    entry("ses_othermachine", 999),
  ]
  const live = { ses_newer: 100, ses_same: 100, ses_older: 100 }
  expect(diffIncoming(incoming, local, ME, live)).toEqual({
    fresh: ["ses_fresh", "ses_othermachine"],
    updated: ["ses_newer", "ses_vanished"],
    unchanged: ["ses_same"],
    localNewer: ["ses_older"],
  })
})

test("diffIncoming: empty incoming -> all categories empty", () => {
  expect(diffIncoming([], EMPTY, ME, {})).toEqual({ fresh: [], updated: [], unchanged: [], localNewer: [] })
})
