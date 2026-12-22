# opencode-sync

An [OpenCode](https://opencode.ai) plugin (`/ocsync`) that syncs **selected conversations** — including their child sessions — and the **files generated in those conversations** between your machines, through a **central Git repo you own** (e.g. a private GitHub repo).

No cloud service, no account: your conversations live in your repo, under your control.

## Requirements

- **OpenCode V2 only, v2.6.6 or newer** (minimum supported version; not compatible with OpenCode V1).
- **Git** on PATH (used for the central repo; SSH keys or a credential helper for remote auth).
- **Bun** runtime (OpenCode's plugin host loads the TypeScript sources directly — no build step).
- Cross-platform: Windows, macOS and Linux. Paths, PATH scanning and case-insensitive filesystems are handled per platform.

## Install

```sh
opencode plugin add github:zhongpingyong/opencode-sync
```

Or declare it in your `opencode.jsonc` (global `~/.config/opencode/opencode.jsonc` or a project-level file):

```jsonc
{
  "plugins": ["github:zhongpingyong/opencode-sync"]
}
```

Working from your own fork? Replace `zhongpingyong` with your GitHub username.

For local development, install from a **committed** checkout via a Git file URL (absolute path):

```sh
opencode plugin add git+file:///path/to/opencode-sync
# Windows example:
opencode plugin add git+file:///C:/Users/you/opencode-sync
```

Note: on OpenCode v2.6.6, plain paths and `file:` specifiers are rejected ("Plugin target must be an npm registry package or Git package specifier") — `plugin add` accepts npm registry or Git specifiers only.

Restart OpenCode (or start a new session) so the plugin loads. You should see the `opencode-sync` commands in the command palette and the `/ocsync` slash command.

## Onboarding: `/ocsync init`

Run `/ocsync init` (or the **Initialize opencode-sync central repo** palette command). You are prompted for:

1. **Central repo URL** — e.g. `git@github.com:you/opencode-sync.git`. Leave empty for a local-only repo (add a remote later by re-running init). **Use a PRIVATE repo.**
2. **Local repo directory** — where the central repo lives on this machine. Default: `~/.opencode-sync`. A leading `~/` expands to your home directory; other relative paths resolve against the current project directory.
3. **Sanitize exports (optional)** — type `yes` to export conversations through the CLI's `--sanitize` flag. Esc/empty means no.

What init does:

- Checks prerequisites **before creating anything**: git runs, the OpenCode CLI resolves and runs, and (with a URL) the remote is reachable (`git ls-remote`). Missing git, a missing CLI or an auth failure produce an actionable error and leave nothing half-initialized.
- Clones the remote, or creates a local repo. An **existing non-git directory is adopted, never overwritten**: init fetches the remote history and adopts it with a mixed reset (your local files are kept; remote files missing locally are restored), so the first push works.
- Writes `sync.config.json` and an empty `manifest.json` (existing ones are kept) and **commits them**, so the working tree is clean and the first push delivers them.
- Establishes this machine's **machineId**: sanitized hostname + random suffix (e.g. `desktop-3f9c2a1b`), stored in OpenCode's local plugin storage — a config pulled from another machine can never flip your identity. The shared config records only the *first* machine that initialized the repo.

Init is **idempotent and resumable**: local identity is recorded last, so a failed init leaves the machine unconfigured and a re-run completes the setup. Re-running reuses the stored machineId and repo.

## Usage: `/ocsync`

1. Run `/ocsync` in a project.
2. Pick a conversation from the list (newest first; child sessions sync automatically with their root).
3. Use the footer actions:
   - **Push (`p`)** — export the conversation tree + its files to the central repo, commit and push.
   - **Pull (`l`)** — fetch from the central repo and import newer incoming versions of this conversation.
   - **Pull all (`a`)** — pull every incoming conversation.
   - **File mode (`f`)** — cycle `session` → `directory` → repo default.
   - **Enter** pushes the selected conversation; **Esc** closes.

`/ocsync init` re-runs onboarding at any time.

### File modes

- `session` (default): only files **written by tool calls in the synced sessions** are collected.
- `directory`: the whole project directory is collected (minus `ignores`, default `node_modules` and `.git`).
- The repo-wide default lives in `sync.config.json` (`fileMode`); an explicit per-push mode overrides it.

### Project mappings

Sessions are matched to projects by a stable `projectKey`. New sessions derive the key from the OpenCode project id; existing manifest entries keep their stored key (v1 choice: keys are never rewritten, so history stays stable across machines). Each machine records its own local directory per project in `sync.config.json`; if a project is unmapped on this machine, Pull prompts you to map it (defaults to the current project directory) and retries. Mapping a project commits the shared config and pushes it best-effort, so the mapping reaches the central repo and the working tree stays clean for the next sync.

## Desktop GUI (`/ocsync` dialog)

The OpenCode **Desktop** app loads a window-half GUI shell from `gui/` (exported as `./gui-experimental`, targeting GUI plugin contract **1.22**). It opens the same backend through `Server.RpcAsync("opencode-sync", …)` — no separate sync engine.

- Run `/ocsync` in Desktop to open the sync dialog. If this machine isn't initialized yet, the dialog shows the **init form** (repo URL, local repo dir, sanitize) instead.
- `/ocsync init` (or the **opencode-sync: Initialize central repo** palette command) opens the init form directly.
- The sync view lists conversations (newest first) with **multi-select** checkboxes, plus **Select all / Clear**.
- Footer actions: **Push selected**, **Pull selected**, **Pull all**, **Refresh**, and a **Files** button that cycles `repo default → session → directory`.
- When a Pull skips sessions for an **unmapped project**, the dialog shows an inline local-directory field per project (prefilled with the current folder) and a **Map & retry Pull** button: it calls `mapProject` for each, then retries the same Pull. Projects past the inline field limit (or with an unknown key) get a manual-mapping note.
- Results and errors appear inline in the dialog and as toasts.
- **Languages:** the dialog follows the Desktop interface language via the host `I18n` service. Catalogs live in `gui/locales/<id>.json` — English (`en`, fallback) and Simplified Chinese (`zh`) ship today. Switch Desktop's interface language to 简体中文 to see the Chinese UI; other languages fall back to English. An open dialog re-localizes instantly on a language switch. Adding a language is just a new catalog file with the same keys. (Palette command titles are translated at plugin load and refresh on reload/restart.)

First load: Desktop lists the plugin's provenance and requested capability (`server-rpc`) and asks you to **approve** it (approval is keyed to the files' SHA-256, so editing the GUI files prompts re-approval). The GUI shell only requests `server-rpc`; all reads/writes go through the existing server RPC contract.

The GUI folder is self-contained (`gui/plugin.toml`, `gui/init.ts`, `gui/logic.ts`, `gui/locales/`): Desktop's loader reads only files inside the plugin folder, and `logic.ts` holds the pure, unit-tested helpers (wording is injected via a translator, so the same helpers serve every language).

## What syncs

- The **session tree**: the selected conversation and all its child sessions, as OpenCode export bundles (`{info, messages}` JSON).
- The **generated files** for those sessions (see file modes), stored under `projects/<projectKey>/files/…` with their project-relative layout.
- `manifest.json` — per-session metadata (source id, root/parent links, `updated` timestamp, per-machine local ids, file lists).
- `sync.config.json` — shared defaults (file mode, sanitize, ignores) and per-machine project directories.

## Safety model

- **Backup before overwrite**: any local file a Pull would overwrite is copied to a backup root (`<repoDir>-backup`, outside the repo) first. Repeat backups never clobber earlier versions (`.bak-1`, `.bak-2`, …).
- **No deletion propagation**: Pull is additive for files and never deletes local sessions that are absent from the repo. Replacing a newer incoming session backs up the local version first; if the import fails, the backup is restored automatically.
- **Conflicts = live-updated compare**: incoming vs local is decided by the session's live `updated` timestamp, not stale manifest data. A locally newer session (including unrecorded local children) is skipped (`local-newer`) and restored from backup, never silently clobbered.
- **Running sessions are never touched**: a session (or any descendant) that is running is skipped; the check is re-run immediately before any destructive delete.
- **Failed pushes lose nothing**: the local commit stays pending and the remote ref never moves on failure. A retry delivers the pending commit when the remote is **unchanged**. If the remote **advanced and the histories diverged**, the merge is aborted cleanly — no stuck state, your pending commit intact — and reported as an actionable error; reconcile manually or retry (automatic reconciliation is a planned enhancement).
- **Path safety**: collected/restored file paths must stay inside the project/destination (lexical + symlink checks); nothing is written outside its root.

## Privacy

- Your central repo contains **full conversation content and generated files**. Use a **private** repo; init always reminds you.
- `sanitize: true` (via init's third prompt or `sync.config.json`) exports through `opencode session export --sanitize`. Once enabled, a later init without the flag never disables it.
- Nothing is sent anywhere except your own Git remote.

## Central repo layout

```
<repoDir>/
  sync.config.json
  manifest.json
  projects/<projectKey>/
    sessions/<sourceId>.json      # export bundles
    files/<project-relative …>    # collected files
```

## Development

```sh
bun install
bun test          # headless unit/integration suite (no network, no live session import/delete)
bunx tsc --noEmit
bunx tsc --noEmit -p gui/tsconfig.json   # Desktop GUI shell against contract 1.22 types
```

## License

MIT — see [LICENSE](./LICENSE).
