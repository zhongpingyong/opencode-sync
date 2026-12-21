import { test, expect, afterEach } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { run as realRun } from "../../src/core/exec"
import { initSync, type InitOptions, type InitStorage } from "../../src/core/init"
import type { RunFn } from "../../src/core/types"

/**
 * Robust init (Task 11 Part A). All prereq checks must happen BEFORE any
 * mutation; a failed init never leaves the machine half-configured. Fake run
 * + real temp dirs for hermetic tests; two real-git integration tests use a
 * local bare remote (NO network, NO live CLI import/delete).
 */

type Call = { cmd: string; args: string[]; opts?: { cwd?: string } }
type Result = { code: number; stdout: string; stderr: string }

const ok = (stdout = ""): Result => ({ code: 0, stdout, stderr: "" })

const LS_REMOTE_MAIN =
  "ref: refs/heads/main\tHEAD\n1111111111111111111111111111111111111111\tHEAD\n"

/**
 * Fake run answering the init command sequence. `script` overrides individual
 * commands (matched by `git <first arg>` or the CLI cmd); everything else gets
 * a canned success. `git init`/`git clone` simulate their real fs effect so
 * idempotency/resume paths see a .git dir like the real thing.
 */
function fakeRun(opts: {
  cli?: string
  script?: Record<string, Result | Error>
  remote?: Result
} = {}) {
  const calls: Call[] = []
  const cli = opts.cli ?? "/fake/bin/opencode"
  const run: RunFn = async (cmd, args, o) => {
    calls.push({ cmd, args, opts: o })
    const key = cmd === "git" ? `git ${args[0]}` : cmd === cli ? "cli" : cmd
    const scripted = opts.script?.[key]
    if (scripted instanceof Error) throw scripted
    if (scripted) return scripted
    if (cmd === "git" && args[0] === "--version") return ok("git version 2.56.0")
    if (cmd === cli) return ok("opencode v2.6.6")
    if (cmd === "git" && args[0] === "ls-remote") return opts.remote ?? ok(LS_REMOTE_MAIN)
    if (cmd === "git" && args[0] === "init") {
      await mkdir(path.join(o!.cwd!, ".git"), { recursive: true })
      return ok("Initialized empty Git repository")
    }
    if (cmd === "git" && args[0] === "clone") {
      // clone <url> <dir>: simulate git creating the target with a .git dir.
      await mkdir(path.join(args[2], ".git"), { recursive: true })
      return ok("Cloning into...")
    }
    return ok()
  }
  return { run, calls, cli }
}

function fakeStorage(initial: Record<string, unknown> = {}): InitStorage & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>(Object.entries(initial))
  return {
    map,
    async get(key) {
      return map.get(key)
    },
    async set(key, value) {
      map.set(key, value)
    },
  }
}

