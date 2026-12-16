// Reports `done` and `error` records for finished OpenCode sessions over OSC
// 7501, so Rex can show a done/failed badge on the tab and in the session
// picker. OpenCode v2.5.1 only reports `working` and `blocked`: when a turn
// ends its reporter sends nothing, and a finished session in a background tab
// looks idle. (Later versions add this behind `experimental["terminal-results"]`;
// this plugin brings it to v2.5.1.)
//
// Records use the same ids as the built-in reporter, so its next `working`
// report replaces ours and its clears (session leaves the tracked set, TUI
// exits) remove ours. Deliberately child records only: the root record stays
// owned by the built-in reporter (idle when nothing is busy), and Rex shows
// child-record states on tabs and in the session picker.
//
// Tracked sessions mirror the built-in reporter's set: the viewed session plus
// open tabs. Completion is detected by polling rather than by events alone,
// because an interrupt can leave a queued prompt that the runner promotes
// seconds after the interrupt event: the turn restarts with no completion
// events for it (observed: interrupted at T, busy again at T+17s, ~10 more
// minutes of work), and a poll sees the real busy→idle transition. Execution
// events still seed the pending state so short turns cannot fall between polls.
import { appendFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { Plugin } from "@opencode/plugin/tui"

const APP = "opencode"
const POLL_MS = 1_000
// How long a completion stays a candidate while session info catches up
// (outcome and time.idle arrive a revalidation after the busy flip).
const PENDING_TTL_MS = 10_000
const TITLE_BYTES = 192

const encoder = new TextEncoder()

// Quiet audit channel: one line per report actually sent (or rejected), for
// diagnosing tab badges without watching a terminal.
const DEBUG_FILE = "/tmp/rex_status_plugin.log"
const debug = (entry: Record<string, unknown>) => {
  try {
    appendFileSync(DEBUG_FILE, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n")
  } catch {
    // never break the TUI
  }
}

export default Plugin.define({
  id: "rex-status",
  setup(context) {
    // Root session IDs we hold a done/error record for.
    const reported = new Map<string, "done" | "error">()
    // Last-seen busy state, so each completion reports exactly once.
    const wasBusy = new Map<string, boolean>()
    // Completion candidates waiting for session info, with an expiry.
    const pending = new Map<string, number>()

    const send = (status: Record<string, unknown>) => {
      try {
        const ok = context.renderer.setProgramStatus(status as never)
        if (status.state === "done" || status.state === "error" || status.state === "clear") debug({ kind: "send", ok, status })
        return ok
      } catch (error) {
        debug({ kind: "send-error", error: String(error) })
        // A rejected report must never break the TUI.
        return false
      }
    }

    // Same id scheme as the built-in reporter, so reports interleave as replaces.
    const recordID = (sessionID: string) =>
      /^[\w.+-]{1,32}$/.test(sessionID)
        ? sessionID
        : `ses_${createHash("sha256").update(sessionID).digest("hex").slice(0, 16)}`

    const clip = (text: string | null | undefined) => {
      const clean = (text ?? "").replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ").trim()
      if (!clean) return undefined
      const bytes = encoder.encode(clean)
      if (bytes.byteLength <= TITLE_BYTES) return clean
      // Leave room for the ellipsis and drop a code point the byte cut split.
      return new TextDecoder().decode(bytes.subarray(0, TITLE_BYTES - 3)).replace(/\uFFFD+$/, "") + "…"
    }

    // The sessions this TUI reports on: the viewed session plus open tabs.
    const owned = () => {
      const ids = new Set<string>()
      const route = context.ui.router.current()
      if (route.type === "session") ids.add(context.data.session.root(route.sessionID))
      if (context.ui.tabs.enabled()) for (const tab of context.ui.tabs.list()) ids.add(tab.sessionID)
      ids.delete("")
      return ids
    }

    // The same busy condition the built-in reporter uses, including members.
    const busy = (rootID: string) =>
      context.data.session.family(rootID).some(
        (id) =>
          context.data.session.status(id) === "running" ||
          context.data.session.pending.list(id).some((item) => item.type !== "synthetic") ||
          (context.data.session.permission.list(id)?.length ?? 0) > 0 ||
          (context.data.session.form.list(id)?.length ?? 0) > 0,
      )

    const report = (rootID: string) => {
      const info = context.data.session.get(rootID)
      const time = info?.time ?? {}
      const idle = time.idle ?? 0
      if (!idle || (info?.outcome !== "succeeded" && info?.outcome !== "failed")) return false
      // Reading the visible session should not flash a badge; the TUI's
      // acknowledgement writes time.viewed = time.idle when it is watched.
      if (idle <= (time.viewed ?? 0)) return true
      const state = info.outcome === "failed" ? "error" : "done"
      reported.set(rootID, state)
      send({ state, id: recordID(rootID), app: APP, title: clip(info.title) })
      return true
    }

    const tick = () => {
      const ids = owned()
      const now = Date.now()
      for (const rootID of ids) {
        const busyNow = context.data.session.get(rootID) ? busy(rootID) : false
        const before = wasBusy.get(rootID) ?? false
        wasBusy.set(rootID, busyNow)

        // Work started again: the built-in reporter's `working` report replaces
        // ours, but clear first in case it computed no change.
        if (busyNow) {
          pending.delete(rootID)
          if (reported.delete(rootID)) send({ state: "clear", id: recordID(rootID) })
          continue
        }

        // A turn just ended: hold it as a candidate until session info settles.
        if (before) pending.set(rootID, now + PENDING_TTL_MS)
        const expires = pending.get(rootID)
        if (expires !== undefined) {
          if (now > expires) pending.delete(rootID)
          else if (report(rootID)) pending.delete(rootID)
          continue
        }

        // The result was read: take the badge down.
        if (reported.has(rootID)) {
          const time = context.data.session.get(rootID)?.time ?? {}
          if ((time.viewed ?? 0) >= (time.idle ?? 0)) {
            reported.delete(rootID)
            send({ state: "clear", id: recordID(rootID) })
          }
        }
      }
      // Sessions that left the tracked set had their records cleared by the
      // built-in reporter; stop tracking them.
      for (const id of wasBusy.keys()) if (!ids.has(id)) wasBusy.delete(id)
      for (const id of pending.keys()) if (!ids.has(id)) pending.delete(id)
    }

    // Execution events seed the pending state the moment a turn ends, so a
    // turn shorter than the poll interval still reports.
    for (const type of ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"] as const) {
      context.data.on(type, (event) => {
        const rootID = context.data.session.root(event.data.sessionID)
        pending.set(rootID, Date.now() + PENDING_TTL_MS)
      })
    }

    const timer = setInterval(tick, POLL_MS)
    return () => {
      clearInterval(timer)
      // Done and error records deliberately survive this TUI: the protocol
      // keeps them for the user to find after a process exits, and Rex takes
      // them down when the tab is read. Resumption and reads are handled by
      // the tick while it runs.
    }
  },
})
