import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

const ACTION = "goal_create"
const SOURCE = "goal-for-opencode"

interface PendingGoal {
  requestID: string
  sessionID: string
  target: string
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : null
}

function parsePendingRequest(raw: unknown): PendingGoal | null {
  const req = asRecord(raw)
  if (!req) return null
  if (req.action !== ACTION) return null
  const meta = asRecord(req.metadata)
  if (!meta || meta.source !== SOURCE) return null
  const requestID = typeof req.id === "string" ? req.id : ""
  const sessionID = typeof req.sessionID === "string" ? req.sessionID : ""
  if (!requestID || !sessionID) return null
  const resources = Array.isArray(req.resources) ? req.resources : []
  const target =
    (typeof meta.target === "string" && meta.target.trim()) ||
    (typeof resources[0] === "string" ? resources[0].trim() : "") ||
    ""
  return { requestID, sessionID, target }
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Toast = ctx.GetService("Toast")
  const I18n = ctx.GetService("I18n")
  const changed = ctx.CreateSignal()

  const pendingBySession = new Map<string, PendingGoal>()
  let busyRequestID = ""

  function currentPending(): PendingGoal | null {
    const session = Sessions.Routed()
    if (!session) return null
    return pendingBySession.get(session.id) ?? null
  }

  function refreshSession(sessionId: string) {
    if (!sessionId || !Server.IsLive()) return
    task.spawn(async () => {
      const res = await Server.RequestAsync("GET", "/api/permission/request")
      if (!res.ok) return
      const payload = asRecord(res.json)
      const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(res.json) ? res.json : []
      let found: PendingGoal | null = null
      for (const item of list) {
        const parsed = parsePendingRequest(item)
        if (parsed && parsed.sessionID === sessionId) {
          found = parsed
          break
        }
      }
      const prev = pendingBySession.get(sessionId)
      if (found) {
        if (!prev || prev.requestID !== found.requestID || prev.target !== found.target) {
          pendingBySession.set(sessionId, found)
          changed.Fire()
        }
      } else if (prev) {
        pendingBySession.delete(sessionId)
        changed.Fire()
      }
    })
  }

  async function reply(item: PendingGoal, decision: "always" | "once" | "reject") {
    if (busyRequestID === item.requestID) return
    busyRequestID = item.requestID
    changed.Fire()
    try {
      const path = `/api/session/${Server.EncodeUri(item.sessionID)}/permission/${Server.EncodeUri(item.requestID)}/reply`
      const res = await Server.RequestAsync("POST", path, { decision })
      if (!res.ok) {
        Toast.Error(I18n.T("failed"), res.error || `HTTP ${res.status}`)
        return
      }
      if (pendingBySession.get(item.sessionID)?.requestID === item.requestID) {
        pendingBySession.delete(item.sessionID)
      }
      if (decision === "always") Toast.Success(I18n.T("approvedSession"))
      else if (decision === "once") Toast.Info(I18n.T("approvedOnce"))
      else Toast.Info(I18n.T("denied"))
    } finally {
      busyRequestID = ""
      changed.Fire()
    }
  }

  Server.OnEvent("permission.").Connect((event) => {
    const data = asRecord(event.data)
    if (!data) return
    if (event.type === "permission.asked") {
      const parsed = parsePendingRequest(data)
      if (parsed) {
        pendingBySession.set(parsed.sessionID, parsed)
        changed.Fire()
      }
      return
    }
    if (event.type === "permission.replied") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : ""
      const requestID = typeof data.requestID === "string" ? data.requestID : ""
      const cur = sessionID ? pendingBySession.get(sessionID) : undefined
      if (cur && (!requestID || cur.requestID === requestID)) {
        pendingBySession.delete(sessionID)
        changed.Fire()
      } else if (requestID) {
        for (const [sid, p] of pendingBySession.entries()) {
          if (p.requestID === requestID) {
            pendingBySession.delete(sid)
            changed.Fire()
            break
          }
        }
      }
    }
  })

  Sessions.RoutedChanged.Connect((session) => {
    if (session?.id) refreshSession(session.id)
    changed.Fire()
  })

  Server.Connected.Connect((up) => {
    if (up) {
      const session = Sessions.Routed()
      if (session?.id) refreshSession(session.id)
    }
  })

  I18n.Changed.Connect(() => changed.Fire())

  const initial = Sessions.Routed()
  if (initial?.id) refreshSession(initial.id)

  ctx.AddSlot({
    id: "goal-approval",
    at: "composer.before",
    order: 20,
    render: (view) => {
      const item = currentPending()
      if (!item) return null
      const busy = busyRequestID === item.requestID
      const locale = I18n.Locale().id
      return view.Memo(
        "goal-approval",
        `${item.sessionID}:${item.requestID}:${item.target}:${busy}:${locale}:${changed.Version()}`,
        () =>
          ui.frame(
            {
              direction: "row",
              w: "full",
              px: 12,
              py: 8,
              gap: 8,
              align: "center",
              fill: "surface-1",
              border: "border-weak",
              borderWidth: 1,
              radius: 8,
            },
            [
              ui.col({ grow: 1, gap: 2, minW: 0 }, [
                ui.text(I18n.T("banner"), { size: 12, weight: "semibold", color: "text-strong" }),
                item.target
                  ? ui.text(item.target, { size: 12, color: "text-weak", truncate: true })
                  : ui.spacer({ h: 0 }),
              ]),
              ui.row({ gap: 6, align: "center" }, [
                ui.button({
                  text: I18n.T("deny"),
                  size: "small",
                  variant: "ghost",
                  disabled: busy,
                  onPress: view.Handler(() => void reply(item, "reject")),
                }),
                ui.button({
                  text: I18n.T("allowOnce"),
                  size: "small",
                  variant: "neutral",
                  disabled: busy,
                  onPress: view.Handler(() => void reply(item, "once")),
                }),
                ui.button({
                  text: I18n.T("allowSession"),
                  size: "small",
                  variant: "primary",
                  loading: busy,
                  disabled: busy,
                  onPress: view.Handler(() => void reply(item, "always")),
                }),
              ]),
            ],
          ),
      )
    },
  })

  ctx.AddCommand({
    id: "allow-session",
    title: I18n.T("commandTitle"),
    group: "GOAL",
    section: "session",
    enabled: () => currentPending() !== null && busyRequestID === "",
    run: () => {
      const item = currentPending()
      if (item) void reply(item, "always")
    },
  })
})
