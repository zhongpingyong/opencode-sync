# OpenCode Sync Plugin — Design

Date: 2026-12-20
Status: draft for approval
Author: brainstormed with the user (home + work Windows machines)

## Intent and the why

The user runs OpenCode on two computers (home and work). Conversations and the
files OpenCode generates live only in the local machine's database and project
directory, so work done at home is invisible at work. They want to pick specific
conversations and have them — plus the files those conversations generated —
available on the other machine, and back again. They also want other people to be
able to install and use the same tool with their own accounts/repos.

The deliverable is a **distributable OpenCode plugin** that adds a `/ocsync`
experience: select conversations, push them (and their generated files) to a
**user-owned GitHub "central" repository**, and pull them on another machine.

## Goals

- Sync **selected** OpenCode conversations — including their child/subagent
  sessions — between machines via a user-owned GitHub central repo (git is the
  transport).
- Sync the **files a selected conversation generated**, by default collected from
  the session's `write`/`edit` tool calls; provide a **whole-project-directory
  fallback** toggle for completeness.
- Bidirectional: both machines can push and pull.
- Integrated UX: a `/ocsync` slash command in the OpenCode TUI with a selection
  dialog; no external script to launch.
- **Distributable**: any user can install with `opencode plugin add github:<user>/<repo>`
  and run `/ocsync init` to wire up their own repo. Nothing about the author's
  machine is hardcoded.
- Never silently lose a conversation or a file.

## Non-goals

- Not syncing the whole SQLite database across machines.
- Not real-time / live collaboration; sync is explicit push/pull.
- Not syncing provider credentials/auth (separate concern; `opencode auth export`
  exists but is out of scope).
- Not auto-sync in v1 (manual push/pull first; "auto-push on session end" is a
  later enhancement).
- Not merging concurrent edits to the same conversation. Conflict policy is
  last-write-wins by session `updated` timestamp, with a local backup of the
  replaced copy.
- Not precise attribution of files created by `shell` commands (see fallback).

## Anti-goals (failure even if it "works")

- Silently dropping or overwriting a user's conversation or files.
- Leaking secrets into a public repo (must steer users to a private repo; offer
  sanitize).
- Accumulating duplicate sessions on every sync.
- Hardcoding the author's paths/repo so others cannot use it.
- Disrupting a running session.

## Verified facts / constraints (from probing this machine + docs)

These were confirmed empirically and shape the design; do not re-litigate them.

1. Sessions live in a local SQLite DB (`~/.local/share/opencode/opencode.db`);
   there is no cloud account sync of conversations.
2. CLI surface: `opencode session list | export <id> | import <file> [--directory <dir>] | delete <id>`.
   Export JSON = `{ info, messages }`; `info.id` is the session id; `messages`
   include assistant `content` parts of `type:"tool"` with `name` and
   `state.input` (so `write`/`edit` file paths are extractable).
3. **Import dedups on ids and preserves the bundle id; it cannot update in place.**
   Verified on v2.6.6 (10-variant probe, Task 3): import is REFUSED when the
   bundle's session id OR any of its message ids already exist locally — a
   duplicate exits **0** with stdout empty and stderr `Session already exists`
   (NOT a non-zero exit; the wrapper must detect the message on either stream).
   Message ids are content-derived, so editing text/title without regenerating ids
   does not evade dedup. On success the CLI **preserves the bundle's `info.id`**
   (returned id == `info.id`); it does NOT mint a new content-derived id. There is
   no merge/update. Therefore updates must be: back up local copy -> delete local
   copy (delete also removes its child sessions and message ids) -> reimport the
   new bundle. Delete-then-reimport recreates the session cleanly with the same id.
4. Because import preserves `info.id`, the imported local session id normally
   EQUALS the source id (no remap in the common cross-machine case). A **manifest**
   still records, per machine, the local copy id (normally == source id), the
   last-synced `updated`, project key, parent link, and synced files — used to
   detect new vs updated sessions and to know which local copy to back up + delete
   before reimport. Kept defensively even though normally identity.
5. `session import --directory` sets the target directory; home/work paths differ,
   so a per-machine directory mapping is required.
6. OpenCode filesystem **snapshots require the project to be a git repo** and are
   meant for `/undo`, not cross-machine transfer. They are NOT used for file sync
   here. File collection relies on `write`/`edit` tool paths (+ whole-dir fallback).
