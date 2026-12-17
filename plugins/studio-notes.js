// studio-notes.js — context-management protocol for small self-hosted models.
//
// Applies ONLY to requests routed through the "studio" provider (the router
// on the Mac Studio). Frontier models (GLM etc.) never see the directions,
// never get the notes directory, and never receive the compact_session tool.
//
// Why: these models run on limited local context windows (set per-model in
// opencode.jsonc), and hitting the ceiling triggers a mid-task force-
// compaction that wrecks quality. This plugin gives them an offload-and-
// compact protocol with a token floor, so compaction happens late (well
// past the first convenient moment) and only at clean boundaries.
//
// Note: self-hosted backend handles concurrent model requests poorly, so
// the injected directions tell studio models to use subagents serially, not
// in parallel.

import { Plugin } from "@opencode/plugin"
import { mkdir } from "node:fs/promises"

// Providers that get the small-model protocol. Extend when new tiny models appear.
const SMALL_PROVIDERS = new Set(["studio"])

// Compaction policy (fixed for large-window studio models):
//   floor  = 180K — start looking for a good compaction point (gate opens).
//   urgent = 230K — very high priority; compact at the very next break.
// Below floor: compact_session is rejected. At/above urgent: don't defer.
// (Server limit raised well above this; 300K is possible but slow/spooky.)
const FLOOR = 180_000
const URGENT = 230_000
const FALLBACK_LIMIT = 300_000
const kFmt = (n) => `${Math.round(n / 1000)}K`

const directions = (dir, limit, floor, urgent) => `# Local model operating rules

You run on a local model with a large context window (server allows high limits; ~${kFmt(limit)} reported). Context growth slows the model and raises risk of forced compaction. Manage context proactively.

## Session notes
Dedicated notes directory (already created): ${dir}
- Write frequent small markdown notes: one file per topic, short kebab-case name, few bullets each.
- Note immediately: project facts, decisions, file locations, subtask results — anything you may need later.
- Recall by ripgrep/grep over that directory instead of re-reading source files or dredging the conversation.

## Context discipline
- Never repeat long tool output in replies. Extract what matters; store the rest in a note.
- Keep replies tight. Recap only what changed.
- Prefer one focused tool call per step over batched exploration dumps.

## Subagents
- Subagents are fine and useful when appropriate.
- Self-hosted model backend handles concurrent model requests poorly. Do NOT dispatch multiple subagents in parallel.
- When using more than one subagent, run them in series (one finishes, then next). Prefer serial over parallel.

## Compaction
- At each logical breaking point (subtask complete, exploration finished, plan settled): write a checkpoint note to the notes directory.
- Compaction is GATED: compact_session is REJECTED while context usage is below ~${kFmt(floor)}. Check the "Context usage" line — do NOT call compact_session below the floor; keep working.
- ${kFmt(floor)}–${kFmt(urgent)}: start looking for a good logical break; compact at the next clean one.
- At/above ~${kFmt(urgent)}: VERY HIGH PRIORITY. Finish the current atomic step, write checkpoint note, then compact at the very next logical break. Do not start new large subtasks.
- Never compact mid-task. Never let context drift far past ${kFmt(urgent)}.`

// Rough occupancy estimate from the assembled transcript. The last assistant
// message's reported usage IS the window occupancy at that dispatch
// (input + cache read/write); anything appended since then is approximated
// at ~4 chars/token. Returns null when no assistant usage is found yet.
function estimateUsage(messages) {
  if (!Array.isArray(messages)) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    const info = m && typeof m === "object" && "info" in m ? m.info : m
    const t = info?.tokens
    const role = info?.role ?? info?.type ?? m?.role ?? m?.type
    if (t && role === "assistant") {
      let usage = (t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0)
      for (let j = i + 1; j < messages.length; j++) {
        try {
          usage += Math.ceil(JSON.stringify(messages[j]).length / 4)
        } catch {
          // unserializable message part; ignore
        }
      }
      return usage
    }
  }
  return null
}

