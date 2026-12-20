# OpenCode Sync Plugin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a distributable OpenCode plugin (`/ocsync`) that syncs selected conversations (plus their child sessions) and the files they generated between machines via a user-owned GitHub central repo.

**Architecture:** A TypeScript plugin with a server part (sync engine + RPC) and a TUI part (`/ocsync` command + selection dialog). The engine is a set of small, dependency-injected core modules (exec, cli, git, files, restore, manifest, config, engine) unit-tested headlessly with `bun:test`; the plugin wiring is verified by loading it in OpenCode. Session export/import go through the `opencode` CLI; git is the transport.

**Tech Stack:** TypeScript, Bun 1.4.5 (`bun install`, `bun test`), `@opencode/plugin` + `@opencode/plugin/rpc` + `@opencode/plugin/tui`, `@opencode/client`, git 2.56, OpenCode v2.6.6.

**Spec:** `docs/superpowers/specs/2026-12-20-opencode-sync-plugin-design.md`

## Global Constraints

- Target OpenCode V2 plugin API, verified against opencode v2.6.6; declare a minimum OpenCode version in README/package.
- TypeScript + Bun; tests run with `bun test`. Cross-platform (Windows/macOS/Linux); no Windows-only path/shell assumptions; use `node:path` and `execFile` (never string-concatenated shell).
- Namespacing (collision avoidance): slash command `/ocsync`; command ids `opencode-sync.*`; any agent tool under namespace `ocsync`; plugin id and RPC id `opencode-sync`. Never register a generic `/sync`.
- Session export/import are CLI-only (`opencode session export|import|delete|list`). Import CANNOT update in place: it dedups on session id OR message ids (duplicate exits **0** with stderr `Session already exists` — detect the message, not the exit code) and on success PRESERVES the bundle's `info.id` (local id normally == source id). Updates are implemented as backup -> delete (removes children + message ids) -> reimport. `session list` is project-scoped (cwd); `session delete` removes child sessions too.
- Sync unit = a selected top-level session PLUS its child/subagent sessions (whole tree).
- Files: default collect the session's `write`/`edit` tool paths; provide a whole-directory fallback. Restore is additive, backs up before overwrite, and does NOT propagate deletions in v1.
- Conflict: last-write-wins by session `updated`, compared against the LIVE local session's current `updated` (not just the manifest). Push refuses to overwrite a strictly newer remote version.
- Never modify a session that is currently running; skip and report it.
- Lazy project mapping: never write a session/files to an unmapped location; prompt for a local directory.
- Privacy: warn to use a private repo; optionally pass the CLI `--sanitize` flag on export. No custom secret scanner in v1.
- Nothing author-specific hardcoded; all paths/repo/selection are config-driven. Distributable via `opencode plugin add github:<user>/<repo>`.
- Never silently lose a conversation or a file.

## Review Focus

These are the failure modes the spec implies but a happy-path test won't catch. Each gets a test in the task that owns the code.

1. **Unsynced local edits regress on pull.** User continues a pulled session locally, then pulls an incoming version newer than the manifest but older than the live local work. Expect: local wins, no replace. (Task 8)
2. **Running session touched by pull.** Delete+reimport of a mid-run session would corrupt it. Expect: skipped and reported, never deleted. (Task 8)
3. **Hostile/foreign file paths.** A `write`/`edit` path that is absolute-from-another-machine or escapes the project dir (`..`). Expect: normalized/rejected so nothing is written outside the mapped project dir. (Tasks 5, 6)
4. **Missing prerequisites on a fresh machine.** No git, no `opencode` CLI, or no GitHub auth. Expect: clear actionable error, not a crash or a half-written repo. (Tasks 2, 3, 4, 11)
5. **Two sessions touch one file / partial push failure.** Same file synced by two sessions; or network drops mid-push. Expect: deterministic winner by `updated`; repo not left half-pushed; operation retry-safe. (Tasks 6, 8)

---

## File Structure

Project root: `C:\Users\89394\Documents\opencode-sync`