7. The experimental `opencode machine` feature is remote execution, not history
   sync; it is not used.
8. Plugin API (V2) is sufficient:
   - Server part `ctx`: session `list/get/context/remove`, `command.transform`,
     `tool.transform`, `storage` (per-user get/set/scan), session/tool hooks and
     events. The plugin runs in the server process and can spawn `git` and the
     `opencode` CLI — **CONFIRMED by the Task 2 spike** (headless load exec'd both).
   - TUI part `context`: `keymap.layer` (slash/palette/keybind commands),
     `ui.dialog.select` (selection dialog with actions), `ui.toast`,
     `ui.panel`/`ui.slot`, `client`, `data.on` events, `data.session`.
   - Server<->TUI communication via plugin **RPC** (`POST /api/rpc/{rpcID}/{method}`).
   - Session export/import are CLI-only (no client API), so the plugin shells out
     to `opencode session export/import`.
9. Distribution is first-class: `opencode plugin add <npm-name | github:user/repo | git+ssh | monorepo subpath>`;
   `plugin list/check/update/remove`; publish via GitHub push or `npm publish`;
   per-user config via `plugins: [{ package, options }]`.

## Approaches considered

1. **Standalone PowerShell script (push/pull).** Simple, zero-dependency, but the
   UX lives outside OpenCode, selection is clunky (CLI args), Windows-only, and
   awkward to distribute/reuse. Rejected.
2. **Sync the whole SQLite DB via git/cloud.** Fragile across versions and
   machines (WAL, paths, concurrent service), and copies everything rather than
   selected conversations. Rejected.
3. **OpenCode plugin (server + TUI) + user-owned GitHub central repo.** Integrated
   `/ocsync` with a selection dialog, cross-platform (TypeScript), distributable via
   `opencode plugin add`, uses the session API directly. **Picked.** More work than
   a script and must be installed on both machines, but matches the UX and the
   "let others use it" goal.

Transport sub-decision: git (not a cloud sync folder) because it carries
conversations AND files together with versioning and efficient deltas.
Distribution sub-decision: **GitHub-first** (no npm account required); npm optional later.

## The how (decided)

### Form
- A single OpenCode plugin package with a **server part** and a **TUI part**
  (and an `./rpc` contract export). TypeScript. Cross-platform.
- Loaded via `plugins` in `opencode.json(c)`; per-user settings via plugin `options`
  plus a config file and per-user `ctx.storage`.

### User-facing commands
- **Namespaced to avoid collisions** with other plugins: the slash command is
  `/ocsync` (command id `opencode-sync.*`), any agent tool lives under the `ocsync`
  namespace (e.g. `ocsync_push`), and the plugin/RPC id is `opencode-sync`. No
  generic `/sync` name is used.
- `/ocsync` — opens the sync dialog: list top-level conversations (title + updated +
  project). **v1 uses the native single-select `dialog.select`** (it returns one
  value, not an array): highlight a conversation, footer actions **Push** / **Pull**
  sync that session PLUS its child/subagent tree; repeat for more conversations.
  Toggle file mode (per-session / whole-directory); show progress/results via toast.
  Multi-select (custom `dialog.show` JSX) is a deferred enhancement, not v1-blocking.
- `/ocsync init` — first-run onboarding (see below).
- Optional later: an `ocsync` tool the agent can call; auto-push on session end.

### Central repo layout (user-owned, private)
```
opencode-sync/                      # the user's GitHub central repo
  sync.config.json                  # project keys, per-machine dir mappings, file mode, ignore rules
  manifest.json                     # sync state shared by machines (see below)
  projects/<project-key>/
    sessions/<source-session-id>.json
    files/<mirrored relative paths>
```
- Backups of replaced local copies are stored **locally** (not committed) to avoid
  repo bloat.
- A `.gitignore` in the central repo excludes junk; the plugin also respects
  ignore rules when doing whole-directory fallback.

### Manifest
- Tracks each synced **session tree** (root + children). Per session id: project
  key, last-synced `updated`, per-machine local session id, parent link, list of
  synced file paths, file mode.
- Committed to the central repo so both machines share sync state; used to detect
  new vs updated sessions and to know which local copy to replace.

### Sync engine (server part)
- **Push**: for each selected session tree -> discover root + descendants ->
  export each via CLI -> collect files (write/edit paths, or whole dir if
  fallback) -> write into central repo -> inspect remote manifest and refuse to
  overwrite a strictly newer remote version -> `git add/commit/push`. Update
  manifest.
- **Pull**: `git pull` -> for each incoming session tree: skip any session that is
  currently running; for each idle session compare incoming `updated` against the
  LIVE local `updated` — if new, import via CLI with `--directory <local mapped
  dir>`; if strictly newer, back up the local copy, delete it, import the new one
  (preserving parent links); restore files additively (back up before overwrite).
  Update manifest.
- **Directory mapping**: `sync.config.json` maps project key -> local directory per
  machine (machine identified by a stable machine id / hostname). `/ocsync init`
  sets this up.
- **Conflict policy**: last-write-wins by `updated`; always back up before replace.

### Onboarding `/ocsync init`
- Check `git` is installed and reachable; check the `opencode` CLI is reachable.
- Create or clone the user's central repo; set the GitHub remote (user supplies the
  repo URL, or create via `gh` if available). Use the user's existing git credentials.