const created: string[] = []
async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `ocsync-init-${label}-`))
  created.push(dir)
  return dir
}
afterEach(async () => {
  while (created.length > 0) {
    await rm(created.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

/** Standard options: fake run/storage, injected hostname/suffix, temp base. */
async function setup(over: Partial<InitOptions> & { base?: string } = {}) {
  const base = over.base ?? (await tempDir("base"))
  const fr = fakeRun()
  const storage = fakeStorage()
  const opts: InitOptions = {
    storage,
    baseDir: base,
    defaultRepoDir: path.join(base, "default-repo"),
    run: fr.run,
    cliPath: () => fr.cli,
    hostname: () => "TestHost",
    newSuffix: () => "abcd1234",
    ...over,
  }
  return { base, opts, storage, calls: fr.calls, fr }
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (err) {
    return err as Error
  }
  throw new Error("expected the promise to reject, but it resolved")
}

const gitMutation = (c: Call) =>
  c.cmd === "git" && !["--version", "ls-remote"].includes(c.args[0])

// --- prereq checks BEFORE mutating ------------------------------------------

test("missing git (spawn ENOENT) -> actionable error; nothing created, no mutations", async () => {
  const { opts, storage, calls } = await setup()
  const repoDir = path.join(opts.baseDir, "central")
  const fr = fakeRun({
    script: { "git --version": new Error('Failed to execute "git": spawn git ENOENT') },
  })
  const err = await rejection(initSync({ repoDir }, { ...opts, run: fr.run }))
  expect(err.message).toMatch(/git/i)
  expect(err.message).toMatch(/install/i)
  expect(existsSync(repoDir)).toBe(false)
  expect(storage.map.size).toBe(0)
  expect(fr.calls.some(gitMutation)).toBe(false)
  expect(calls.length).toBe(0) // the injected fake run was never used
})

test("git present but --version exits non-zero -> actionable error, nothing created", async () => {
  const { opts, storage } = await setup()
  const repoDir = path.join(opts.baseDir, "central")
  const fr = fakeRun({ script: { "git --version": { code: 1, stdout: "", stderr: "broken git" } } })
  const err = await rejection(initSync({ repoDir }, { ...opts, run: fr.run }))
  expect(err.message).toMatch(/git/i)
  expect(existsSync(repoDir)).toBe(false)
  expect(storage.map.size).toBe(0)
  expect(fr.calls.some(gitMutation)).toBe(false)
})

test("missing OpenCode CLI -> actionable error naming the CLI; nothing created", async () => {
  const { opts, storage } = await setup()
  const repoDir = path.join(opts.baseDir, "central")
  const fr = fakeRun()
  const err = await rejection(
    initSync(
      { repoDir },
      {
        ...opts,
        run: fr.run,
        cliPath: () => {
          throw new Error("opencode CLI not found. Install OpenCode (https://opencode.ai).")
        },
      },
    ),
  )
  expect(err.message).toMatch(/opencode/i)
  expect(err.message).toMatch(/install/i)
  expect(existsSync(repoDir)).toBe(false)
  expect(storage.map.size).toBe(0)
  expect(fr.calls.some(gitMutation)).toBe(false)
})

test("CLI resolves but fails to run -> actionable error; nothing created", async () => {
  const { opts, storage } = await setup()
  const repoDir = path.join(opts.baseDir, "central")
  const fr = fakeRun({
    cli: "/fake/bin/opencode",
    script: { cli: new Error('Failed to execute "/fake/bin/opencode": spawn ENOENT') },
  })
  const err = await rejection(initSync({ repoDir }, { ...opts, run: fr.run, cliPath: () => fr.cli }))
  expect(err.message).toMatch(/opencode|CLI/i)
  expect(existsSync(repoDir)).toBe(false)
  expect(storage.map.size).toBe(0)
  expect(fr.calls.some(gitMutation)).toBe(false)
})

test("remote auth failure -> clear message naming the URL; NOT half-initialized", async () => {
  const { opts, storage } = await setup()
  const repoDir = path.join(opts.baseDir, "central")
  const url = "git@github.com:you/opencode-sync.git"
  const fr = fakeRun({
    remote: { code: 128, stdout: "", stderr: "git@github.com: Permission denied (publickey)." },
  })
  const err = await rejection(initSync({ repoDir, repoUrl: url }, { ...opts, run: fr.run }))
  expect(err.message).toContain(url)
  expect(err.message).toMatch(/credential|auth|access/i)
  expect(err.message).toMatch(/publickey/)
  expect(existsSync(repoDir)).toBe(false)
  expect(storage.map.size).toBe(0)
  expect(fr.calls.some(gitMutation)).toBe(false)
})

test("remote ls-remote spawn failure (network) -> clear message, nothing created", async () => {
  const { opts, storage } = await setup()
  const repoDir = path.join(opts.baseDir, "central")
  const fr = fakeRun({
    script: { "git ls-remote": new Error('Failed to execute "git": Could not resolve host') },
  })
  const err = await rejection(
    initSync({ repoDir, repoUrl: "https://github.com/you/opencode-sync.git" }, { ...opts, run: fr.run }),
  )
  expect(err.message).toMatch(/remote|access/i)
  expect(existsSync(repoDir)).toBe(false)
  expect(storage.map.size).toBe(0)
})

// --- happy paths -------------------------------------------------------------

test("local init (no remote): repo + config + empty manifest + machineId; private-repo warning", async () => {
  const { opts, storage, calls } = await setup()
  const repoDir = path.join(opts.baseDir, "central")
  const out = await initSync({ repoDir }, opts)
  expect(out.ok).toBe(true)
  expect(out.repoDir).toBe(repoDir)
  expect(out.machineId).toBe("testhost-abcd1234")
  expect(existsSync(path.join(repoDir, ".git"))).toBe(true)
  const cfg = JSON.parse(await readFile(path.join(repoDir, "sync.config.json"), "utf8"))
  expect(cfg.machineId).toBe(out.machineId)
  expect(cfg.sanitize).toBe(false)
  const manifest = JSON.parse(await readFile(path.join(repoDir, "manifest.json"), "utf8"))
  expect(manifest).toEqual({ version: 1, sessions: {} })
  expect(storage.map.get("repoDir")).toBe(repoDir)
  expect(storage.map.get("machineId")).toBe(out.machineId)
  expect(typeof storage.map.get("backupDir")).toBe("string")
  expect(out.warnings.join(" ")).toMatch(/PRIVATE/i)
  expect(out.message).toMatch(/Local central repo/)
  // git init ran in repoDir; no clone, no ls-remote (no remote given).
  expect(calls.some((c) => c.cmd === "git" && c.args[0] === "init" && c.opts?.cwd === repoDir)).toBe(true)
  expect(calls.some((c) => c.args[0] === "clone" || c.args[0] === "ls-remote")).toBe(false)
})

test("remote init clones into a fresh dir; config + manifest + machineId written", async () => {
  const { opts, storage, calls } = await setup()
  const repoDir = path.join(opts.baseDir, "central")
  const url = "git@github.com:you/opencode-sync.git"
  const out = await initSync({ repoDir, repoUrl: url }, opts)
  expect(out.ok).toBe(true)
  const clone = calls.find((c) => c.cmd === "git" && c.args[0] === "clone")
  expect(clone?.args).toEqual(["clone", url, repoDir])
  expect(clone?.opts?.cwd).toBe(path.dirname(repoDir))
  expect(existsSync(path.join(repoDir, "sync.config.json"))).toBe(true)
  expect(existsSync(path.join(repoDir, "manifest.json"))).toBe(true)
  expect(storage.map.get("machineId")).toBe(out.machineId)
  expect(out.message).toContain(url)
  expect(out.warnings.join(" ")).toMatch(/PRIVATE/i)
})

test("machineId is hostname + random suffix, sanitized; stored id is reused", async () => {
  const { opts } = await setup()
  const repoDir = path.join(opts.baseDir, "central")
  const out = await initSync(
    { repoDir },
    { ...opts, hostname: () => "My  Host!Name", newSuffix: () => "ffff0000" },
  )
  expect(out.machineId).toBe("my-host-name-ffff0000")
  // A stored machineId is NEVER regenerated or flipped.
  const storage2 = fakeStorage({ machineId: "stable-existing-id" })
  const out2 = await initSync({ repoDir }, { ...opts, storage: storage2 })
  expect(out2.machineId).toBe("stable-existing-id")
})

test("init never overwrites another machine's claim in sync.config.json", async () => {
  const { opts } = await setup()
  const repoDir = path.join(opts.baseDir, "central")
  await mkdir(repoDir, { recursive: true })
  await writeFile(
    path.join(repoDir, "sync.config.json"),
    JSON.stringify({ version: 1, machineId: "other-machine", projects: {}, fileMode: "session", sanitize: false, ignores: [] }),
    "utf8",
  )
  const out = await initSync({ repoDir }, opts)
  const cfg = JSON.parse(await readFile(path.join(repoDir, "sync.config.json"), "utf8"))
  expect(cfg.machineId).toBe("other-machine")
  expect(out.machineId).toBe("testhost-abcd1234") // local identity is separate
})

test("init is idempotent: re-run reuses machineId/repo and keeps config + manifest", async () => {
  const { opts, storage, calls } = await setup()
  const repoDir = path.join(opts.baseDir, "central")
  const first = await initSync({ repoDir }, opts)
  const cfgBefore = await readFile(path.join(repoDir, "sync.config.json"), "utf8")
  const second = await initSync({ repoDir }, opts)
  expect(second.machineId).toBe(first.machineId)
  expect(second.repoDir).toBe(first.repoDir)
  expect(await readFile(path.join(repoDir, "sync.config.json"), "utf8")).toBe(cfgBefore)
  expect(storage.map.get("machineId")).toBe(first.machineId)
  // The second run adopts the existing .git — no second `git init`.
  expect(calls.filter((c) => c.cmd === "git" && c.args[0] === "init").length).toBe(1)
})

test("existing non-git dir with remote history is adopted: fetch + reset keeps local files", async () => {
  const { opts, calls } = await setup()
  const repoDir = path.join(opts.baseDir, "central")
  await mkdir(repoDir, { recursive: true })
  await writeFile(path.join(repoDir, "keep.txt"), "local content", "utf8")
  const url = "git@github.com:you/opencode-sync.git"
  const out = await initSync({ repoDir, repoUrl: url }, opts)
  expect(out.ok).toBe(true)
  const seq = calls.filter((c) => c.cmd === "git").map((c) => c.args[0])
  // prereqs first, then: init, remote list + add (gitSetRemote), fetch, reset,
  // ls-files (missing-file restore list), branch rename, upstream, then the
  // config+manifest commit (add + commit) that keeps the tree clean.
  expect(seq).toEqual([
    "--version", "ls-remote", "init", "remote", "remote", "fetch", "reset", "ls-files", "branch", "branch", "add", "commit",
  ])
  const reset = calls.find((c) => c.args[0] === "reset")
  expect(reset?.args).toEqual(["reset", "--mixed", "1111111111111111111111111111111111111111"])
  const rename = calls.filter((c) => c.args[0] === "branch")[0]
  expect(rename.args).toEqual(["branch", "-m", "main"])
  const upstream = calls.filter((c) => c.args[0] === "branch")[1]
  expect(upstream.args).toEqual(["branch", "--set-upstream-to=origin/main"])
  expect(await readFile(path.join(repoDir, "keep.txt"), "utf8")).toBe("local content")
})

test("existing non-git dir with EMPTY remote: init + remote only, no reset", async () => {
  const { opts, calls } = await setup()
  const repoDir = path.join(opts.baseDir, "central")
  await mkdir(repoDir, { recursive: true })
  const fr = fakeRun({ remote: ok("") })
  const out = await initSync(
    { repoDir, repoUrl: "git@github.com:you/empty.git" },
    { ...opts, run: fr.run },
  )
  expect(out.ok).toBe(true)
  const seq = fr.calls.filter((c) => c.cmd === "git").map((c) => c.args[0])
  expect(seq).toEqual(["--version", "ls-remote", "init", "remote", "remote", "add", "commit"])
})

test("--sanitize wires into config; a later init without it never disables it", async () => {
  const { opts } = await setup()
  const repoDir = path.join(opts.baseDir, "central")
  await initSync({ repoDir, sanitize: true }, opts)
  const cfg1 = JSON.parse(await readFile(path.join(repoDir, "sync.config.json"), "utf8"))
  expect(cfg1.sanitize).toBe(true)
  await initSync({ repoDir }, opts)
  const cfg2 = JSON.parse(await readFile(path.join(repoDir, "sync.config.json"), "utf8"))
  expect(cfg2.sanitize).toBe(true)
})

test("failed clone leaves nothing configured; a retry completes (resumable)", async () => {
  const { opts, storage } = await setup()
  const repoDir = path.join(opts.baseDir, "central")
  const url = "git@github.com:you/opencode-sync.git"
  let failClone = true
  const run: RunFn = async (cmd, args, o) => {
    if (cmd === "git" && args[0] === "clone" && failClone) {
      throw new Error("Failed to execute git clone: early EOF")
    }
    return opts.run!(cmd, args, o)
  }
  const err = await rejection(initSync({ repoDir, repoUrl: url }, { ...opts, run }))
  expect(err.message).toMatch(/clone|EOF/i)
  expect(storage.map.size).toBe(0) // NOT half-initialized
  failClone = false
  const out = await initSync({ repoDir, repoUrl: url }, { ...opts, run })
  expect(out.ok).toBe(true)
  expect(storage.map.get("machineId")).toBe(out.machineId)
  expect(existsSync(path.join(repoDir, "sync.config.json"))).toBe(true)
})

test("relative repoDir resolves against baseDir (the location), not process cwd", async () => {
  const { opts, base } = await setup()
  const out = await initSync({ repoDir: "central" }, opts)
  expect(out.repoDir).toBe(path.join(base, "central"))
})

test("relative local repoUrl resolves against baseDir; URL forms pass through", async () => {
  const { opts, base, calls } = await setup()
  await initSync({ repoDir: "central", repoUrl: path.join("..", "remote.git") }, opts)
  const ls = calls.find((c) => c.args[0] === "ls-remote")
  expect(ls?.args[2]).toBe(path.resolve(base, "..", "remote.git"))
  const url = "https://github.com/you/opencode-sync.git"
  await initSync({ repoDir: "central2", repoUrl: url }, opts)
  const ls2 = calls.filter((c) => c.args[0] === "ls-remote")[1]
  expect(ls2?.args[2]).toBe(url)
})

test("default repoDir is used when neither input nor storage supplies one", async () => {
  const { opts } = await setup()
  const out = await initSync({}, opts)
  expect(out.repoDir).toBe(opts.defaultRepoDir)
})

// --- real-git integration (local bare remote; NO network, NO live CLI) -------

/** Hybrid run: git commands hit REAL git; the CLI is faked (never spawned). */
const hybridRun = (cli: string): RunFn => async (cmd, args, o) => {
  if (cmd === cli) return ok("opencode v2.6.6")
  return realRun(cmd, args, o)
}

async function seedBareRemote(): Promise<{ bare: string; sha: string }> {
  const bare = await tempDir("bare")
  expect((await realRun("git", ["init", "--bare"], { cwd: bare })).code).toBe(0)
  const work = await tempDir("seed")
  expect((await realRun("git", ["clone", bare, work], { cwd: tmpdir() })).code).toBe(0)
  await writeFile(path.join(work, "seed.txt"), "seeded", "utf8")
  expect((await realRun("git", ["add", "seed.txt"], { cwd: work })).code).toBe(0)
  expect((await realRun("git", ["commit", "-m", "seed"], { cwd: work })).code).toBe(0)
  const branch = (await realRun("git", ["symbolic-ref", "--short", "HEAD"], { cwd: work })).stdout.trim()
  expect((await realRun("git", ["push", "-u", "origin", "HEAD"], { cwd: work })).code).toBe(0)
  expect((await realRun("git", ["symbolic-ref", "HEAD", `refs/heads/${branch}`], { cwd: bare })).code).toBe(0)
  const sha = (await realRun("git", ["rev-parse", "HEAD"], { cwd: work })).stdout.trim()
  return { bare, sha }
}

test("real git: init clones a local bare remote; config + manifest land in the clone", async () => {
  const { bare } = await seedBareRemote()
  const base = await tempDir("real-base")
  const repoDir = path.join(base, "central")
  const fr = fakeRun()
  const storage = fakeStorage()
  const out = await initSync(
    { repoDir, repoUrl: bare },
    {
      storage,
      baseDir: base,
      defaultRepoDir: repoDir,
      run: hybridRun(fr.cli),
      cliPath: () => fr.cli,
      hostname: () => "realhost",
      newSuffix: () => "12345678",
    },
  )
  expect(out.ok).toBe(true)
  expect(existsSync(path.join(repoDir, "seed.txt"))).toBe(true)
  expect(existsSync(path.join(repoDir, "sync.config.json"))).toBe(true)
  expect(existsSync(path.join(repoDir, "manifest.json"))).toBe(true)
  expect(storage.map.get("machineId")).toBe("realhost-12345678")
})

test("real git: adopting a non-git dir fetches history; local file kept; first push succeeds", async () => {
  const { bare, sha } = await seedBareRemote()
  const base = await tempDir("real-adopt")
  const repoDir = path.join(base, "central")
  await mkdir(repoDir, { recursive: true })
  await writeFile(path.join(repoDir, "keep.txt"), "precious local", "utf8")
  const fr = fakeRun()
  const out = await initSync(
    { repoDir, repoUrl: bare },
    {
      storage: fakeStorage(),
      baseDir: base,
      defaultRepoDir: repoDir,
      run: hybridRun(fr.cli),
      cliPath: () => fr.cli,
      hostname: () => "realhost",
      newSuffix: () => "87654321",
    },
  )
  expect(out.ok).toBe(true)
  // Local content survived the adoption.
  expect(await readFile(path.join(repoDir, "keep.txt"), "utf8")).toBe("precious local")
  // History adopted: the remote's seed commit is an ancestor of HEAD (init adds
  // a config+manifest commit on top so the tree is clean), seed.txt restored.
  expect((await realRun("git", ["merge-base", "--is-ancestor", sha, "HEAD"], { cwd: repoDir })).code).toBe(0)
  expect(existsSync(path.join(repoDir, "seed.txt"))).toBe(true)
  // The FIRST push works (no non-fast-forward rejection): commit keep.txt, push.
  expect((await realRun("git", ["add", "keep.txt"], { cwd: repoDir })).code).toBe(0)
  expect((await realRun("git", ["commit", "-m", "adopt local"], { cwd: repoDir })).code).toBe(0)
  const push = await realRun("git", ["push", "-u", "origin", "HEAD"], { cwd: repoDir })
  expect(push.code).toBe(0)
})

// --- Task 11 review fixes: tilde expansion + partial-adoption resume ---------

test("repoDir '~/foo' expands to the user's homedir, never a literal ~ dir", async () => {
  const home = await tempDir("home")
  const { opts, base } = await setup({ homeDir: () => home })
  const out = await initSync({ repoDir: "~/foo" }, opts)
  expect(out.repoDir).toBe(path.join(home, "foo"))
  expect(existsSync(path.join(home, "foo", ".git"))).toBe(true)
  // No literal "~" directory anywhere under the location dir.
  expect(existsSync(path.join(base, "~"))).toBe(false)
})

test("repoDir '~\\foo' (Windows separator) and bare '~' also expand", async () => {
  const home = await tempDir("home2")
  const { opts } = await setup({ homeDir: () => home })
  const out = await initSync({ repoDir: "~\\foo" }, opts)
  expect(out.repoDir).toBe(path.join(home, "foo"))
  const out2 = await initSync({ repoDir: "~" }, { ...opts, storage: fakeStorage() })
  expect(out2.repoDir).toBe(home)
})

test("existing git repo with UNBORN HEAD (failed first adoption) retries history adoption on re-run", async () => {
  const { opts, calls } = await setup()
  const repoDir = path.join(opts.baseDir, "central")
  // Simulate a first init that failed AFTER git init + remote: .git exists,
  // HEAD unborn, local file present.
  await mkdir(path.join(repoDir, ".git"), { recursive: true })
  await writeFile(path.join(repoDir, "keep.txt"), "local content", "utf8")
  const fr = fakeRun({
    script: {
      "git rev-parse": { code: 128, stdout: "", stderr: "fatal: ambiguous argument 'HEAD': unknown revision" },
    },
  })
  const out = await initSync(
    { repoDir, repoUrl: "git@github.com:you/opencode-sync.git" },
    { ...opts, run: fr.run },
  )
  expect(out.ok).toBe(true)
  const seq = fr.calls.filter((c) => c.cmd === "git").map((c) => c.args[0])
  // remote (re)point, unborn check, then the FULL adoption sequence, then the
  // config+manifest commit (add + commit).
  expect(seq).toEqual([
    "--version", "ls-remote", "remote", "remote", "rev-parse", "fetch", "reset", "ls-files", "branch", "branch", "add", "commit",
  ])
  expect(await readFile(path.join(repoDir, "keep.txt"), "utf8")).toBe("local content")
  expect(calls.length).toBe(0) // the setup fake was replaced; nothing leaked to it
})

test("existing git repo WITH commits is never reset: remote only (no loss path)", async () => {
  const { opts } = await setup()
  const repoDir = path.join(opts.baseDir, "central")
  await mkdir(path.join(repoDir, ".git"), { recursive: true })
  const fr = fakeRun() // rev-parse succeeds (HEAD born) by default
  const out = await initSync(
    { repoDir, repoUrl: "git@github.com:you/opencode-sync.git" },
    { ...opts, run: fr.run },
  )
  expect(out.ok).toBe(true)
  const seq = fr.calls.filter((c) => c.cmd === "git").map((c) => c.args[0])
  expect(seq).toEqual(["--version", "ls-remote", "remote", "remote", "rev-parse", "add", "commit"])
})

test("real git: re-run after a failed first adoption (init+remote only) completes history adoption; first push succeeds", async () => {
  const { bare, sha } = await seedBareRemote()
  const base = await tempDir("real-resume")
  const repoDir = path.join(base, "central")
  await mkdir(repoDir, { recursive: true })
  await writeFile(path.join(repoDir, "keep.txt"), "precious local", "utf8")
  // Simulate the partial first init: git init + remote add, then "failure"
  // before fetch/reset ever ran. HEAD is unborn.
  expect((await realRun("git", ["init"], { cwd: repoDir })).code).toBe(0)
  expect((await realRun("git", ["remote", "add", "origin", bare], { cwd: repoDir })).code).toBe(0)
  expect((await realRun("git", ["rev-parse", "--verify", "HEAD"], { cwd: repoDir })).code).not.toBe(0)

  const fr = fakeRun()
  const out = await initSync(
    { repoDir, repoUrl: bare },
    {
      storage: fakeStorage(),
      baseDir: base,
      defaultRepoDir: repoDir,
      run: hybridRun(fr.cli),
      cliPath: () => fr.cli,
      hostname: () => "realhost",
      newSuffix: () => "abcdabcd",
    },
  )
  expect(out.ok).toBe(true)
  // History adopted on the RE-RUN: the remote commit is an ancestor of HEAD
  // (init adds a config+manifest commit on top), seed restored.
  expect((await realRun("git", ["merge-base", "--is-ancestor", sha, "HEAD"], { cwd: repoDir })).code).toBe(0)
  expect(existsSync(path.join(repoDir, "seed.txt"))).toBe(true)
  expect(await readFile(path.join(repoDir, "keep.txt"), "utf8")).toBe("precious local")
  // First push works.
  expect((await realRun("git", ["add", "keep.txt"], { cwd: repoDir })).code).toBe(0)
  expect((await realRun("git", ["commit", "-m", "adopt local"], { cwd: repoDir })).code).toBe(0)
  expect((await realRun("git", ["push", "-u", "origin", "HEAD"], { cwd: repoDir })).code).toBe(0)
})