```
package.json              name opencode-sync; exports ".", "./rpc", "./tui"; deps @opencode/plugin, @opencode/client
tsconfig.json             strict TS, module/moduleResolution bundler, types bun
.gitignore                node_modules, dist, *.log, test tmp
README.md                 install / init / usage / privacy / min OpenCode version
src/core/types.ts         shared types (SessionInfo, ExportBundle, Manifest, SyncConfig, SyncReport, RunFn, SyncDeps)
src/core/exec.ts          run() execFile wrapper
src/core/paths.ts         opencodeCliPath, dataDir, centralRepoDir, machineId
src/core/cli.ts           listSessions, exportSession, importSession, deleteSession
src/core/git.ts           init, clone, add, commit, push, pull, status, setRemote, hasRemote
src/core/sessionFiles.ts  extractWrittenPaths, collectFiles, collectDirectory
src/core/restore.ts       backupFile, restoreFilesAdditive
src/core/manifest.ts      readManifest, writeManifest, diffIncoming
src/core/config.ts        readConfig, writeConfig, resolveProjectDir, setProjectDir
src/core/engine.ts        push, pull (orchestration; takes SyncDeps)
src/rpc.ts                Rpc.define contract (id opencode-sync)
src/server/index.ts       Plugin.define server part; ctx.rpc.register handlers
src/tui/index.tsx         Plugin.define TUI part; /ocsync keymap + dialog + init
test/fixtures/*.json      sample exports (with write/edit tool parts; simple; parent+child)
test/core/*.test.ts       one test file per core module
```

Each core module takes its collaborators as parameters (dependency injection) so it is testable without OpenCode. `RunFn` (the exec wrapper) is injected into `cli`/`git`; a `SyncDeps` bundle is injected into `engine`.

---

### Task 1: Scaffold + exec wrapper

**Files:**
- Create: `package.json`, `tsconfig.json`, `.gitignore`, `src/core/types.ts`, `src/core/exec.ts`
- Test: `test/core/exec.test.ts`

**Interfaces:**
- Produces: `type RunFn = (cmd: string, args: string[], opts?: { cwd?: string }) => Promise<{ code: number; stdout: string; stderr: string }>`; `run: RunFn` (real impl). Shared data types in `types.ts`: `SessionInfo`, `ExportBundle`, `FileMode`, `ManifestEntry`, `Manifest`, `SyncConfig`, `ProjectMapping`, `PushInput`, `PullInput`, `SyncReport` (fields as named in later tasks). `SyncDeps` is defined later in Task 8.

- [ ] **Step 1: Scaffold.** `package.json` name `opencode-sync`, `type: "module"`, exports `"." -> ./src/server/index.ts`, `"./rpc" -> ./src/rpc.ts`, `"./tui" -> ./src/tui/index.tsx`; deps `@opencode/plugin`, `@opencode/client`; scripts `test: "bun test"`. `tsconfig.json` strict, `types: ["bun"]`. Run `bun install`.
- [ ] **Step 2: Write the failing test** `test/core/exec.test.ts`:

```ts
import { test, expect } from "bun:test"
import { run } from "../../src/core/exec"
test("run returns code 0 and stdout for a real command", async () => {
  const r = await run("git", ["--version"])
  expect(r.code).toBe(0)
  expect(r.stdout).toContain("git version")
})
test("run reports non-zero exit without throwing", async () => {
  const r = await run("git", ["definitely-not-a-subcommand"])
  expect(r.code).not.toBe(0)
})
```

- [ ] **Step 3: Run to verify it fails.** `bun test test/core/exec.test.ts` — expect FAIL (module not found).
- [ ] **Step 4: Implement `run`** in `src/core/exec.ts` using `node:child_process` `execFile` promisified; resolve with `{code, stdout, stderr}` on both success and failure (never throw on non-zero); reject only on spawn error (e.g. binary missing) with a clear message.
- [ ] **Step 5: Run to verify it passes.** `bun test test/core/exec.test.ts` — expect PASS.
- [ ] **Step 6: Commit.** `git add -A && git commit -m "scaffold + exec wrapper"` (run `git init` first if needed).