- Establish a machine id and the project -> local-directory mappings.
- Warn to use a **private** repo; optionally pass OpenCode's built-in `--sanitize`
  on export (light privacy; no custom scanner in v1).

### Distribution / reuse
- Publish to GitHub; install via `opencode plugin add github:<user>/<repo>`.
- Everything config-driven; no author paths/secrets in code.
- README: install, `/ocsync init`, usage, privacy note, supported OpenCode version.
- Target the current OpenCode V2 plugin API; declare a minimum version; test the
  installed package (not only a workspace copy).

## Safety mechanics — builder calls (settled, user may veto)

These came out of the builder review. They are the mechanics that make
"last-write-wins" actually safe; settled here as builder decisions, not user
agreements.

1. **Conflict comparison uses the LIVE local session, not just the manifest.**
   - Pull: compare incoming `updated` against the local session's *current*
     `updated`. If local is newer (unsynced local edits), keep local and skip;
     only replace when incoming is strictly newer. Always back up before replace.
   - Push: inspect the remote manifest first. If the central repo already holds a
     strictly newer version of that session (from the other machine), do NOT
     overwrite — skip and tell the user to pull/resolve first. Otherwise push.
2. **File restore on pull is additive + backed up (v1).**
   - Add/overwrite the files the session generated; back up any local file before
     overwriting it.
   - Do NOT propagate deletions in v1 (a file deleted at home is not deleted at
     work). True mirroring/tombstones is extra scope, deferred.
   - If two synced sessions touch the same file, the one with the newer `updated`
     wins (consistent with session last-write-wins).
3. **Never touch a running session.** If a target session is mid-run, skip it and
   report; replace only idle sessions. (Honors "don't disrupt a running session".)
4. **Lazy project mapping.** Push auto-registers a new project key. On pull, if a
   project key has no local directory mapping on this machine, prompt the user to
   choose a local folder; if they decline, skip that session and report. Nothing
   is guessed or written to an unmapped location.

## Resolved user decisions (from builder review)

- **Child/subagent sessions: INCLUDED.** The sync unit is a selected top-level
  session **plus its child/subagent sessions**. Selecting a conversation in the
  dialog syncs the whole tree; nothing from subagent work is dropped. This means
  the engine discovers descendants, exports/imports each, preserves parent links,
  and the manifest tracks the tree (per-session entries grouped under a root).
- **Sanitize: LIGHT (v1).** Private-repo warning + optional use of OpenCode's
  built-in `--sanitize` export flag. No custom secret-scanning/redaction engine in
  v1.

## What is left to the builder

- Exact RPC method signatures and the manifest/config JSON schemas.
- Dialog UX details (multi-select mechanics, actions, status rendering).
- How to resolve the `opencode` CLI binary path cross-platform from the server process.
- Git auth edge cases and error messages; behavior when git/CLI is missing.
- Idempotency/retry details around export/import and git operations.
- Testing strategy (including a safe throwaway-session fixture for the
  delete->reimport path) and the initial spike confirming the plugin can spawn
  git/CLI.
- Package name, versioning, and repo naming.

## Open decisions already made by the user (do not reopen)

- Central repo (not per-project repos). GitHub remote. GitHub-first distribution.
- Selective conversations (user chooses which).
- Files: per-session write/edit collection by default + whole-directory fallback toggle.
- Plugin form (server + TUI), not an external script.
- Manual push/pull in v1; auto-sync is a later enhancement.
- Both of the user's machines are Windows; the plugin is nonetheless cross-platform.