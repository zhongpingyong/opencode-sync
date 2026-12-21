import { test, expect, describe } from "bun:test"
import { enrichUnmapped } from "../../src/server/index"
import type { Manifest, ManifestEntry, SyncDeps, SyncReport } from "../../src/core/types"

/**
 * Headless tests for the server's additive enrichUnmapped (Task 10 wiring):
 * bare `unmapped-project` skips gain the manifest's projectKey so the TUI can
 * offer mapProject. Only deps.readManifest + deps.repoDir are exercised; a fake
 * SyncDeps supplies them. The RPC contract (reason: string) is unchanged.
 */

function entry(id: string, projectKey: string): ManifestEntry {
  return {
    sourceId: id,
    rootId: id,
    projectKey,
    updated: 0,
    localId: {},
    files: [],
    fileMode: "session",
  }
}

function manifestWith(entries: Record<string, string>): Manifest {
  const sessions: Record<string, ManifestEntry> = {}
  for (const [id, key] of Object.entries(entries)) sessions[id] = entry(id, key)
  return { version: 1, sessions }
}

function depsWith(manifest: Manifest, opts: { throws?: boolean } = {}) {
  const calls: string[] = []
  const deps = {
    repoDir: "/central",
    readManifest: async (dir: string) => {
      calls.push(dir)
      if (opts.throws) throw new Error("manifest read failed")
      return manifest
    },
  } as unknown as SyncDeps
  return { deps, calls }
}

function report(over: Partial<SyncReport> = {}): SyncReport {
  return { pushed: [], pulled: [], skipped: [], errors: [], ...over }
}

describe("enrichUnmapped", () => {
  test("appends the manifest projectKey to a bare unmapped-project skip", async () => {
    const { deps, calls } = depsWith(manifestWith({ s1: "proj_a" }))
    const out = await enrichUnmapped(deps, report({ skipped: [{ id: "s1", reason: "unmapped-project" }] }))
    expect(out.skipped).toEqual([{ id: "s1", reason: "unmapped-project:proj_a" }])
    expect(calls).toEqual(["/central"])
  })
  test("keeps the bare reason when the session is absent from the manifest", async () => {
    const { deps } = depsWith(manifestWith({}))
    const out = await enrichUnmapped(deps, report({ skipped: [{ id: "s1", reason: "unmapped-project" }] }))
    expect(out.skipped).toEqual([{ id: "s1", reason: "unmapped-project" }])
  })
  test("keeps the bare reason when the manifest projectKey is empty", async () => {
    const { deps } = depsWith(manifestWith({ s1: "" }))
    const out = await enrichUnmapped(deps, report({ skipped: [{ id: "s1", reason: "unmapped-project" }] }))
    expect(out.skipped).toEqual([{ id: "s1", reason: "unmapped-project" }])
  })
  test("no bare unmapped skip -> returns the SAME report, never reads the manifest", async () => {
    const { deps, calls } = depsWith(manifestWith({ s1: "proj_a" }))
    const r = report({ skipped: [{ id: "s1", reason: "running" }] })
    const out = await enrichUnmapped(deps, r)
    expect(out).toBe(r)
    expect(calls).toEqual([])
  })
  test("already-enriched reasons are left untouched", async () => {
    const { deps } = depsWith(manifestWith({ s1: "proj_a" }))
    const out = await enrichUnmapped(
      deps,
      report({ skipped: [{ id: "s1", reason: "unmapped-project:proj_z" }] }),
    )
    expect(out.skipped).toEqual([{ id: "s1", reason: "unmapped-project:proj_z" }])
  })
  test("a failed manifest re-read never breaks the report (bare kept, no throw)", async () => {
    const { deps } = depsWith(manifestWith({ s1: "proj_a" }), { throws: true })
    const r = report({ skipped: [{ id: "s1", reason: "unmapped-project" }] })
    const out = await enrichUnmapped(deps, r)
    expect(out).toBe(r)
    expect(out.skipped).toEqual([{ id: "s1", reason: "unmapped-project" }])
  })
  test("enriches only the matching bare skips; preserves pushed/pulled/errors and other skips", async () => {
    const { deps } = depsWith(manifestWith({ s1: "proj_a", s3: "proj_c" }))
    const r = report({
      pushed: ["p1"],
      pulled: ["q1"],
      skipped: [
        { id: "s1", reason: "unmapped-project" },
        { id: "s2", reason: "running" },
        { id: "s3", reason: "unmapped-project" },
        { id: "s4", reason: "unmapped-project" }, // absent from manifest
      ],
      errors: [{ id: "e1", error: "boom" }],
    })
    const out = await enrichUnmapped(deps, r)
    expect(out.pushed).toEqual(["p1"])
    expect(out.pulled).toEqual(["q1"])
    expect(out.errors).toEqual([{ id: "e1", error: "boom" }])
    expect(out.skipped).toEqual([
      { id: "s1", reason: "unmapped-project:proj_a" },
      { id: "s2", reason: "running" },
      { id: "s3", reason: "unmapped-project:proj_c" },
      { id: "s4", reason: "unmapped-project" },
    ])
  })
})
