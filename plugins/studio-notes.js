// studio-notes.js — context-management protocol for small self-hosted models.
//
// Applies ONLY to requests routed through the "studio" provider (the router
// on the Mac Studio). Frontier models (GLM etc.) never see the directions,
// never get the notes directory, and never receive the compact_session tool.
//
// Why: these models run a real 128K context window (set in opencode.jsonc),
// and hitting the ceiling triggers a mid-task force-compaction that wrecks
// quality. This plugin gives them an offload-and-compact protocol instead.

import { Plugin } from "@opencode/plugin"
import { mkdir } from "node:fs/promises"

// Providers that get the small-model protocol. Extend when new tiny models appear.
const SMALL_PROVIDERS = new Set(["studio"])

const directions = (dir) => `# Local model operating rules

You run on a small local model with a 128K-token context window shared by everything: system, tools, conversation, your output. When it fills, OpenCode force-compacts mid-task and quality collapses. Managing context is your responsibility.

## Session notes
Dedicated notes directory (already created): ${dir}
- Write frequent small markdown notes: one file per topic, short kebab-case name, few bullets each.
- Note immediately: project facts, decisions, file locations, subtask results — anything you may need later.
- Recall by ripgrep/grep over that directory instead of re-reading source files or dredging the conversation.

## Context discipline
- Never repeat long tool output in replies. Extract what matters; store the rest in a note.
- Keep replies tight. Recap only what changed.
- Prefer one focused tool call per step over batched exploration dumps.

## Compaction
- At each logical breaking point (subtask complete, exploration finished, plan settled): write a checkpoint note to the notes directory, then call the compact_session tool.
- Never call compact_session mid-task.
- Never let the conversation grow unchecked: compact at clean boundaries, never hit the window ceiling.`

export default Plugin.define({
  id: "studio-notes",
  setup: async (ctx) => {
    // Self-service compaction tool. Registered globally, but stripped from
    // every non-studio request below, and the executor double-checks the
    // session's model so frontier models can never trigger it.
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "compact_session",
        description:
          "Compact this session now. Call ONLY at a logical breaking point (subtask done, exploration finished, plan settled) — never mid-task. Write a checkpoint note to your notes directory first.",
        input: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        execute: async (_input, context) => {
          try {
            const session = await ctx.session.get({ sessionID: context.sessionID })
            const providerID = session?.model?.providerID
            if (providerID && !SMALL_PROVIDERS.has(providerID)) {
              return { content: "compact_session is only for local studio models. Continue normally." }
            }
          } catch {
            // Session lookup failed; fall through — compaction is harmless.
          }
          await ctx.session.compact({ sessionID: context.sessionID })
          return { content: "Compaction scheduled at the next step boundary." }
        },
      })
    })

    // Per-request: studio models get the protocol + notes dir; everything
    // else loses the compact_session tool from its request snapshot.
    const ensured = new Set()
    await ctx.session.hook("context", async (event) => {
      if (SMALL_PROVIDERS.has(event.model.providerID)) {
        const dir = `/tmp/${event.sessionID}`
        if (!ensured.has(event.sessionID)) {
          await mkdir(dir, { recursive: true })
          ensured.add(event.sessionID)
        }
        event.system.push({ type: "text", text: directions(dir) })
      } else {
        delete event.tools["compact_session"]
      }
    })
  },
})
