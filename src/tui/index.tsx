/**
 * opencode-sync TUI plugin entry (Task 10).
 *
 * Registers `/ocsync` (id opencode-sync.sync) and the init command
 * (id opencode-sync.init); all logic lives in ./plugin so it is testable
 * headlessly without the host-provided Solid runtime. No custom JSX dialog
 * in v1: the single-select `dialog.select` + footer actions cover the design
 * (multi-select via dialog.show JSX is a deferred enhancement).
 */
import { Plugin } from "@opencode/plugin/tui"
import { setupSync } from "./plugin"

export default Plugin.define({
  id: "opencode-sync-tui",
  setup: setupSync,
})
