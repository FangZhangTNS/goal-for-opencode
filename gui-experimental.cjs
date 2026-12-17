// Desktop GUI half of goal-for-opencode.
//
// The host permission dialog only renders its third button when a permission
// request carries a non-empty `save` list. The server plugin sends that list so
// the slot exists, and this bundle turns that slot into the GOAL-specific
// permanent-allow action for this conversation, placed after Allow once. The
// server plugin listens
// for the resulting `always` reply and scopes the permission to that session.
//
// Kept as a tiny dependency-free CommonJS bundle so the plugin needs no build
// step; the desktop host evaluates it through Function(require, module, exports).

"use strict"

const PERMANENT_LABEL = "\u6c38\u4e45\u5141\u8bb8(\u672c\u5bf9\u8bdd)"
const ACTION = "goal_create"
const SOURCE = "goal-for-opencode"
const MARK = "goalPermanentAllow"

function findGoalFooter(footer) {
  let scope = footer
  for (let depth = 0; depth < 8 && scope && scope !== document.body; depth++) {
    const action = scope.querySelector('[data-slot="permission-action"]')
    if (action) return action.textContent && action.textContent.trim() === ACTION ? true : false
    scope = scope.parentElement
  }
  return false
}

function buttonList(footer) {
  const buttons = Array.from(footer.querySelectorAll("button"))
  return buttons.length > 0 ? buttons : Array.from(footer.querySelectorAll('[role="button"]'))
}

function isGoalPending(request) {
  return (
    !!request &&
    request.action === ACTION &&
    !!request.metadata &&
    request.metadata.source === SOURCE
  )
}

function replyPermanent(ctx) {
  const session = ctx.sessions.current()
  if (!session) return Promise.reject(new Error("no mounted session"))
  const client = session.server.client
  return Promise.resolve()
    .then(() => client.permission.list({ sessionID: session.id }))
    .then((pending) => {
      let request = (pending || []).find(isGoalPending)
      if (request) return request
      return Promise.resolve()
        .then(() => client.permission.request.list())
        .then((result) => (result && result.data ? result.data : []).find(isGoalPending))
    })
    .then((request) => {
      if (!request) throw new Error("no pending GOAL approval request")
      return client.permission.reply({
        sessionID: request.sessionID,
        requestID: request.id,
        decision: "always",
      })
    })
}

function patchFooter(footer, ctx) {
  if (!findGoalFooter(footer)) return
  const buttons = buttonList(footer)
  if (buttons.length < 2) return

  let permanent = footer.querySelector(`[data-${MARK}="1"]`)
  if (!permanent && buttons.length >= 3) {
    // Host order is Deny, Allow always, Allow once. Reuse the host's own
    // button so its click handler, disabled state and styles stay intact.
    permanent = buttons[buttons.length - 2]
    permanent.setAttribute(`data-${MARK}`, "1")
  }
  if (!permanent) {
    // The host drops the always slot when the save policy forbids saving the
    // request. Fall back to an injected button that replies through the API.
    const once = buttons[buttons.length - 1]
    const injected = once.cloneNode(true)
    injected.setAttribute(`data-${MARK}`, "1")
    injected.setAttribute("type", "button")
    injected.disabled = false
    injected.textContent = PERMANENT_LABEL
    injected.addEventListener("click", (event) => {
      event.preventDefault()
      event.stopPropagation()
      if (injected.disabled) return
      const all = buttonList(footer)
      all.forEach((button) => { button.disabled = true })
      replyPermanent(ctx).catch((error) => {
        all.forEach((button) => { button.disabled = false })
        console.warn("[goal-for-opencode] permanent allow failed", error)
      })
    })
    once.after(injected)
    return
  }

  if (permanent.textContent !== PERMANENT_LABEL) permanent.textContent = PERMANENT_LABEL
  const unmarked = buttonList(footer).filter((button) => button !== permanent)
  const once = unmarked[unmarked.length - 1]
  if (once && once.nextElementSibling !== permanent) once.after(permanent)
}

function setup(ctx) {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") return
  let scheduled = false
  const patchAll = () => {
    scheduled = false
    document.querySelectorAll('[data-slot="permission-footer-actions"]').forEach((footer) => {
      try {
        patchFooter(footer, ctx)
      } catch {}
    })
  }
  const schedule = () => {
    if (scheduled) return
    scheduled = true
    queueMicrotask(patchAll)
  }
  patchAll()
  const observer = new MutationObserver(schedule)
  const root = document.documentElement || document.body
  if (!root) return
  observer.observe(root, { childList: true, subtree: true, characterData: true })
  return () => observer.disconnect()
}

module.exports = {
  default: {
    setup,
  },
}
