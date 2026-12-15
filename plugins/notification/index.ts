import { Plugin } from "@opencode/plugin"
import { appendFile } from "node:fs/promises"
import { readFileSync, writeFileSync } from "node:fs"
import { $ } from "bun"

const isMac = process.platform === "darwin"

// Turn-completion signals. v2.5 emits session.execution.* (not session.idle)
// for `opencode run` sessions; session.idle / session.status cover interactive
// sessions and other paths.
const TYPES = [
  "session.idle",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.status",
] as const

// Push a phone notification only when the session has gone unattended for
// this long (mirrors the old tuios rule: machine or terminal idle).
const UNATTENDED_AFTER_MS = 120_000

const PUSHOVER_ENDPOINT = "https://api.pushover.net/1/messages.json"
const DEBUG_FILE = "/tmp/opencode_debug.jsonl"
const STATE_FILE = "/tmp/opencode_notification_state.json"

export default Plugin.define({
  id: "notification",
  setup(ctx) {
    if (process.env.OPENCODE_NOTIFICATIONS === "false") return

    const instance = ctx.location.directory
    const controller = new AbortController()

    void (async () => {
      for await (const event of ctx.event.subscribe({ types: [...TYPES], signal: controller.signal })) {
        try {
          const data = (event as { data: { sessionID?: string; status?: string } }).data
          const sessionID = data.sessionID
          if (!sessionID) continue
          if (event.type === "session.status" && data.status !== "idle") continue

          const session = await ctx.session.get({ sessionID })
          if (session?.parentID) {
            await debug({ instance, event: event.type, sessionID, action: "skipped-child" })
            continue
          }

          // The plugin loads one instance per location and every instance
          // receives the same event. They share one single-threaded server
          // process, so a synchronous check-and-set cannot interleave.
          let duplicate = false
          try {
            const state = JSON.parse(readFileSync(STATE_FILE, "utf8")) as { sessionID?: string; at?: number }
            duplicate = state.sessionID === sessionID && Date.now() - (state.at ?? 0) < 10_000
          } catch {
            // no state file yet
          }
          if (duplicate) {
            await debug({ instance, event: event.type, sessionID, action: "skipped-duplicate" })
            continue
          }
          writeFileSync(STATE_FILE, JSON.stringify({ sessionID, at: Date.now() }))

          const directory = session?.location?.directory
          const title = ["OpenCode", directory?.split("/").pop()].filter(Boolean).join(" - ")
          const body =
            event.type === "session.execution.failed"
              ? "Task failed"
              : event.type === "session.execution.interrupted"
                ? "Task interrupted"
                : "Task completed"

          if (isMac) {
            await $`osascript -e ${`display notification "${body}" with title "${title}"`}`
            await $`afplay /System/Library/Sounds/Glass.aiff`
          } else {
            await $`notify-send ${title} ${body}`
            await $`play -n synth 0.10 tri 600 : synth 0.10 tri 800 : synth 0.12 tri 1000 vol -18dB`.quiet()
          }

          // Phone push, only when nobody is watching the session.
          const viewed = session?.time?.viewed ?? 0
          let push: string
          if (Date.now() - viewed <= UNATTENDED_AFTER_MS) {
            push = "skipped-watching"
          } else {
            push = await pushover(title, body)
          }

          await debug({ instance, event: event.type, sessionID, directory, title, body, action: "notified", push })
        } catch (error) {
          process.stderr.write(`[notification] failed: ${String(error)}\n`)
        }
      }
    })()

    return () => controller.abort()
  },
})

async function pushover(title: string, message: string): Promise<string> {
  const creds = await pushoverCredentials()
  if (!creds) return "skipped-no-credentials"
  const response = await fetch(PUSHOVER_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: creds.token, user: creds.user, title, message }),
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