---

### Task 2: Feasibility spike — plugin loads and can exec git/CLI

**Files:**
- Create: `src/server/index.ts` (minimal), `src/core/paths.ts` (opencodeCliPath only, for the spike)
- Modify: a scratch `opencode.json` used to load the plugin locally

**Interfaces:**
- Consumes: `run` (Task 1).
- Produces: `opencodeCliPath(): string` — resolves the `opencode` CLI cross-platform (on this machine `C:\Users\89394\AppData\Local\Programs\ai.opencode.desktop\opencode-cli.exe`; fall back to `opencode` on PATH). Server `Plugin.define({ id: "opencode-sync", setup })`.

- [ ] **Step 1: Implement `opencodeCliPath()`** in `src/core/paths.ts`: check known desktop install locations per platform, then `opencode`/`opencode-cli` on PATH; throw a clear error if none found.
- [ ] **Step 2: Minimal server plugin.** `src/server/index.ts` `Plugin.define({ id:"opencode-sync", async setup(ctx){ const g = await run("git",["--version"]); const o = await run(opencodeCliPath(),["--version"]); await ctx.storage.set("spike",{git:g.stdout.trim(), opencode:o.stdout.trim()}); } })`.
- [ ] **Step 3: Load it.** Point a local/project `opencode.json` `plugins` at this directory (or copy to `.opencode/plugins/opencode-sync`), trigger reload, and read `ctx.storage` spike value (via a temporary RPC or log). **Gate:** both versions recorded. If the plugin cannot spawn processes, STOP and report — the whole approach depends on this.
- [ ] **Step 4: Verify missing-binary error path.** Call `run("definitely-missing-bin",[])` and assert it rejects with a clear message (Review Focus 4). Add as a test in `test/core/exec.test.ts`; run `bun test test/core/exec.test.ts` PASS.
- [ ] **Step 5: Commit.** `git add -A && git commit -m "spike: plugin loads and execs git/CLI"`

---

### Task 3: CLI wrappers (list / export / import / delete)

**Files:**
- Create: `src/core/cli.ts`
- Test: `test/core/cli.test.ts`, `test/fixtures/session-simple.json`

**Interfaces:**
- Consumes: `RunFn`, `opencodeCliPath`, types `SessionInfo`, `ExportBundle`.
- Produces:
  - `listSessions(run?: RunFn): Promise<SessionInfo[]>`
  - `exportSession(id: string, run?: RunFn, sanitize?: boolean): Promise<ExportBundle>`
  - `importSession(file: string, directory: string, run?: RunFn): Promise<{ id: string }>`
  - `deleteSession(id: string, run?: RunFn): Promise<void>`

- [ ] **Step 1: Write failing tests** with an injected fake `run` that records args and returns canned stdout:
  - `listSessions` parses `session list --format json` stdout into `SessionInfo[]`.
  - `exportSession("ses_x")` calls `session export ses_x`, parses `{info,messages}`; with `sanitize:true` adds `--sanitize`.
  - `importSession(file, dir)` calls `session import <file> --directory <dir>` and extracts the new id from `Imported session: ses_...`.
  - `deleteSession("ses_x")` calls `session delete ses_x`.
  - Error path: fake `run` returns non-zero with stderr `Session already exists` -> `importSession` rejects with a typed, readable error (Review Focus 4).
- [ ] **Step 2: Run to verify fail.** `bun test test/core/cli.test.ts` — FAIL.
- [ ] **Step 3: Implement** the four functions building exact arg arrays (no shell string concat) and parsing stdout; `importSession` reads the id via regex `Imported session:\s*(ses_[0-9A-Za-z]+)`.
- [ ] **Step 4: Run to verify pass.** `bun test test/core/cli.test.ts` — PASS.
- [ ] **Step 5: Commit.** `git add -A && git commit -m "cli wrappers for session list/export/import/delete"`

---

### Task 4: git wrapper

