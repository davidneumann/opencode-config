import { Plugin } from "@opencode/plugin"
import { appendFile } from "node:fs/promises"
import { readFileSync, writeFileSync } from "node:fs"
import { hostname } from "node:os"
import { $ } from "bun"

const isMac = process.platform === "darwin"
const machine = hostname().split(".")[0] ?? hostname()

// Turn-completion signals. v2.5 emits session.execution.* (not session.idle)
// for `opencode run` sessions; session.idle / session.status cover interactive
// sessions and other paths.
const DONE_TYPES = [
  "session.idle",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.status",
] as const

// A session stopped working and is waiting for the person: a permission
// prompt or a question form. These keep an agent stuck, so they matter as
// much as a finished turn — arguably more.
const STUCK_TYPES = ["permission.asked", "form.created"] as const

// Push a phone notification only when the session has gone unattended for
// this long (mirrors the old tuios rule: machine or terminal idle).
const UNATTENDED_AFTER_MS = 120_000
// One completion push per turn; one stuck push per session per 5 minutes, so
// a session asking for several approvals in a row does not buzz the phone.
const DONE_DEDUPE_MS = 10_000
const STUCK_DEDUPE_MS = 300_000

const PUSHOVER_ENDPOINT = "https://api.pushover.net/1/messages.json"
const DEBUG_FILE = "/tmp/opencode_debug.jsonl"
const STATE_FILE = "/tmp/opencode_notification_state.json"

export default Plugin.define({
  id: "notification",
  setup(ctx) {
    if (process.env.OPENCODE_NOTIFICATIONS === "false") return

    const instance = ctx.location.directory
    const controller = new AbortController()

    const handle = async (input: { kind: "done" | "stuck"; sessionID: string; body: string }) => {
      const session = await ctx.session.get({ sessionID: input.sessionID })

      // A subagent finishing is noise inside a turn; a subagent stuck on a
      // prompt blocks the turn, so stuck notifications include children.
      if (session?.parentID && input.kind === "done") {
        await debug({ instance, kind: input.kind, sessionID: input.sessionID, action: "skipped-child" })
        return
      }

      // Instances for every location receive the same event, and they share
      // one single-threaded server process, so a synchronous check-and-set
      // cannot interleave.
      const key = `${input.kind}:${input.sessionID}`
      const window = input.kind === "done" ? DONE_DEDUPE_MS : STUCK_DEDUPE_MS
      let duplicate = false
      try {
        const state = JSON.parse(readFileSync(STATE_FILE, "utf8")) as { key?: string; at?: number }
        duplicate = state.key === key && Date.now() - (state.at ?? 0) < window
      } catch {
        // no state file yet
      }
      if (duplicate) {
        await debug({ instance, kind: input.kind, sessionID: input.sessionID, action: "skipped-duplicate" })
        return
      }
      writeFileSync(STATE_FILE, JSON.stringify({ key, at: Date.now() }))

      const project = session?.location?.directory?.split("/").pop() ?? "opencode"
      const title = ["OpenCode", machine, project].join(" · ")
      const message = session?.title ? `${input.body} — ${truncate(session.title, 70)}` : input.body

      if (isMac) {
        const body = input.kind === "stuck" ? "Funk.aiff" : "Glass.aiff"
        await $`osascript -e ${`display notification "${apple(message)}" with title "${apple(title)}"`}`
        await $`afplay /System/Library/Sounds/${body}`
      } else {
        await $`notify-send ${title} ${message}`
        await $`play -n synth 0.10 tri 600 : synth 0.10 tri 800 : synth 0.12 tri 1000 vol -18dB`.quiet()
      }

      // Phone push, only when nobody is watching the session. Stuck work is
      // high priority so it stands apart from completion pushes.
      const viewed = session?.time?.viewed ?? 0
      let push: string
      if (Date.now() - viewed <= UNATTENDED_AFTER_MS) {
        push = "skipped-watching"
      } else {
        push = await pushover(title, message, input.kind === "stuck" ? 1 : 0)
      }

      await debug({ instance, kind: input.kind, sessionID: input.sessionID, project, title, message, action: "notified", push })
    }

    void (async () => {
      for await (const event of ctx.event.subscribe({ types: [...DONE_TYPES, ...STUCK_TYPES], signal: controller.signal })) {
        try {
          const data = (event as { data: Record<string, unknown> }).data

          if (event.type === "permission.asked") {
            const sessionID = data.sessionID as string | undefined
            if (!sessionID) continue
            const action = String(data.action ?? "action")
            const resource = Array.isArray(data.resources) ? String(data.resources[0] ?? "") : ""
            const detail = String(data.message ?? [action, resource].filter(Boolean).join(": "))
            await handle({ kind: "stuck", sessionID, body: `⚠️ Needs approval — ${truncate(detail, 90)}` })
            continue
          }

          if (event.type === "form.created") {
            const form = data.form as { sessionID?: string; title?: string } | undefined
            if (!form?.sessionID) continue
            await handle({ kind: "stuck", sessionID: form.sessionID, body: `❓ Question — ${truncate(String(form.title ?? "waiting for your answer"), 90)}` })
            continue
          }

          const sessionID = data.sessionID as string | undefined
          if (!sessionID) continue
          if (event.type === "session.status" && (data as { status?: string }).status !== "idle") continue

          const body =
            event.type === "session.execution.failed"
              ? "❌ Task failed"
              : event.type === "session.execution.interrupted"
                ? "⛔ Task interrupted"
                : "✅ Task completed"
          await handle({ kind: "done", sessionID, body })
        } catch (error) {
          process.stderr.write(`[notification] failed: ${String(error)}\n`)
        }
      }
    })()

    return () => controller.abort()
  },
})

function apple(text: string) {
  return text.replaceAll('"', '\\"')
}

function truncate(text: string, max: number) {
  return text.length > max ? text.slice(0, max - 1) + "…" : text
}

async function pushover(title: string, message: string, priority: number): Promise<string> {
  const creds = await pushoverCredentials()
  if (!creds) return "skipped-no-credentials"
  const response = await fetch(PUSHOVER_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: creds.token, user: creds.user, title, message, priority }),
  })
  if (!response.ok) {
    throw new Error(`pushover ${response.status}: ${await response.text()}`)
  }
  return "pushed"
}

// Credentials come from the environment when the server was started with
// them, or from ~/.config/opencode/pushover.env so they can be added or
// rotated without restarting the service. The file is machine-local and
// gitignored; never commit it.
async function pushoverCredentials(): Promise<{ token: string; user: string } | undefined> {
  const envToken = process.env.PUSHOVER_TOKEN
  const envUser = process.env.PUSHOVER_USER ?? process.env.PUSHOVER_USER_KEY
  if (envToken && envUser) return { token: envToken, user: envUser }
  try {
    const text = await Bun.file(`${process.env.HOME}/.config/opencode/pushover.env`).text()
    const vars = new Map<string, string>()
    for (const line of text.split("\n")) {
      const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"?([^"#\n]*)"?\s*(?:#.*)?$/)
      if (match) vars.set(match[1], match[2])
    }
    const token = vars.get("PUSHOVER_TOKEN")
    const user = vars.get("PUSHOVER_USER") ?? vars.get("PUSHOVER_USER_KEY")
    if (token && user) return { token, user }
  } catch {
    // no pushover.env
  }
  return undefined
}

async function debug(entry: Record<string, unknown>) {
  await appendFile(DEBUG_FILE, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n")
}
