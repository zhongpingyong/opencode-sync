import { Plugin, Rpc } from "@opencode/plugin"
import { run } from "../core/exec"
import { opencodeCliPath } from "../core/paths"

/**
 * Tiny readout RPC for the feasibility spike: lets a headless check fetch the
 * recorded versions over HTTP (POST /api/rpc/opencode-sync/result).
 */
const spikeRpc = Rpc.define({
  id: "opencode-sync",
  methods: {
    result: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: { git: { type: "string" }, opencode: { type: "string" } },
        required: ["git", "opencode"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})

export default Plugin.define({
  id: "opencode-sync",
  async setup(ctx) {
    const g = await run("git", ["--version"])
    if (g.code !== 0) throw new Error(`git --version exited ${g.code}: ${g.stderr.trim()}`)
    const o = await run(opencodeCliPath(), ["--version"])
    if (o.code !== 0) throw new Error(`opencode --version exited ${o.code}: ${o.stderr.trim()}`)
    const spike = { git: g.stdout.trim(), opencode: o.stdout.trim() }
    await ctx.storage.set("spike", spike)
    await ctx.rpc.register(spikeRpc, {
      result: async () => (await ctx.storage.get("spike")) ?? spike,
    })
  },
})