**Files:**
- Create: `src/core/git.ts`
- Test: `test/core/git.test.ts`

**Interfaces:**
- Consumes: `RunFn`.
- Produces (all take `dir` and optional `run`): `gitInit`, `gitClone(url, dir)`, `gitAdd(dir, paths: string[])`, `gitCommit(dir, msg)`, `gitPush(dir)`, `gitPull(dir)`, `gitStatus(dir): Promise<string>`, `gitSetRemote(dir, url)`, `gitHasRemote(dir): Promise<boolean>`.

- [ ] **Step 1: Write failing tests** using a real temp dir and a local **bare** repo as remote (no network):
  - `gitInit` + `gitAdd` + `gitCommit` produces a commit (`gitStatus` clean, `git log` has the message).
  - `gitSetRemote` + `gitPush` to the bare remote, then `gitClone` into a second dir sees the committed file.
  - `gitPull` in the clone brings a new commit made in the first dir.
  - Error path: `gitPush` with no remote rejects with a clear message (Review Focus 4).
- [ ] **Step 2: Run to verify fail.** `bun test test/core/git.test.ts` — FAIL.
- [ ] **Step 3: Implement** each as `run("git", [...], { cwd: dir })`; `gitCommit` passes `-m`; throw readable errors on non-zero.
- [ ] **Step 4: Run to verify pass.** `bun test test/core/git.test.ts` — PASS.
- [ ] **Step 5: Commit.** `git add -A && git commit -m "git wrapper (init/clone/add/commit/push/pull/status/remote)"`

---

### Task 5: Session file extraction + collection

**Files:**
- Create: `src/core/sessionFiles.ts`
- Test: `test/core/sessionFiles.test.ts`, `test/fixtures/session-with-tools.json`

**Interfaces:**
- Consumes: `ExportBundle` (messages with `content` parts `{type:"tool", name, state.input}`).
- Produces:
  - `extractWrittenPaths(bundle: ExportBundle): string[]` — unique paths from tool parts whose `name` is `write` or `edit`, reading `state.input.path` (fallback `state.input.filePath`).
  - `collectFiles(paths: string[], projectDir: string, destDir: string): Promise<string[]>` — copies each existing file, returns relative paths copied.
  - `collectDirectory(projectDir: string, destDir: string, ignores: string[]): Promise<string[]>` — whole-dir fallback honoring ignores.

- [ ] **Step 1: Fixture.** `session-with-tools.json`: assistant message `content` includes tool parts `name:"write"` `state.input.path:"src/a.ts"`, `name:"edit"` `state.input.path:"src/b.ts"`, plus a `shell` part (must be ignored) and a duplicate `write` of `src/a.ts`.
- [ ] **Step 2: Write failing tests:**
  - `extractWrittenPaths` returns `["src/a.ts","src/b.ts"]` (dedup, ignores shell/read).
  - **Review Focus 3:** a tool path `../../etc/passwd` or an absolute foreign path is rejected/normalized so it cannot escape `projectDir` (assert it is excluded or resolved safely).
  - `collectFiles` copies existing files into `destDir` preserving relative layout; skips a path that doesn't exist on disk (returns only copied ones).
  - `collectDirectory` excludes an ignored `node_modules` entry.
- [ ] **Step 3: Run to verify fail.** `bun test test/core/sessionFiles.test.ts` — FAIL.
- [ ] **Step 4: Implement.** Traverse `messages[].content[]`; guard paths with `path.resolve`/`relative` containment check inside `projectDir`; copy with `fs.cp`; whole-dir walk skipping `ignores` globs.
- [ ] **Step 5: Run to verify pass.** `bun test test/core/sessionFiles.test.ts` — PASS.
- [ ] **Step 6: Commit.** `git add -A && git commit -m "extract write/edit file paths + collect files/whole-dir"`

---

### Task 6: Additive restore + backup

**Files:**
- Create: `src/core/restore.ts`
- Test: `test/core/restore.test.ts`