export default Plugin.define({
  id: "studio-notes",
  setup: async (ctx) => {
    // Model context limits, resolved from the live registry and cached.
    const limits = new Map()
    let debuggedLimits = false
    let debuggedHook = false
    const limitFor = async (providerID, id) => {
      const key = `${providerID}/${id}`
      if (limits.has(key)) return limits.get(key)
      let limit = FALLBACK_LIMIT
      try {
        const models = await ctx.model.list()
        let list = models
        if (list instanceof Map) list = [...list.values()]
        else if (!Array.isArray(list) && list && typeof list === "object") list = Object.values(list)
        if (!Array.isArray(list)) list = []
        const match =
          list.find((m) => m?.providerID === providerID && m?.id === id) ??
          list.find((m) => m?.id === id)
        const ctxLimit = match?.limit?.context
        if (Number.isFinite(ctxLimit) && ctxLimit > 0) limit = ctxLimit
        if (!debuggedLimits) {
          debuggedLimits = true
          const { writeFile } = await import("node:fs/promises")
          await writeFile(
            "/tmp/studio-notes-debug.json",
            JSON.stringify(
              {
                listType: Object.prototype.toString.call(models),
                isMap: models instanceof Map,
                isArray: Array.isArray(models),
                length: Array.isArray(list) ? list.length : null,
                firstKeys: list[0] ? Object.keys(list[0]) : null,
                studioEntries: list.filter((m) => m?.providerID === "studio" || m?.id === id).map((m) => ({
                  keys: Object.keys(m ?? {}),
                  providerID: m?.providerID,
                  id: m?.id,
                  limit: m?.limit,
                })),
                resolved: { providerID, id, limit },
              },
              null,
              1,
            ),
          )
        }
      } catch (e) {
        if (!debuggedLimits) {
          debuggedLimits = true
          const { writeFile } = await import("node:fs/promises")
          await writeFile("/tmp/studio-notes-debug.json", JSON.stringify({ error: String(e?.stack ?? e) }, null, 1))
        }
      }
      limits.set(key, limit)
      return limit
    }

    // Latest usage estimate per session, refreshed on every model dispatch.
    const usage = new Map()

    // Occupancy from persisted messages (they carry per-message token usage).
    const contextEstimate = async (sessionID) => {
      try {
        const messages = await ctx.session.context({ sessionID })
        return estimateUsage(messages)
      } catch {
        return null
      }
    }

    // Self-service compaction tool. Registered globally, but stripped from
    // every non-studio request below, and the executor double-checks the
    // session's model so frontier models can never trigger it.
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "compact_session",
        description:
          `Compact this session now. GATED: rejected until context usage is at/above ~${kFmt(FLOOR)}. Between ${kFmt(FLOOR)}-${kFmt(URGENT)} compact at the next logical break; at/above ${kFmt(URGENT)} compact at the very next break (very high priority). Call ONLY at a logical breaking point — never mid-task. Write a checkpoint note to your notes directory first.`,
        input: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        execute: async (_input, context) => {
          let providerID
          try {
            const session = await ctx.session.get({ sessionID: context.sessionID })
            providerID = session?.model?.providerID
            if (providerID && !SMALL_PROVIDERS.has(providerID)) {
              return { content: "compact_session is only for local studio models. Continue normally." }
            }
          } catch {
            // Session lookup failed; fall through — compaction is harmless.
          }
          // Token floor: reject if too early. Fails open if unmeasurable.
          if (!providerID || SMALL_PROVIDERS.has(providerID)) {
            let measured = usage.get(context.sessionID) ?? null
            try {
              const messages = await ctx.session.context({ sessionID: context.sessionID })
              const est = estimateUsage(messages)
              if (est != null) measured = est
            } catch {
              // keep the cached estimate
            }
            if (measured != null && measured < FLOOR) {
              return {
                content: `Compaction rejected: context usage is ~${kFmt(measured)}, below the ${kFmt(FLOOR)} floor. Keep working — write checkpoint notes as usual, and call compact_session again at a later logical breaking point once usage is above ${kFmt(FLOOR)} (urgent at ${kFmt(URGENT)}).`,
              }
            }
            if (measured != null && measured >= URGENT) {
              await ctx.session.compact({ sessionID: context.sessionID })
              return { content: `Compaction scheduled (usage ~${kFmt(measured)} is above the ${kFmt(URGENT)} urgent mark).` }
            }
          }
          await ctx.session.compact({ sessionID: context.sessionID })
          return { content: "Compaction scheduled at the next step boundary." }
        },
      })
    })

    // Per-request: studio models get the protocol + notes dir + a live usage
    // readout; everything else loses the compact_session tool from its
    // request snapshot.
    const ensured = new Set()
    await ctx.session.hook("context", async (event) => {
      if (!SMALL_PROVIDERS.has(event.model?.providerID)) {
        delete event.tools["compact_session"]
        return
      }
      const dir = `/tmp/${event.sessionID}`
      if (!ensured.has(event.sessionID)) {
        await mkdir(dir, { recursive: true })
        ensured.add(event.sessionID)
      }
      const limit = await limitFor(event.model.providerID, event.model.id)
      let est = estimateUsage(event.messages)
      if (est == null) est = await contextEstimate(event.sessionID)
      usage.set(event.sessionID, est)
      event.system.push({ type: "text", text: directions(dir, limit, FLOOR, URGENT) })
      if (est != null) {
        const zone =
          est >= URGENT ? "URGENT — compact at next logical break" :
          est >= FLOOR ? "floor reached — compact at next good break" :
          "below floor — do not compact"
        event.system.push({
          type: "text",
          text: `Context usage: ~${kFmt(est)} of ~${kFmt(limit)} tokens. Floor: ${kFmt(FLOOR)}. Urgent: ${kFmt(URGENT)}. Status: ${zone}.`,
        })
      }
      if (!debuggedHook) {
        debuggedHook = true
        const { writeFile } = await import("node:fs/promises")
        const sample = event.messages?.[event.messages.length - 1]
        await writeFile(
          "/tmp/studio-notes-debug2.json",
          JSON.stringify(
            {
              msgCount: event.messages?.length,
              lastMsgKeys: sample ? Object.keys(sample) : null,
              lastInfoKeys: sample?.info ? Object.keys(sample.info) : null,
              lastTokens: sample?.info?.tokens ?? sample?.tokens ?? null,
              est,
              limit,
            },
            null,
            1,
          ),
        )
      }
    })
  },
})