**Interfaces:**
- Consumes: relative file paths, source dir, dest dir, backup dir.
- Produces:
  - `backupFile(filePath: string, backupDir: string): Promise<string | null>` — copies existing file into backupDir, returns backup path or null if absent.
  - `restoreFilesAdditive(relPaths: string[], srcDir: string, destDir: string, backupDir: string): Promise<{ restored: string[]; backedUp: string[] }>` — add/overwrite only; backs up any existing dest file first; never deletes.

- [ ] **Step 1: Write failing tests:**
  - Overwriting an existing dest file backs up the original content first (Review Focus 5 / anti-goal).
  - A new file is added.
  - A dest file NOT in `relPaths` is left untouched (no deletion propagation).
  - **Review Focus 3:** a `relPath` containing `..` is rejected so nothing is written outside `destDir`.
  - **Review Focus 5:** two entries targeting the same rel path resolve deterministically (caller passes the winner; assert last listed wins and only one backup of the pre-existing dest).
- [ ] **Step 2: Run to verify fail.** `bun test test/core/restore.test.ts` — FAIL.
- [ ] **Step 3: Implement** containment check + `backupFile` before each overwrite + `fs.cp`; no `rm` of unlisted files.
- [ ] **Step 4: Run to verify pass.** `bun test test/core/restore.test.ts` — PASS.
- [ ] **Step 5: Commit.** `git add -A && git commit -m "additive file restore with backup, no deletions"`

---

### Task 7: Manifest + config

**Files:**
- Create: `src/core/manifest.ts`, `src/core/config.ts`
- Test: `test/core/manifest.test.ts`, `test/core/config.test.ts`

**Interfaces:**
- Consumes: types `Manifest`, `ManifestEntry`, `SyncConfig`, `ProjectMapping`.
- Produces:
  - `readManifest(repoDir): Promise<Manifest>`, `writeManifest(repoDir, m): Promise<void>`
  - `diffIncoming(incoming: ManifestEntry[], local: Manifest, machineId: string, liveLocalUpdated: Record<string, number>): { fresh: string[]; updated: string[]; unchanged: string[]; localNewer: string[] }`
  - `readConfig(repoDir): Promise<SyncConfig>`, `writeConfig(repoDir, c): Promise<void>`
  - `resolveProjectDir(config, projectKey, machineId): string | undefined`
  - `setProjectDir(config, projectKey, machineId, dir): SyncConfig`

- [ ] **Step 1: Write failing tests:**
  - `diffIncoming`: a source id absent locally -> `fresh`; present with incoming `updated` > live local -> `updated`; incoming <= live local -> `localNewer` (Review Focus 1); equal -> `unchanged`.
  - Manifest round-trips through `writeManifest`/`readManifest`; missing file returns empty `{version:1, sessions:{}}`.
  - `resolveProjectDir` returns the mapping for this machine, `undefined` when unmapped; `setProjectDir` adds it without clobbering other machines.
- [ ] **Step 2: Run to verify fail.** `bun test test/core/manifest.test.ts test/core/config.test.ts` — FAIL.
- [ ] **Step 3: Implement** JSON read/write (tolerate missing file) and the comparison using `liveLocalUpdated` (NOT the manifest timestamp) for the local side.
- [ ] **Step 4: Run to verify pass.** `bun test test/core/manifest.test.ts test/core/config.test.ts` — PASS.
- [ ] **Step 5: Commit.** `git add -A && git commit -m "manifest diff + config/directory mapping"`

---

### Task 8: Sync engine (push / pull)

**Files:**
- Create: `src/core/engine.ts`
- Test: `test/core/engine.test.ts`, `test/fixtures/session-tree.json`

**Interfaces:**
- Consumes: all core modules via `SyncDeps` (define in `types.ts`): `{ listSessions, exportSession, importSession, deleteSession, sessionTree, git, collectFiles, collectDirectory, restoreFilesAdditive, backupFile, readManifest, writeManifest, readConfig, writeConfig, resolveProjectDir, repoDir, machineId, isRunning(id): Promise<boolean>, liveUpdated(id): Promise<number|undefined> }`.
- Produces: `push(deps: SyncDeps, input: PushInput): Promise<SyncReport>`; `pull(deps: SyncDeps, input: PullInput): Promise<SyncReport>`. `SyncReport = { pushed: string[]; pulled: string[]; skipped: { id: string; reason: string }[]; errors: { id: string; error: string }[] }`.

- [ ] **Step 1: Write failing tests** with fake deps (record calls):
  - **Tree:** pushing a root includes its children (`sessionTree` returns root+child; both exported).
  - **Review Focus 2:** pull skips a session where `isRunning` is true (no delete/import called; appears in `skipped`).
  - **Review Focus 1:** pull keeps local when `liveUpdated` > incoming (no replace); replaces when incoming strictly newer (backup -> delete -> import called in order).
  - **Push remote-newer guard:** when remote manifest `updated` > local live `updated`, push skips that session (no overwrite) and reports it.
  - **Review Focus 4:** unmapped project on pull -> session goes to `skipped` with reason `unmapped-project`, nothing imported.
  - **Review Focus 5:** a git push failure is caught into `errors` and does not corrupt the manifest (manifest written only after successful push).
- [ ] **Step 2: Run to verify fail.** `bun test test/core/engine.test.ts` — FAIL.
- [ ] **Step 3: Implement** `push`/`pull` orchestration per the spec's Sync engine section, using the safety mechanics (live-local comparison, running guard, backup-delete-reimport, remote-newer refusal, lazy mapping). Define `SyncDeps` in `types.ts` here. Pin the central-repo layout: `manifest.json` and `sync.config.json` at repo root; exports at `projects/<projectKey>/sessions/<sourceId>.json`; files at `projects/<projectKey>/files/<relPath>`. Backups go to a local (non-committed) dir. Keep each helper small.
- [ ] **Step 4: Run to verify pass.** `bun test test/core/engine.test.ts` — PASS.
- [ ] **Step 5: Run the whole core suite.** `bun test test/core` — all PASS.
- [ ] **Step 6: Commit.** `git add -A && git commit -m "sync engine push/pull with safety mechanics"`

---

### Task 9: RPC contract + server plugin part

**Files:**
- Create: `src/rpc.ts`, replace `src/server/index.ts` (full)
- Test: `test/rpc.contract.test.ts` (schema shape), plus live verification

**Interfaces:**
- Consumes: engine (Task 8), cli/git/paths/config, `ctx.session`, `ctx.storage`, `ctx.rpc.register`.
- Produces: `SyncRpc = Rpc.define({ id: "opencode-sync", methods: { status, init, listSessions, push, pull, mapProject } })` exported from `src/rpc.ts`. Server registers handlers via `ctx.rpc.register(SyncRpc, {...})`. Method input/output shapes:
  - `status {} -> { configured: boolean; repoDir: string; machineId: string }`
  - `init { repoUrl?: string; repoDir?: string } -> { ok: boolean; repoDir: string; message: string }`
  - `listSessions {} -> { sessions: SessionInfo[] }`
  - `push { sessionIds: string[]; fileMode?: FileMode } -> SyncReport`
  - `pull { sessionIds?: string[] } -> SyncReport`
  - `mapProject { projectKey: string; directory: string } -> { ok: boolean }`

- [ ] **Step 1: Write the contract** `src/rpc.ts` with JSON-Schema input/output for each method (empty-object schema for no-arg). Export it.
- [ ] **Step 2: Write failing contract test** asserting `SyncRpc.id === "opencode-sync"` and each method has input+output schemas. `bun test test/rpc.contract.test.ts` — FAIL then implement to PASS.
- [ ] **Step 3: Implement server handlers** wiring `SyncDeps` from `ctx` (session list/tree/running/live-updated via `ctx.session`) + cli/git + repoDir from config/`ctx.storage`. `isRunning` and `liveUpdated` read from `ctx.session`. Register with `ctx.rpc.register`.
- [ ] **Step 4: Live verify.** Load plugin in OpenCode; call `listSessions` over HTTP (`opencode api post /api/rpc/opencode-sync/listSessions --data '{}'`) and assert it returns real sessions; call `status`.
- [ ] **Step 5: Commit.** `git add -A && git commit -m "RPC contract + server plugin handlers"`

---

### Task 10: TUI part — /ocsync command + selection dialog

**Files:**
- Create: `src/tui/index.tsx`
- Test: live verification in the OpenCode TUI

**Interfaces:**
- Consumes: `SyncRpc` (Task 9) via `context.client.rpc(SyncRpc)`; `context.keymap.layer`, `context.ui.dialog.select`, `context.ui.toast`, `context.data.session`.
- Produces: TUI `Plugin.define({ id: "opencode-sync-tui", setup })` registering slash `/ocsync` (command id `opencode-sync.sync`) and `/ocsync init` (id `opencode-sync.init`).

- [ ] **Step 1: Register the keymap layer** with a `slash: { name: "ocsync", arguments: true }` command. `run(input)`: if arg `init` -> init flow; else open the sync dialog.
- [ ] **Step 2: Sync dialog.** Fetch `listSessions`; build `ui.dialog.select` options (title + updated + project), multi-select; actions **Push** and **Pull** (call RPC, then toast the `SyncReport` summary); a file-mode toggle (session / directory). Selecting a root includes its children (server handles the tree).
- [ ] **Step 3: Init flow.** Prompt for repo URL/dir, call `init` RPC, toast result; on unmapped-project during pull, prompt for a local dir and call `mapProject`.
- [ ] **Step 4: Live verify.** In the TUI run `/ocsync`, see the dialog, select a session, Push then Pull; confirm toast + that the session/files appear. Run `/ocsync init` on a scratch repo.
- [ ] **Step 5: Commit.** `git add -A && git commit -m "TUI /ocsync command + selection dialog + init"`

---

### Task 11: Onboarding hardening + distribution

**Files:**
- Modify: `src/core/engine.ts` / server `init` handler (prereq checks), `package.json`, `README.md`, `.gitignore`
- Test: `test/core/init.test.ts` + fresh-install verification

**Interfaces:**
- Consumes: git/cli/paths wrappers, config.
- Produces: a robust `init` (checks git + CLI present, creates/clones central repo, sets remote, establishes machineId + mappings, warns private repo, optional sanitize) and a publishable package.

- [ ] **Step 1: Write failing init tests** (Review Focus 4): missing git -> actionable error; missing CLI -> actionable error; no remote/auth -> clear message, repo not left half-initialized; happy path creates repo + config + machineId.
- [ ] **Step 2: Run to verify fail.** `bun test test/core/init.test.ts` — FAIL.
- [ ] **Step 3: Implement** prereq checks + init flow; private-repo warning; wire optional `--sanitize`.
- [ ] **Step 4: Run to verify pass.** `bun test test/core/init.test.ts` — PASS; then `bun test` full suite PASS.
- [ ] **Step 5: Distribution.** README (install `opencode plugin add github:<user>/opencode-sync`, `/ocsync init`, usage, privacy, min OpenCode version). `package.json` `files`/exports correct; test the **installed** package via `opencode plugin add <local-path>` in a clean config, not only the workspace copy.
- [ ] **Step 6: Commit.** `git add -A && git commit -m "init hardening + README + publishable package"`

---

## Notes for the implementer

- Verify exact `@opencode/plugin` / `@opencode/plugin/rpc` / `@opencode/plugin/tui` type names against the installed package (Task 1 installs it); the doc-derived shapes above are the intent.
- The `opencode` CLI on the author's machine is `opencode-cli.exe` under the desktop install; `opencodeCliPath()` must also work via PATH on other machines.
- Child-session discovery uses the server session API (`ctx.session`); the CLI `session list` returns top-level only. `sessionTree` in `SyncDeps` is supplied by the server part.
- Keep every git/CLI invocation as an arg array via `execFile`; never build shell strings.