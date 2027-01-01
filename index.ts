import { Plugin } from "@opencode/plugin"

import { DEFAULT_EVERY_MS, formatEvery, parseNudgeEvery, resolveApprovalTimeoutMs, resolveCooldownMs } from "./nudge"

import { randomUUID } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

// goal-for-opencode - the GOAL watchdog for long OpenCode runs.
//
// The plugin keeps the GOALs in one file per session and lets the main agent
// create and close them; the plugin never writes a status itself. Its goal is
// narrow: when a session with open GOALs stops moving, the plugin sends one
// prompt and lets the agent decide whether to continue or to close the GOAL with a stop rule.
//
// The five closure conditions share four reason codes. Every closure requires
// a separate confirmation with a written explanation.
//
// The plugin nudges a session at most once per ten minutes. The agent can stretch that per
// session with the nudgeEvery argument (1m..24h) or switch it off for a wait that
// something outside the plugin will end. An override lives only while at least one GOAL
// is open, so a later GOAL in the same session cannot inherit an off switch.
//
// The plugin stores state in ~/.config/opencode/goal-for-opencode-sessions/<sessionID>.json
// The plugin exposes that file only through the `goal` tool below.
// Free-form fields (target, doneCriteria, plan, evidence) accept any language;
// The plugin keeps the tool definition itself English-only.

const VERSION = "1.5.0"
const LOG = "goal-for-opencode-debug.log"
const SESSIONS_DIRNAME = "goal-for-opencode-sessions"
const SCAN_INTERVAL_MS = 60000
const MIN_SCAN_GAP_MS = 15000
const PRUNE_AFTER_MS = 7 * 24 * 3600 * 1000
const RECENT_WINDOW = 10

type GoalStatus = "open" | "done"

interface Goal {
  id?: string
  target?: string
  doneCriteria?: string
  plan?: string
  status?: GoalStatus
  pendingClose?: { token: string; doneReason: string }
  doneReason?: string
  evidence?: string
  createdAt?: string
  updatedAt?: string
}

interface GoalFile {
  version?: number
  sessionID?: string
  updatedAt?: string
  lastNudgeAt?: number | null
  pendingChildIDs?: string[]
  digestSince?: number | null
  nudgeStreak?: number
  // null = default ten minutes, 0 = off, positive = cooldown in ms
  nudgeEveryMs?: number | null
  // When the plugin switched the throttle off, so `list` can show how long it has been off.
  nudgeOffAt?: number | null
  goals?: Goal[]
}

interface SessionCtx {
  context(input: { sessionID: string }): Promise<unknown>
  prompt(input: { sessionID: string; text: string }): Promise<unknown>
}

// The approval hook fires for every permission check in the server, so the plugin
// only touches the action it owns and only when the request carries its marker.
const APPROVAL_ACTION = "goal_create"
const APPROVAL_MARKER = "goal-for-opencode"

interface PermissionEvaluation {
  readonly sessionID: string
  readonly agent?: string
  readonly action: string
  readonly resources: readonly string[]
  readonly metadata?: Record<string, unknown>
  readonly source?: { type: "tool"; messageID: string; id: string }
  effect: "allow" | "ask" | "deny"
  message?: string
}

interface PermissionRequest {
  readonly id: string
  readonly action: string
  readonly resources: readonly string[]
  readonly metadata?: Record<string, unknown>
}

interface PermissionCtx {
  assert(input: {
    sessionID: string
    agent?: string
    action: string
    resources: string[]
    save?: string[]
    metadata?: Record<string, unknown>
    source?: { type: "tool"; messageID: string; id: string }
  }): Promise<void>
  list(input: { sessionID: string }): Promise<readonly PermissionRequest[]>
  reply(input: { sessionID: string; requestID: string; decision: "once" | "always" | "reject" }): Promise<void>
  hook(
    name: "evaluate",
    handler: (event: PermissionEvaluation) => void | Promise<void>,
  ): Promise<{ dispose(): Promise<void> }>
}

// After a timeout the assert call is still waiting for a reply. The plugin rejects
// matching pending request so the dialog cannot outlive the tool call; a
// missing request is fine because the user may have just answered it.
async function cancelPendingApproval(perm: PermissionCtx, sessionID: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const pending = await perm.list({ sessionID })
      const request = pending.find(
        (r) => r.action === APPROVAL_ACTION && r.metadata?.["source"] === APPROVAL_MARKER,
      )
      if (request) {
        await perm.reply({ sessionID, requestID: request.id, decision: "reject" })
        return
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

// The permission prompt gets a short human summary; the full plan stays in the
// GOAL file, so the plugin caps this text and never lets a long plan flood the dialog.
export function goalApprovalMessage(meta: Record<string, unknown> | undefined): string {
  const read = (key: string): string => (typeof meta?.[key] === "string" ? (meta[key] as string).trim() : "")
  const target = read("target")
  const doneCriteria = read("doneCriteria")
  const plan = read("plan")
  const lines = [`Approve opening GOAL: ${target || "(no target)"}`]
  if (doneCriteria) lines.push(`Done when: ${doneCriteria}`)
  if (plan) lines.push(`Plan: ${plan}`)
  return lines.join("\n").slice(0, 800)
}

// A rejection is a decision, not a failure. The plugin keeps the wording in English so
// the model sees one stable instruction set, and ranks the next steps: keep
// working without a GOAL first, retry only with a changed target or plan.
export function goalDeclinedMessage(): string {
  return [
    "1. The user declined the approval request to create this GOAL. No GOAL was opened. Treat the decline as a decision, not as a failure of the task.",
    "2. Do not try to create this same GOAL again, and do not send another approval request for it.",
    "3. Preferred next step: continue the work the user already asked for without a GOAL. The decline removes GOAL tracking only; it does not cancel the task itself.",
    "4. If continuing without a GOAL is not suitable, revise the target or the plan so the new GOAL is materially different, then request approval for that new GOAL.",
    "5. Last resort: ask the user why they declined and whether they still want a GOAL. Do not ask this before trying the preferred or the secondary step.",
  ].join("\n")
}

// A timeout is silence, not a rejection. The plugin stops GOAL creation until the user
// writes again, but still lets the agent continue work the user already
// approved; an ambiguous request waits for a human decision.
export function goalTimeoutMessage(ms: number): string {
  return [
    `1. Approval to create the GOAL timed out after ${formatEvery(ms)}; the user may be offline or away from the client. No GOAL was opened. Treat the timeout as silence, not as a rejection.`,
    "2. Do not attempt to create a GOAL again, and do not send another approval request, until the user sends another message. A timeout is not permission to proceed.",
    "3. If the user has already explicitly requested this task and already approved executing it, proceed with the work without waiting for the approval dialog. The timeout does not revoke a task the user already authorized.",
    "4. If the user's request is ambiguous, or the user has not clearly asked you to start executing, stop and wait for the user to decide whether to start the task and whether a GOAL is needed for it. Do not start work on your own and do not create a GOAL.",
  ].join("\n")
}

function configDir(): string {
  return join(homedir(), ".config", "opencode")
}

function sessionsDir(): string {
  return join(configDir(), SESSIONS_DIRNAME)
}

function ensureSessionsDir(): void {
  try {
    if (!existsSync(sessionsDir())) mkdirSync(sessionsDir(), { recursive: true })
  } catch {}
}

// The plugin keeps the scan lock on disk: the host loads it several times per process
// and sometimes in more than one process, so an in-memory flag would not stop
// two scans from overlapping. Directory creation is atomic everywhere the plugin runs;
// the plugin treats a lock older than 120 s as abandoned.
function scanLockPath(): string {
  return join(configDir(), "goal-for-opencode.scan.lock.d")
}

function stateDir(): string {
  return join(configDir(), "goal-for-opencode-state")
}

function scanStampPath(): string {
  return join(stateDir(), ".scan.stamp")
}

function busyDir(): string {
  return join(stateDir(), "busy")
}

function ensureStateDirs(): void {
  try { mkdirSync(busyDir(), { recursive: true }) } catch {}
}

function turnFile(sid: string): string {
  return join(stateDir(), `${sid}.turnend`)
}

function noteTurnEndDisk(sid: string): void {
  try { writeFileSync(turnFile(sid), String(Date.now()), "utf-8") } catch {}
}

function turnEndFresh(sid: string): boolean {
  try {
    const t = Number(readFileSync(turnFile(sid), "utf-8").trim())
    return t > 0 && Date.now() - t < ACTIVE_WINDOW_MS
  } catch {
    return false
  }
}

const BUSY_STALE_MS = 30 * 60 * 1000
const RETRY_GRACE_MS = 2 * 60 * 1000
const RETRY_MAX_HOLD_MS = 30 * 60 * 1000
const BUSY_STATUS_MAX_MS = 15 * 60 * 1000
const QUOTA_FAIL_GRACE_MS = 2 * 60 * 1000

export interface SessionRuntimeState {
  kind: "retry" | "busy"
  until: number
  updatedAt: number
  attempt?: number
  source?: string
}

export type RuntimeEventAction =
  | { sessionID: string; action: "set"; state: SessionRuntimeState }
  | { sessionID: string; action: "clear" }

function runtimeStateFile(sid: string, dir: string = stateDir()): string {
  return join(dir, `${sid}.runtime.json`)
}

// Normalizes retry timing across epoch ms (session.status.next), epoch seconds,
// and relative delays (session.retry hook decision.delay), adding a short grace
// buffer so a scan firing right at the retry boundary does not race the next call.
export function computeRetryUntil(
  opts: { next?: unknown; delayMs?: unknown },
  now: number = Date.now(),
): number {
  let target = now
  if (typeof opts.next === "number" && Number.isFinite(opts.next) && opts.next > 0) {
    if (opts.next > 1e12) {
      target = Math.max(target, opts.next)
    } else if (opts.next > 1e9) {
      target = Math.max(target, opts.next * 1000)
    } else {
      target = Math.max(target, now + opts.next)
    }
  }
  if (typeof opts.delayMs === "number" && Number.isFinite(opts.delayMs) && opts.delayMs > 0) {
    target = Math.max(target, now + opts.delayMs)
  }
  return Math.min(target + RETRY_GRACE_MS, now + RETRY_MAX_HOLD_MS)
}

export function isRetryableFailureError(error: unknown): boolean {
  if (typeof error === "string") {
    return /usage[_ ]?limit|quota|rate[-_ ]?limit|overloaded|429|retry/i.test(error)
  }
  if (!error || typeof error !== "object") return false
  const e = error as Record<string, unknown>
  const type = typeof e["type"] === "string" ? (e["type"] as string) : ""
  const message = typeof e["message"] === "string" ? (e["message"] as string) : ""
  const status = typeof e["status"] === "number" ? (e["status"] as number) : undefined
  return (
    type === "provider.rate-limit" ||
    status === 429 ||
    /usage[_ ]?limit|quota|rate[-_ ]?limit|overloaded|retry/i.test(`${type} ${message}`)
  )
}

// Translates OpenCode session lifecycle/status events into disk-backed runtime
// markers so scans across multiple plugin instances never nudge a session that
// is actively busy or retrying a failed model request.
export function extractRuntimeEvent(event: unknown, now: number = Date.now()): RuntimeEventAction | null {
  const ev = event as {
    type?: unknown
    data?: Record<string, unknown>
    properties?: Record<string, unknown>
    durable?: { aggregateID?: unknown }
  } | null
  if (!ev || typeof ev !== "object" || typeof ev.type !== "string") return null
  const props = (ev.data ?? ev.properties ?? {}) as Record<string, unknown>
  const rawSid = props["sessionID"] ?? props["sessionId"] ?? ev.durable?.aggregateID
  if (!isSessionID(rawSid)) return null
  const sessionID = rawSid

  if (ev.type === "session.status") {
    const st = props["status"] as Record<string, unknown> | null
    if (!st || typeof st !== "object" || typeof st["type"] !== "string") return null
    if (st["type"] === "retry") {
      const attempt = typeof st["attempt"] === "number" && Number.isFinite(st["attempt"]) ? st["attempt"] : undefined
      return {
        sessionID,
        action: "set",
        state: {
          kind: "retry",
          until: computeRetryUntil({ next: st["next"] }, now),
          updatedAt: now,
          attempt,
          source: "session.status",
        },
      }
    }
    if (st["type"] === "busy") {
      return {
        sessionID,
        action: "set",
        state: {
          kind: "busy",
          until: now + BUSY_STATUS_MAX_MS,
          updatedAt: now,
          source: "session.status",
        },
      }
    }
    if (st["type"] === "idle") {
      return { sessionID, action: "clear" }
    }
    return null
  }

  if (
    ev.type === "session.idle" ||
    ev.type === "session.execution.succeeded" ||
    ev.type === "session.execution.interrupted"
  ) {
    return { sessionID, action: "clear" }
  }

  if (ev.type === "session.execution.failed") {
    if (isRetryableFailureError(props["error"])) {
      return {
        sessionID,
        action: "set",
        state: {
          kind: "retry",
          until: now + QUOTA_FAIL_GRACE_MS,
          updatedAt: now,
          source: "execution.failed",
        },
      }
    }
    return { sessionID, action: "clear" }
  }

  return null
}

export function writeRuntimeState(sid: string, state: SessionRuntimeState, dir: string = stateDir()): void {
  if (!isSessionID(sid)) return
  try {
    mkdirSync(dir, { recursive: true })
    writeFileAtomic(runtimeStateFile(sid, dir), JSON.stringify(state))
  } catch {}
}

export function clearRuntimeState(sid: string, dir: string = stateDir()): void {
  if (!isSessionID(sid)) return
  try { unlinkSync(runtimeStateFile(sid, dir)) } catch {}
}

// Choosing permanent allow for this conversation permits every GOAL creation
// for the rest of that session. The marker lives beside the other per-session runtime files so
// it outlives the session GOAL file's seven-day cleanup.
function permanentAllowFile(sid: string, dir: string = stateDir()): string {
  return join(dir, `${sid}.allow`)
}

export function grantPermanentAllow(sid: string, dir: string = stateDir()): void {
  if (!isSessionID(sid)) return
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(permanentAllowFile(sid, dir), new Date().toISOString(), "utf-8")
  } catch {}
}

export function hasPermanentAllow(sid: string, dir: string = stateDir()): boolean {
  if (!isSessionID(sid)) return false
  try {
    return statSync(permanentAllowFile(sid, dir)).isFile()
  } catch {
    return false
  }
}

export function clearPermanentAllow(sid: string, dir: string = stateDir()): void {
  if (!isSessionID(sid)) return
  try { unlinkSync(permanentAllowFile(sid, dir)) } catch {}
}

// Permission events carry the request fields flat in V2's `data` and V1's
// `properties`. Only GOAL approval requests are tracked; every other permission
// reply is ignored by the plugin.
export function extractGoalApprovalAsked(event: unknown): { sessionID: string; requestID: string } | null {
  const ev = event as {
    type?: unknown
    data?: Record<string, unknown>
    properties?: Record<string, unknown>
  } | null
  if (!ev || typeof ev !== "object" || ev.type !== "permission.asked") return null
  const props = { ...(ev.properties ?? {}), ...(ev.data ?? {}) } as Record<string, unknown>
  const sessionID = props["sessionID"]
  const requestID = props["id"]
  const metadata = props["metadata"] as Record<string, unknown> | undefined
  if (props["action"] !== APPROVAL_ACTION) return null
  if (metadata?.["source"] !== APPROVAL_MARKER) return null
  if (!isSessionID(sessionID) || typeof requestID !== "string" || !requestID) return null
  return { sessionID, requestID }
}

export function extractGoalApprovalReply(
  event: unknown,
): { sessionID: string; requestID: string; reply: string } | null {
  const ev = event as {
    type?: unknown
    data?: Record<string, unknown>
    properties?: Record<string, unknown>
  } | null
  if (!ev || typeof ev !== "object" || ev.type !== "permission.replied") return null
  const props = { ...(ev.properties ?? {}), ...(ev.data ?? {}) } as Record<string, unknown>
  const sessionID = props["sessionID"]
  const requestID = props["requestID"]
  const reply = props["reply"]
  if (!isSessionID(sessionID) || typeof requestID !== "string" || !requestID) return null
  if (typeof reply !== "string" || !reply) return null
  return { sessionID, requestID, reply }
}

export function readActiveRuntimeState(
  sid: string,
  dir: string = stateDir(),
  now: number = Date.now(),
): SessionRuntimeState | null {
  if (!isSessionID(sid)) return null
  const p = runtimeStateFile(sid, dir)
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(p, "utf-8"))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object") return null
  const o = parsed as Record<string, unknown>
  const kind = o["kind"]
  const until = o["until"]
  const updatedAt = o["updatedAt"]
  if ((kind !== "retry" && kind !== "busy") || typeof until !== "number" || !Number.isFinite(until)) {
    try { unlinkSync(p) } catch {}
    return null
  }
  if (now >= until) {
    try { unlinkSync(p) } catch {}
    return null
  }
  return {
    kind,
    until,
    updatedAt: typeof updatedAt === "number" && Number.isFinite(updatedAt) ? updatedAt : 0,
    attempt: typeof o["attempt"] === "number" && Number.isFinite(o["attempt"]) ? o["attempt"] : undefined,
    source: typeof o["source"] === "string" ? o["source"] : undefined,
  }
}

function busyKey(sid: string, callID: string): string {
  const safe = `${sid}-${callID}`.replace(/[^A-Za-z0-9_-]/g, "_")
  return join(busyDir(), safe)
}

// True while this session has a fresh marker. The function deletes markers past the stale
// horizon as a side effect, so callers see the same evidence a later sweep
// would.
function hasLiveBusy(sid: string): boolean {
  let dir: string[]
  try {
    dir = readdirSync(busyDir())
  } catch {
    return false
  }
  let live = false
  for (const n of dir) {
    if (!n.startsWith(`${sid}-`)) continue
    try {
      const st = statSync(join(busyDir(), n))
      if (Date.now() - st.mtimeMs > BUSY_STALE_MS) {
        try { unlinkSync(join(busyDir(), n)) } catch {}
        continue
      }
      live = true
    } catch {}
  }
  return live
}

// Deletes every marker of the session. The plugin calls this when a call ends without an
// id, or when a finished session is pruned.
function clearBusy(sid: string): void {
  let dir: string[]
  try {
    dir = readdirSync(busyDir())
  } catch {
    return
  }
  for (const n of dir) {
    if (!n.startsWith(`${sid}-`)) continue
    try { unlinkSync(join(busyDir(), n)) } catch {}
  }
}

// Returns an ownership token on success and null when someone else holds the
// lock. The caller passes the token back on release, so overlapping scans of the same
// instance can never delete each other's lock. This never throws: every file
// operation inside is guarded.
function acquireScanLock(): string | null {
  const lock = scanLockPath()
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  try {
    mkdirSync(lock)
  } catch {
    // Someone holds the lock; the plugin takes over only when it looks stale. The takeover
    // claims the directory with an atomic rename and re-checks freshness
    // afterwards: if the takeover caught a lock that had just been re-created, it puts it
    // back and backs off instead of double-holding. No recursion, so a failing
    // rename can never overflow the stack.
    let stale = false
    try {
      stale = Date.now() - statSync(lock).mtimeMs > 120000
    } catch {
      return null
    }
    if (!stale) return null
    const claimed = `${lock}.stale-${token}`
    try {
      renameSync(lock, claimed)
    } catch {
      return null
    }
    let stillStale = false
    try {
      stillStale = Date.now() - statSync(claimed).mtimeMs > 120000
    } catch {}
    if (!stillStale) {
      try { renameSync(claimed, lock) } catch {}
      return null
    }
    try { rmSync(claimed, { recursive: true, force: true }) } catch {}
    try {
      mkdirSync(lock)
    } catch {
      return null
    }
  }
  try { writeFileSync(join(lock, "owner"), token, "utf-8") } catch {}
  return token
}

// Only the owner may release: a scan that overran the stale window must not
// delete the lock a newer scan now holds. Any other caller is a no-op.
function releaseScanLock(token: string): void {
  const lock = scanLockPath()
  let owner = ""
  try { owner = readFileSync(join(lock, "owner"), "utf-8").trim() } catch {}
  if (owner !== token) return
  try { rmSync(lock, { recursive: true, force: true }) } catch {}
}

const LOG_MAX_BYTES = 5 * 1024 * 1024

export function debugLogLine(
  msg: string,
  logPath: string = join(configDir(), LOG),
  maxBytes: number = LOG_MAX_BYTES,
): void {
  try {
    try {
      if (existsSync(logPath) && statSync(logPath).size >= maxBytes) {
        renameSync(logPath, `${logPath}.1`)
      }
    } catch {}
    appendFileSync(logPath, `[${new Date().toISOString()}] [pid=${process.pid}] ${msg}\n`)
  } catch {}
}

export function isSessionID(v: unknown): v is string {
  return typeof v === "string" && /^ses_[A-Za-z0-9_-]+$/.test(v)
}

function goalFilePath(sessionID: string): string | null {
  if (!isSessionID(sessionID)) return null
  return join(sessionsDir(), `${sessionID}.json`)
}

function loadGoalFile(path: string): GoalFile | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown
    if (!parsed || typeof parsed !== "object") return null
    return parsed as GoalFile
  } catch {
    return null
  }
}

function loadOrInit(sessionID: string): { path: string; gf: GoalFile } | null {
  const path = goalFilePath(sessionID)
  if (!path) return null
  ensureSessionsDir()
  const existing = existsSync(path) ? loadGoalFile(path) : null
  const gf: GoalFile = existing ?? { version: 1, sessionID, goals: [], pendingChildIDs: [], lastNudgeAt: 0 }
  if (!Array.isArray(gf.goals)) gf.goals = []
  if (!Array.isArray(gf.pendingChildIDs)) gf.pendingChildIDs = []
  // A hand-edited or half-written value must read as "no override", never as
  // off: the fallback is the ten-minute default, which is the safe direction.
  if (typeof gf.nudgeEveryMs !== "number") gf.nudgeEveryMs = null
  if (typeof gf.nudgeOffAt !== "number") gf.nudgeOffAt = null
  return { path, gf }
}

// The plugin replaces GOAL files atomically through a temp file: a reader must never see
// a half-written file, because a torn read used to look like a missing file
// and the next write would wipe the history. If Windows blocks the rename with
// EPERM/EACCES/EBUSY the writer retries, then falls back to a direct write; only when that
// also fails does it rethrow.
function writeFileAtomic(path: string, content: string): void {
  // The temp name is unique per write: plugin instances share one pid, so a
  // pid-only name would collide between concurrent writers.
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`
  try {
    writeFileSync(tmp, content, "utf-8")
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, path)
        return
      } catch (e) {
        const code = String((e as { code?: unknown })["code"] ?? "")
        const retryable = code === "EPERM" || code === "EACCES" || code === "EBUSY"
        if (!retryable || attempt >= 2) {
          // A concurrent reader can block the rename on Windows, so the writer falls
          // back to a plain write: losing atomicity beats failing the caller.
          try {
            writeFileSync(path, content, "utf-8")
            return
          } catch {
            throw e
          }
        }
      }
    }
  } finally {
    try { unlinkSync(tmp) } catch {}
  }
}

export function saveGoalFile(path: string, gf: GoalFile): void {
  // The scan owns lastNudgeAt/digestSince/nudgeStreak, so saveGoalFile adopts whatever is
  // on disk now instead of clobbering an update that landed after this copy was
  // loaded. Side effect: writes the whole file atomically; failures propagate.
  const fresh = loadGoalFile(path)
  if (fresh) {
    if (typeof fresh.lastNudgeAt === "number") gf.lastNudgeAt = fresh.lastNudgeAt
    if (fresh.digestSince === null || typeof fresh.digestSince === "number") gf.digestSince = fresh.digestSince
    if (typeof fresh.nudgeStreak === "number") gf.nudgeStreak = fresh.nudgeStreak
  }
  gf.updatedAt = new Date().toISOString()
  writeFileAtomic(path, JSON.stringify(gf, null, 2))
}

// The scan owns only digestSince/lastNudgeAt/nudgeStreak, so the merge writes those fields into
// the freshest copy; a goal-tool write landing mid-scan stays untouched. All
// errors are swallowed: a failed merge costs one grace window at most.
function mergeWriteScanState(path: string, patch: { digestSince?: number | null; lastNudgeAt?: number; nudgeStreak?: number; nudgeEveryMs?: number | null; nudgeOffAt?: number | null }): void {
  try {
    const fresh = loadGoalFile(path)
    if (!fresh) return
    if ("digestSince" in patch) fresh.digestSince = patch.digestSince ?? null
    if (typeof patch.lastNudgeAt === "number") fresh.lastNudgeAt = patch.lastNudgeAt
    if (typeof patch.nudgeStreak === "number") fresh.nudgeStreak = patch.nudgeStreak
    if ("nudgeEveryMs" in patch) fresh.nudgeEveryMs = patch.nudgeEveryMs ?? null
    if ("nudgeOffAt" in patch) fresh.nudgeOffAt = patch.nudgeOffAt ?? null
    fresh.updatedAt = new Date().toISOString()
    writeFileAtomic(path, JSON.stringify(fresh, null, 2))
  } catch {}
}

function openGoals(gf: GoalFile): Goal[] {
  if (!Array.isArray(gf.goals)) return []
  return gf.goals.filter((g) => g && g.status !== "done" && typeof g.target === "string" && g.target.length > 0)
}

// One sentence about the throttle, appended to tool replies so the caller sees
// the current setting without a second list call. Silence when there is no
// override, because the default needs no announcement.
function throttleNote(every: unknown): string {
  if (typeof every !== "number") return ""
  return every === 0 ? " Nudges off for this session." : ` Nudges throttled to one per ${formatEvery(every)}.`
}

function toArray(msgs: unknown): unknown[] {
  if (Array.isArray(msgs)) return msgs
  const o = msgs as Record<string, unknown> | null
  if (o && Array.isArray(o["data"])) return o["data"] as unknown[]
  return []
}

// Stringifying a whole history once per registered child is expensive on
// multi-MB sessions, so the scan caches by object identity.
const jsonCache = new WeakMap<object, string>()

function toJsonCached(v: unknown): string {
  if (v && typeof v === "object") {
    const hit = jsonCache.get(v as object)
    if (hit !== undefined) return hit
  }
  let s = ""
  try {
    s = JSON.stringify(v)
  } catch {
    return ""
  }
  if (v && typeof v === "object") jsonCache.set(v as object, s)
  return s
}

// V2 carries the role in `type` ("user"/"assistant"/...); V1 used
// {info:{role}} or a flat `role`. The parser accepts every shape seen so far.
function msgRole(m: unknown): string {
  const o = m as Record<string, unknown> | null
  if (!o || typeof o !== "object") return ""
  const info = o["info"] as Record<string, unknown> | undefined
  if (info && typeof info["role"] === "string") return info["role"] as string
  if (typeof o["role"] === "string") return o["role"] as string
  const t = o["type"]
  if (t === "user" || t === "assistant" || t === "system") return t
  return ""
}

// V1 holds parts under `parts`; V2 assistant messages hold them under
// `content`. The parser reads both.
function msgParts(m: unknown): unknown[] {
  const o = m as Record<string, unknown> | null
  if (!o || typeof o !== "object") return []
  const p = o["parts"]
  if (Array.isArray(p)) return p
  const c = o["content"]
  return Array.isArray(c) ? c : []
}

function partText(p: unknown): string {
  const o = p as Record<string, unknown> | null
  if (!o || typeof o !== "object") return ""
  if (typeof o["text"] === "string") return o["text"] as string
  return ""
}

function hasRunningTool(msgs: unknown, n: number): boolean {
  for (const m of toArray(msgs).slice(-n)) {
    for (const p of msgParts(m)) {
      const po = p as Record<string, unknown> | null
      if (!po || typeof po !== "object") continue
      const t = typeof po["type"] === "string" ? (po["type"] as string).toLowerCase() : ""
      if (t !== "tool" && t !== "tool_use" && t !== "tool-call" && !("state" in po)) continue
      try {
        const st = (po["state"] ?? po["status"]) as unknown
        const s = typeof st === "string"
          ? st.toLowerCase()
          : typeof (st as Record<string, unknown> | null)?.["status"] === "string"
            ? String((st as Record<string, unknown>)["status"]).toLowerCase()
            : ""
        if (s === "running" || s === "streaming" || s === "pending" || s === "in_progress" || s === "in-progress") return true
      } catch {}
    }
  }
  return false
}

// A backgrounded command is not stored as a `shell` message in this build: the
// shell tool returns status "completed" right away and leaves the job state in
// state.metadata ({status:"running", shellID:"sh_..."}), while the host appends
// a completion notice carrying {source:"shell", shellID, state} when the job
// ends and wakes the session on its own. The detector pairs the two, so a pending job reads
// as waiting instead of idle. Reading only state.status made every background
// wait look idle and the watchdog nudged sessions the host was already going to
// resume.
//
// The detector matches the completion notice on its payload, not on the message `type`: the
// stored row keeps the type outside the payload, and the pairing must survive
// both shapes. `state` is the tell, because the start marker uses `status`.
//
// Exported so a check can replay real transcripts against the detection; the
// plugin loader only uses the default export.
export function liveBackgroundShells(msgs: unknown, maxAgeMs: number, now = Date.now()): string[] {
  const startedAt = new Map<string, number>()
  const finished = new Set<string>()
  for (const m of toArray(msgs)) {
    const o = m as Record<string, unknown> | null
    if (!o || typeof o !== "object") continue
    const meta = o["metadata"] as Record<string, unknown> | null
    if (meta && typeof meta["shellID"] === "string" && meta["shellID"] && typeof meta["state"] === "string") {
      finished.add(meta["shellID"] as string)
      continue
    }
    for (const p of msgParts(m)) {
      const po = p as Record<string, unknown> | null
      if (!po || typeof po !== "object") continue
      if (po["type"] !== "tool" || po["name"] !== "shell") continue
      const st = po["state"] as Record<string, unknown> | null
      const pm = st?.["metadata"] as Record<string, unknown> | null
      if (!pm || pm["status"] !== "running") continue
      const id = pm["shellID"]
      if (typeof id !== "string" || !id) continue
      // A job whose completion notice never landed must age out like any other
      // stale marker, so the detector keeps the start time and lets the caller cap it.
      if (!startedAt.has(id)) startedAt.set(id, messageTime(m) || now)
    }
  }
  const live: string[] = []
  for (const [id, at] of startedAt) {
    if (finished.has(id)) continue
    if (now - at > maxAgeMs) continue
    live.push(id)
  }
  return live
}

function lastUserText(msgs: unknown): string {
  const arr = toArray(msgs)
  for (let i = arr.length - 1; i >= 0; i--) {
    if (msgRole(arr[i]) !== "user") continue
    // V2 user messages carry the body in a top-level `text` string; this helper reads
    // that before falling back to parts.
    const o = arr[i] as Record<string, unknown> | null
    let t = o && typeof o["text"] === "string" ? `${o["text"]}\n` : ""
    for (const p of msgParts(arr[i])) t += partText(p) + "\n"
    t = t.trim()
    if (t) return t
  }
  return ""
}

const ACTIVE_WINDOW_MS = 10 * 60 * 1000
// These markers identify messages not written by the user: "goal watchdog" belongs to this plugin, and
// "auto retry" comes from another plugin that also injects prompts;
// neither should count as a human speaking or as a child report.
const OWN_NUDGE_MARKERS = ["goal watchdog", "auto retry"]

function messageTime(m: unknown): number {
  const o = m as Record<string, unknown> | null
  if (!o || typeof o !== "object") return 0
  const cands: unknown[] = []
  try {
    const info = o["info"] as Record<string, unknown> | undefined
    const t1 = o["time"] as Record<string, unknown> | undefined
    const t2 = info?.["time"] as Record<string, unknown> | undefined
    cands.push(t1?.["created"], t1?.["completed"], t2?.["created"], t2?.["completed"])
    cands.push(info?.["created"], o["created"], o["timestamp"], o["time_created"])
  } catch {}
  for (const c of cands) {
    if (typeof c === "number" && c > 1e11) return c
    if (typeof c === "string" && c) {
      const p = Date.parse(c)
      if (!Number.isNaN(p)) return p
    }
  }
  return 0
}

function newestMessageTime(msgs: unknown): number {
  let best = 0
  for (const m of toArray(msgs)) {
    const t = messageTime(m)
    if (t > best) best = t
  }
  return best
}

// Timestamp of the newest assistant message that carries real content: text,
// reasoning or a tool part. Empty or failed assistant messages do not count,
// so a model that keeps failing without producing anything cannot reset the
// silence counter.
function newestAgentActivityTime(msgs: unknown): number {
  const arr = toArray(msgs)
  for (let i = arr.length - 1; i >= 0; i--) {
    if (msgRole(arr[i]) !== "assistant") continue
    let hasContent = false
    for (const p of msgParts(arr[i])) {
      const po = p as Record<string, unknown> | null
      if (!po || typeof po !== "object") continue
      const pt = typeof po["type"] === "string" ? (po["type"] as string).toLowerCase() : ""
      if (pt === "tool" || pt === "tool_use" || pt === "tool-call") {
        hasContent = true
        break
      }
      if ((pt === "text" || pt === "reasoning") && typeof po["text"] === "string" && (po["text"] as string).length > 0) {
        hasContent = true
        break
      }
    }
    if (hasContent) return messageTime(arr[i])
  }
  return 0
}

function isOwnNudge(text: string): boolean {
  const t = text.toLowerCase()
  return OWN_NUDGE_MARKERS.some((m) => t.includes(m))
}

// Nudge prompts written by this plugin must never count as activity or as child completion
// reports; the "GOAL watchdog" prefix is the only marker needed.
function isWatchdogOwnMessage(s: string): boolean {
  return s.includes("GOAL watchdog")
}
// Only semantic completion signals count: tool parts carry status
// "completed"/"error", subagent reports carry state "completed"/"error"/
// "cancelled". A bare `"completed"` string is rejected because it also
// hits `time.completed` keys of ordinary messages and gave 63 false "child
// finished" hits in five days.
function hasCompletionSignal(s: string): boolean {
  return /"(?:status|state)"\s*:\s*"(?:completed|error|cancelled)"/i.test(s)
}
function parentAwaitingReply(parentMsgs: unknown, childIDs: string[]): boolean {
  const arr = toArray(parentMsgs)
  let lastReportIdx = -1
  arr.forEach((m, i) => {
    const s = toJsonCached(m)
    if (!s) return
    if (isWatchdogOwnMessage(s)) return
    // Prose may say "subagent", so only structured fields count as child
    // mentions. JSON escaping makes `"name":"subagent"` / `"source":"subagent"`
    // impossible to fake from inside message text.
    const mentionsChild =
      childIDs.some((c) => c && s.includes(c)) || /"(?:name|source)"\s*:\s*"subagent"/i.test(s)
    if (!mentionsChild) return
    if (!hasCompletionSignal(s)) return
    lastReportIdx = i
  })
  if (lastReportIdx < 0) return false
  for (let i = lastReportIdx + 1; i < arr.length; i++) {
    if (msgRole(arr[i]) === "assistant") return false
  }
  return true
}

const DONE_REASONS = ["done", "need_human_decision", "need_human_action", "blocked"]

export function requestGoalClosure(path: string, gf: GoalFile, args: Record<string, unknown>): string {
  const { id, doneReason, confirmationToken } = args
  if (typeof id !== "string" || !id) throw new Error("done requires id")
  if (typeof doneReason !== "string" || !DONE_REASONS.includes(doneReason)) {
    throw new Error(`done requires doneReason: ${DONE_REASONS.join(", ")}`)
  }
  const g = gf.goals?.find((x) => x?.id === id)
  if (!g) throw new Error(`GOAL ${id} not found`)
  if (g.status === "done") return `GOAL ${id} is already closed (${g.doneReason}).`

  const evidence = typeof args.evidence === "string" ? args.evidence.trim() : ""
  const pending = g.pendingClose
  if (!pending?.token || pending.doneReason !== doneReason || pending.token !== confirmationToken || !evidence) {
    // A fresh token ties the next call to this review, even across plugin reloads.
    const token = randomUUID()
    g.pendingClose = { token, doneReason }
    saveGoalFile(path, gf)
    return [
      `GOAL ${id} is still open. Are you sure it is ready to close?`,
      `Target: ${g.target}`,
      ...(g.doneCriteria ? [`Acceptance criteria: ${g.doneCriteria}`] : []),
      ...(g.plan ? [`Plan: ${g.plan}`] : []),
      "Review the work against the original agreement. Can you verify that at least one of these five conditions is met?",
      "1. A human must make an engineering decision before you can try any further approach (need_human_decision).",
      "2. You must take screen focus or control the mouse, no alternative exists, and the user has not already authorized GUI clicks for this task (need_human_action).",
      "3. Technical evidence rules out every viable way to complete the task under the agreed constraints (blocked).",
      "4. Only a human can remove the blocker, and there is no workaround. Examples include scanning a QR code, completing a CAPTCHA, authorizing a payment, or fixing a hardware issue (need_human_action).",
      "5. You have completed the agreed goal or plan and met its acceptance criteria (done).",
      "If none applies or you can still make progress, leave the GOAL open and keep working. Do not ask the user to confirm closure.",
      `If ${doneReason} applies, call goal again with action="done", id="${id}", doneReason="${doneReason}", confirmationToken="${token}" and a nonempty evidence field.`,
      "In evidence, explain why this GOAL can close. Cite the verified results or explain what prevents further progress. If the reason changed, request a new review with the correct doneReason.",
    ].join("\n")
  }

  delete g.pendingClose
  g.status = "done"
  g.doneReason = doneReason
  g.evidence = evidence
  g.updatedAt = new Date().toISOString()
  saveGoalFile(path, gf)
  return `GOAL ${id} closed (${doneReason}). ${openGoals(gf).length} open remaining.`
}

const GOAL_TOOL_INPUT = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["create", "list", "done", "set_children", "set_nudge"],
      description: "create: open a new GOAL. list: show open GOALs and the current nudge throttle. done: request closure, then confirm it in a separate call. set_children: replace pendingChildIDs. set_nudge: set the per-session nudge throttle.",
    },
    target: { type: "string", description: "Goal objective, any language. Required for create." },
    doneCriteria: { type: "string", description: "What counts as achieved, any language. Optional for create." },
    plan: { type: "string", description: "PLAN summary / todo list of the concrete steps to reach the GOAL, any language. Recommended on create." },
    nudgeEvery: {
      type: "string",
      description: "Optional per-session nudge throttle: 30m, 1h, 1h30m, 90s, a bare number of minutes, off to stop nudges for this session, or default to clear an override. Range 1m..24h. Pass it when the task will idle for hours instead of closing the GOAL; use off only when something outside this plugin will wake the session, because nothing here will.",
    },
    id: { type: "string", description: "GOAL id such as g1. Required for done." },
    doneReason: {
      type: "string",
      enum: DONE_REASONS,
      description: "done: completed as agreed. need_human_decision: no approach can proceed without a human decision. need_human_action: unavoidable human intervention or unauthorized foreground GUI interaction. blocked: technically impossible.",
    },
    confirmationToken: { type: "string", description: "Only for the second done call. Copy the token from the latest review for this GOAL and doneReason." },
    evidence: { type: "string", description: "Required on every closure confirmation. Explain why the selected condition holds, citing verified results or the unavoidable blocker. Any language." },
    pendingChildIDs: {
      type: "array",
      items: { type: "string" },
      description: "Replacement list of outstanding child session IDs, e.g. [ses_xxx]. Required for set_children.",
    },
  },
  required: ["action"],
} as const

export default Plugin.define({
  id: "goal-for-opencode",
  async setup(ctx) {
    const cx = ctx as unknown as { session: SessionCtx; permission: PermissionCtx }
    ensureSessionsDir()
    ensureStateDirs()
    // Approval is on unless the plugin entry explicitly turns it off:
    // { "package": "./plugins/goal-for-opencode", "options": { "requireApproval": false } }
    const options = ctx.options ?? {}
    const requireApproval = options["requireApproval"] !== false
    const approvalTimeoutMs = resolveApprovalTimeoutMs(options["approvalTimeout"])
    let approvalHook: { dispose(): Promise<void> } | undefined
    let approvalReady = false
    const pendingGoalApprovals = new Map<string, string>()
    const awaitingGoalApproval = new Set<string>()
    if (requireApproval) {
      try {
        // The base policy is allow, so the plugin escalates its own action to ask here. The
        // hook runs after the rules resolve and before the prompt is published.
        approvalHook = await cx.permission.hook("evaluate", (event) => {
          if (event.action !== APPROVAL_ACTION) return
          if (event.metadata?.["source"] !== APPROVAL_MARKER) return
          if (event.effect === "deny") return
          if (hasPermanentAllow(event.sessionID)) {
            event.effect = "allow"
            return
          }
          event.effect = "ask"
          event.message = goalApprovalMessage(event.metadata)
        })
        approvalReady = true
        debugLogLine(`[INIT] GOAL approval required (permission hook armed, timeout=${formatEvery(approvalTimeoutMs)})`)
      } catch (e) {
        debugLogLine(`[INIT-FAIL] approval hook failed: ${String(e).slice(0, 200)}`)
      }
    } else {
      debugLogLine("[INIT] GOAL approval disabled by options")
    }
    // Passive observer on session.retry: never mutates event.decision (other plugins
    // such as quota-retry may run later in the chain and turn retry:false into true).
    let retryHook: { dispose(): Promise<void> } | undefined
    try {
      retryHook = await ctx.session.hook("retry", (event) => {
        try {
          const sid = isSessionID(event.sessionID) ? event.sessionID : null
          if (!sid) return
          const now = Date.now()
          const decision = event.decision
          if (decision && decision.retry === true) {
            writeRuntimeState(sid, {
              kind: "retry",
              until: computeRetryUntil({ delayMs: decision.delay }, now),
              updatedAt: now,
              attempt: typeof event.attempt === "number" ? event.attempt : undefined,
              source: "session.retry",
            })
          } else if (isRetryableFailureError(event.error)) {
            writeRuntimeState(sid, {
              kind: "retry",
              until: now + QUOTA_FAIL_GRACE_MS,
              updatedAt: now,
              attempt: typeof event.attempt === "number" ? event.attempt : undefined,
              source: "session.retry:quota",
            })
          }
        } catch {}
      })
      debugLogLine("[INIT] session retry hook armed")
    } catch (e) {
      debugLogLine(`[INIT-FAIL] session retry hook failed: ${String(e).slice(0, 200)}`)
    }
    debugLogLine(`[INIT] goal-for-opencode v${VERSION} loaded. scan=60s cooldown=${formatEvery(DEFAULT_EVERY_MS)} default, per-session override 1m..24h or off`)

    // Declare these before registering any hook: the callbacks must never run
    // inside their temporal dead zone.
    const STALL_MS = 30 * 60 * 1000
    // A tool part or shell job still reporting "running" is live evidence to
    // the plugin. The cap is generous so a part wedged at "running" forever can age
    // out, while long builds and polling wait loops stay covered.
    const RUNNING_PART_MAX_MS = 6 * 3600 * 1000
    const DIGEST_GRACE_MS = 5 * 60 * 1000
    const inFlight = new Map<string, number>()
    const inFlightAt = new Map<string, number>()
    const lastTurnEnd = new Map<string, number>()
    const skipLogAt = new Map<string, number>()

    // The plugin drops an in-memory call counter after the same stale horizon used for
    // the disk markers, so a call whose after hook never fired cannot silence
    // this instance forever.
    function liveInFlight(sid: string): number {
      const n = inFlight.get(sid) ?? 0
      if (n <= 0) return 0
      const at = inFlightAt.get(sid) ?? 0
      if (at > 0 && Date.now() - at > BUSY_STALE_MS) {
        inFlight.delete(sid)
        inFlightAt.delete(sid)
        return 0
      }
      return n
    }

    // Repeated SKIP lines from every instance drowned the log, so the plugin keeps at
    // most one per session and kind every 5 minutes.
    function logSkipThrottled(sid: string, kind: string, msg: string): void {
      const key = `${sid}|${kind}`
      const last = skipLogAt.get(key) ?? 0
      if (Date.now() - last < 5 * 60 * 1000) return
      skipLogAt.set(key, Date.now())
      debugLogLine(msg)
    }

    try {
      await ctx.tool.transform(async (editor) => {
        editor.add({
          name: "goal",
          description: "GOAL tracker for long tasks. Only create a GOAL when the whole task is expected to take over 1 hour, or when the user explicitly asks for a GOAL. Never create a GOAL for a short task (under 1 hour), even if it has several steps. On create, supply a target and a short plan of concrete steps. Creation may require user approval; if rejected, do not retry that GOAL and prefer continuing without one. Use list to see open GOALs, set_children to replace pendingChildIDs, and set_nudge to adjust reminders (e.g. nudgeEvery: 2h for a long wait). While any GOAL is open, never go idle with nothing pending. To close a GOAL, call done with id and doneReason, then review the five conditions yourself. The first call leaves the GOAL open. Only if a condition holds, confirm in a separate done call with the returned confirmationToken and written evidence before ending the turn. Otherwise keep working. Never ask the user to confirm closure.",
          input: GOAL_TOOL_INPUT,
          execute: async (input, context) => {
            const args = (input ?? {}) as Record<string, unknown>
            const action = typeof args["action"] === "string" ? (args["action"] as string) : ""
            const sessionID = (context as unknown as Record<string, unknown>)["sessionID"]
            if (typeof sessionID !== "string" || !sessionID) throw new Error("missing sessionID in tool context")
            const loaded = loadOrInit(sessionID)
            if (!loaded) throw new Error("invalid sessionID")
            const { path, gf } = loaded
            if (!Array.isArray(gf.goals)) gf.goals = []
            if (action === "create") {
              const target = typeof args["target"] === "string" ? (args["target"] as string).trim() : ""
              if (!target) throw new Error("create requires target")
              const doneCriteria = typeof args["doneCriteria"] === "string" ? (args["doneCriteria"] as string) : ""
              const plan = typeof args["plan"] === "string" ? (args["plan"] as string).trim() : ""
              // The user approves a new GOAL in the client before the plugin persists it.
              // Closure confirmation is handled by the agent alone.
              if (requireApproval && !approvalReady) {
                throw new Error("GOAL approval is enabled but the permission hook is unavailable in this build; refusing to open a GOAL")
              }
              const toolCtx = context as unknown as Record<string, unknown>
              const agent = typeof toolCtx["agent"] === "string" ? (toolCtx["agent"] as string) : undefined
              const messageID = typeof toolCtx["messageID"] === "string" ? (toolCtx["messageID"] as string) : ""
              const callID = typeof toolCtx["id"] === "string" ? (toolCtx["id"] as string) : ""
              const approval = cx.permission.assert({
                sessionID,
                agent,
                action: APPROVAL_ACTION,
                resources: [target],
                // The host only offers its third permission button when save is
                // non-empty. The GUI half relabels that slot to
                // the permanent-allow label; the plugin keeps the allow scoped to this
                // session and bypasses saved project rules in other sessions.
                save: [APPROVAL_MARKER],
                metadata: { source: APPROVAL_MARKER, target, doneCriteria, plan },
                source: messageID && callID ? { type: "tool", messageID, id: callID } : undefined,
              })
              let timeoutTimer: ReturnType<typeof setTimeout> | undefined
              const timeout = new Promise<"timeout">((resolve) => {
                timeoutTimer = setTimeout(() => resolve("timeout"), approvalTimeoutMs)
              })
              let timedOut = false
              awaitingGoalApproval.add(sessionID)
              // Record the pending request ID while the host evaluates the
              // assert, so the permission.replied event can be attributed to
              // this GOAL even if the asked event is not delivered here.
              void (async () => {
                for (let attempt = 0; attempt < 20 && awaitingGoalApproval.has(sessionID); attempt++) {
                  try {
                    const pending = await cx.permission.list({ sessionID })
                    const request = pending.find(
                      (r) => r.action === APPROVAL_ACTION && r.metadata?.["source"] === APPROVAL_MARKER,
                    )
                    if (request) {
                      pendingGoalApprovals.set(request.id, sessionID)
                      return
                    }
                  } catch {}
                  await new Promise((resolve) => setTimeout(resolve, 50))
                }
              })()
              try {
                const outcome = await Promise.race([approval.then(() => "approved" as const), timeout])
                timedOut = outcome === "timeout"
              } catch (e) {
                // A user's rejection is a decision, not a failure: the tool returns a
                // normal cancelled result and leave the session free to stop
                // instead of surfacing a red tool error. Configured deny rules
                // and real failures still propagate as errors.
                if (String(e).includes("DeclinedError")) {
                  debugLogLine(`[APPROVAL-DECLINED] ${sessionID}`)
                  return { content: goalDeclinedMessage() }
                }
                debugLogLine(`[APPROVAL-REJECT] ${sessionID} err=${String(e).slice(0, 160)}`)
                throw e
              } finally {
                if (timeoutTimer) clearTimeout(timeoutTimer)
                awaitingGoalApproval.delete(sessionID)
              }
              if (timedOut) {
                // The plugin rejects the still-pending request so the dialog closes with
                // the tool call instead of waiting for a user who moved on.
                await cancelPendingApproval(cx.permission, sessionID)
                debugLogLine(`[APPROVAL-TIMEOUT] ${sessionID} waited=${formatEvery(approvalTimeoutMs)}`)
                return { content: goalTimeoutMessage(approvalTimeoutMs) }
              }
              // Absent means "leave the session throttle alone": a second GOAL in
              // the same session must not silently reset a frequency the caller
              // set for the whole task.
              const everyRaw = args["nudgeEvery"]
              const every = everyRaw === undefined ? undefined : parseNudgeEvery(everyRaw)
              const id = `g${gf.goals.length + 1}`
              const now = new Date().toISOString()
              gf.goals.push({ id, target, doneCriteria, plan, status: "open", createdAt: now, updatedAt: now })
              if (every !== undefined) {
                gf.nudgeEveryMs = every
                gf.nudgeOffAt = every === 0 ? Date.now() : null
                if (every === 0) debugLogLine(`[NUDGE-OFF] ${sessionID} set by create`)
              }
              saveGoalFile(path, gf)
              return { content: `GOAL ${id} opened. ${openGoals(gf).length} open in session ${sessionID}.${throttleNote(every === undefined ? gf.nudgeEveryMs : every)}` }
            }
            if (action === "list") {
              const open = openGoals(gf)
              const every = typeof gf.nudgeEveryMs === "number" ? gf.nudgeEveryMs : null
              const state = every === null
                ? ""
                : every === 0
                  ? `Nudges off${typeof gf.nudgeOffAt === "number" ? ` since ${new Date(gf.nudgeOffAt).toISOString()}` : ""}.\n`
                  : `Nudges throttled to one per ${formatEvery(every)}.\n`
              if (open.length === 0) return { content: `${state}No open GOALs.` }
              return { content: state + open.map((g) => `[${g.id ?? "?"}] ${g.target ?? ""}${g.doneCriteria ? ` (done when: ${g.doneCriteria})` : ""}${g.plan ? `\n  plan: ${g.plan}` : ""}`).join("\n") }
            }
            if (action === "done") {
              return { content: requestGoalClosure(path, gf, args) }
            }
            if (action === "set_children") {
              const ids = args["pendingChildIDs"]
              if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string")) throw new Error("set_children requires pendingChildIDs: string[]")
              if (!ids.every((x) => isSessionID(x))) throw new Error("pendingChildIDs must be ses_... session ids")
              gf.pendingChildIDs = ids as string[]
              saveGoalFile(path, gf)
              return { content: `pendingChildIDs updated: ${(ids as string[]).length} outstanding.` }
            }
            if (action === "set_nudge") {
              if (!("nudgeEvery" in args) || args["nudgeEvery"] === undefined) throw new Error("set_nudge requires nudgeEvery: for example 1h, 90m, off, default")
              const every = parseNudgeEvery(args["nudgeEvery"])
              gf.nudgeEveryMs = every
              gf.nudgeOffAt = every === 0 ? Date.now() : null
              saveGoalFile(path, gf)
              if (every === 0) {
                debugLogLine(`[NUDGE-OFF] ${sessionID} set by tool`)
                return { content: `Nudges off for session ${sessionID}. Nothing in this plugin will wake it; only an outside event or a human message will.` }
              }
              if (every === null) return { content: `Session ${sessionID}: nudge override cleared, back to the default one per ${formatEvery(DEFAULT_EVERY_MS)}.` }
              return { content: `Session ${sessionID}: nudges throttled to one per ${formatEvery(every)}.` }
            }
            throw new Error("unknown action: use create, list, done, set_children, set_nudge")
          },
        })
      })
      debugLogLine("[INIT] tool=goal registered")
    } catch (e) {
      debugLogLine(`[INIT-FAIL] tool register failed: ${String(e).slice(0, 200)}`)
    }

    try {
      await ctx.tool.hook("execute.before", async (event) => {
        try {
          const sid = hookSessionID(event)
          if (sid) {
            inFlight.set(sid, (inFlight.get(sid) ?? 0) + 1)
            inFlightAt.set(sid, Date.now())
            const ev = event as Record<string, unknown>
            const cid = typeof ev["id"] === "string" && ev["id"] ? (ev["id"] as string) : ""
            // Without a call id the marker could never be removed by a matching
            // after hook, so the plugin skips it and lets the running-tool check cover it.
            if (cid) {
              try { writeFileSync(busyKey(sid, cid), String(Date.now()), "utf-8") } catch {}
            }
          }
        } catch {}
      })
      await ctx.tool.hook("execute.after", async (event) => {
        try {
          const sid = hookSessionID(event)
          if (sid) {
            inFlight.set(sid, Math.max(0, (inFlight.get(sid) ?? 1) - 1))
            inFlightAt.set(sid, Date.now())
            lastTurnEnd.set(sid, Date.now())
            noteTurnEndDisk(sid)
            const ev = event as Record<string, unknown>
            if (typeof ev["id"] === "string" && ev["id"]) {
              try { unlinkSync(busyKey(sid, ev["id"] as string)) } catch {}
            } else {
              clearBusy(sid)
            }
            // The plugin self-heals after this call's own marker is gone: a leaked
            // counter from an interrupted call must not outlive its markers.
            if (!hasLiveBusy(sid)) {
              inFlight.delete(sid)
              inFlightAt.delete(sid)
            }
          }
        } catch {}
      })
      debugLogLine("[INIT] tool hooks armed")
    } catch (e) {
      debugLogLine(`[INIT-FAIL] tool hook failed: ${String(e).slice(0, 200)}`)
    }

function hookSessionID(ev: unknown): string | null {
  const o = ev as Record<string, unknown> | null
  if (!o || typeof o !== "object") return null
  // Never fall back to `id`: on tool events that is the call id. The
  // whitelist also keeps junk out of turnend file names.
  const v = o["sessionID"] ?? o["sessionId"]
  return isSessionID(v) ? v : null
}

interface Liveness {
  state: "active" | "idle" | "gone"
  newest: number
}

function childFinishedInParent(parentMsgs: unknown, childID: string): boolean {
  for (const m of toArray(parentMsgs)) {
    if (msgRole(m) === "assistant") {
      // Only structured tool parts count here: an unrelated completed tool
      // in the same message, or model prose quoting tool JSON, must not fake a
      // report.
      for (const p of msgParts(m)) {
        const po = p as Record<string, unknown> | null
        const pt = po && typeof po["type"] === "string" ? (po["type"] as string).toLowerCase() : ""
        if (pt !== "tool" && pt !== "tool_use" && pt !== "tool-call") continue
        const ps = toJsonCached(p)
        if (!ps) continue
        if (isWatchdogOwnMessage(ps)) continue
        if (!ps.includes(childID)) continue
        if (hasCompletionSignal(ps)) return true
      }
      continue
    }
    const s = toJsonCached(m)
    if (!s) continue
    if (isWatchdogOwnMessage(s)) continue
    if (!s.includes(childID)) continue
    if (hasCompletionSignal(s)) return true
  }
  return false
}

// Reads the session transcript and answers active, idle or gone. A failed read
// means gone. This is the expensive call of a scan: it pulls the full history,
// so the watchdog only reaches it after the cheap checks.
async function checkLiveness(sessionID: string): Promise<Liveness> {
  let msgs: unknown
  try {
    msgs = await cx.session.context({ sessionID })
  } catch {
    return { state: "gone", newest: 0 }
  }
  const arr = toArray(msgs)
  if (arr.length === 0) return { state: "idle", newest: 0 }
  if (liveInFlight(sessionID) > 0) return { state: "active", newest: Date.now() }
  if (hasLiveBusy(sessionID)) return { state: "active", newest: Date.now() }
  if (readActiveRuntimeState(sessionID)) return { state: "active", newest: Date.now() }
  const turnEnd = lastTurnEnd.get(sessionID) ?? 0
  if (turnEnd > 0 && Date.now() - turnEnd < ACTIVE_WINDOW_MS) return { state: "active", newest: turnEnd }
  if (turnEndFresh(sessionID)) return { state: "active", newest: Date.now() }
  const newest = newestMessageTime(msgs)
  // A part or shell job still reporting "running" keeps the session active
  // for the watchdog. The cap is deliberate: a part wedged at "running" forever must not
  // lock the session, but multi-hour builds and polling waits stay covered.
  if (newest > 0 && Date.now() - newest < RUNNING_PART_MAX_MS && (hasRunningTool(msgs, RECENT_WINDOW) || liveBackgroundShells(msgs, RUNNING_PART_MAX_MS).length > 0)) return { state: "active", newest }
  if (newest > 0 && Date.now() - newest < ACTIVE_WINDOW_MS) return { state: "active", newest }
  // A user message only means "the human's turn" while it is the newest
  // message and only for a bounded window. An answered task message several
  // messages back must not keep the session active forever: the old last-5
  // window did exactly that and locked the watchdog out of the stalls it exists to catch.
  const last = arr[arr.length - 1]
  if (msgRole(last) === "user" && newest > 0 && Date.now() - newest < STALL_MS) {
    const t = lastUserText(msgs).slice(0, 60)
    if (t && !isOwnNudge(t)) return { state: "active", newest }
  }
  return { state: "idle", newest }
}

    // One scan pass: take the lock, honor the global scan gap, sweep stale
    // state, check every GOAL file, and send at most one nudge per session. The scan
    // returns void and logs its own errors instead of throwing.
    async function scanOnce(reason: string): Promise<void> {
      const lockToken = acquireScanLock()
      if (!lockToken) return
      try {
      // Allow one scan per MIN_SCAN_GAP across all instances. The host loads
      // the plugin several times per process; without this, 4-8 timers would multiply
      // scans, log lines and context() reads.
      try {
        const stamp = Number(readFileSync(scanStampPath(), "utf-8").trim())
        if (stamp > 0 && Date.now() - stamp < MIN_SCAN_GAP_MS) return
      } catch {}
      try { writeFileSync(scanStampPath(), String(Date.now()), "utf-8") } catch {}
      let files: string[] = []
      try {
        files = readdirSync(sessionsDir())
          .filter((f) => f.startsWith("ses_") && f.endsWith(".json"))
          .map((f) => join(sessionsDir(), f))
      } catch {
        return
      }
      try {
        const now = Date.now()
        for (const n of readdirSync(stateDir())) {
          if (n.endsWith(".turnend")) {
            try {
              const p = join(stateDir(), n)
              if (now - statSync(p).mtimeMs > PRUNE_AFTER_MS) unlinkSync(p)
            } catch {}
          } else if (n.endsWith(".runtime.json")) {
            const sid = n.slice(0, -".runtime.json".length)
            if (isSessionID(sid)) {
              // Side effect removes expired runtime markers.
              readActiveRuntimeState(sid, stateDir(), now)
            } else {
              try {
                const p = join(stateDir(), n)
                if (now - statSync(p).mtimeMs > PRUNE_AFTER_MS) unlinkSync(p)
              } catch {}
            }
          } else if (n.includes(".tmp-")) {
            try {
              const p = join(stateDir(), n)
              if (now - statSync(p).mtimeMs > 3600 * 1000) unlinkSync(p)
            } catch {}
          }
        }
      } catch {}
      // The scan sweeps markers globally: orphans whose session has no goal file never
      // pass through the per-session checks and would linger forever.
      try {
        const now = Date.now()
        for (const n of readdirSync(busyDir())) {
          try {
            const p = join(busyDir(), n)
            if (now - statSync(p).mtimeMs > BUSY_STALE_MS) unlinkSync(p)
          } catch {}
        }
      } catch {}
      // The scan also removes lock directories left behind by an interrupted takeover
      // of the plugin.
      try {
        const now = Date.now()
        for (const n of readdirSync(configDir())) {
          if (!n.startsWith("goal-for-opencode.scan.lock.d.stale-")) continue
          try {
            const p = join(configDir(), n)
            if (now - statSync(p).mtimeMs > 24 * 3600 * 1000) rmSync(p, { recursive: true, force: true })
          } catch {}
        }
      } catch {}
      // The scan removes temp files left behind by an interrupted atomic write.
      try {
        const now = Date.now()
        for (const n of readdirSync(sessionsDir())) {
          if (!n.includes(".tmp-")) continue
          try {
            const p = join(sessionsDir(), n)
            if (now - statSync(p).mtimeMs > 3600 * 1000) unlinkSync(p)
          } catch {}
        }
      } catch {}
      for (const path of files) {
        try {
          const gf = loadGoalFile(path)
          if (!gf) continue
          const sid = isSessionID(gf.sessionID) ? gf.sessionID : null
          if (!sid) continue
          const open = openGoals(gf)
          if (open.length === 0) {
            // Capture mtime before the cleanup write below so a pending
            // prune is not postponed by the digest cleanup.
            let preMtime = 0
            try { preMtime = statSync(path).mtimeMs } catch {}
            // A leftover digest marker would skip the grace window of the
            // session's next GOAL, so the scan clears it while the file is quiet.
            if (gf.digestSince) mergeWriteScanState(path, { digestSince: null })
            // The throttle belongs to the open-GOAL period. Clearing it here
            // keeps a later GOAL in the same session from inheriting an off
            // switch that was set for a finished task.
            if (typeof gf.nudgeEveryMs === "number") mergeWriteScanState(path, { nudgeEveryMs: null, nudgeOffAt: null })
            try {
              if (preMtime > 0 && Date.now() - preMtime > PRUNE_AFTER_MS) {
                unlinkSync(path)
                try { unlinkSync(turnFile(sid)) } catch {}
                clearBusy(sid)
                clearRuntimeState(sid)
                debugLogLine(`[PRUNE] ${sid} all done, file removed`)
              }
            } catch {}
            continue
          }
          const lastNudge = typeof gf.lastNudgeAt === "number" ? gf.lastNudgeAt : 0
          // A null cooldown means off. The scan stays out of that session, but the file
          // maintenance above still runs, so `list` and the reset on the last
          // closed GOAL keep working.
          const cooldown = resolveCooldownMs(gf.nudgeEveryMs)
          if (cooldown === null) continue
          const waited = Date.now() - lastNudge
          if (waited < cooldown) {
            // Only a custom interval earns a log line; the ten-minute default
            // stayed silent before and the plugin keeps it that way.
            if (typeof gf.nudgeEveryMs === "number" && gf.nudgeEveryMs > 0) {
              const waitMin = Math.max(1, Math.ceil((cooldown - waited) / 60000))
              logSkipThrottled(sid, "interval", `[SKIP-INTERVAL] ${sid} next=+${waitMin}m`)
            }
            continue
          }
          if (liveInFlight(sid) > 0 || hasLiveBusy(sid)) {
            logSkipThrottled(sid, "busy", `[SKIP-BUSY] ${sid} tool running`)
            continue
          }
          const runtime = readActiveRuntimeState(sid)
          if (runtime) {
            const tag = runtime.kind === "retry" ? "SKIP-RETRY" : "SKIP-BUSY"
            const detail = runtime.kind === "retry"
              ? `retrying${typeof runtime.attempt === "number" ? ` attempt=${runtime.attempt}` : ""} (${runtime.source ?? "runtime"})`
              : `session busy (${runtime.source ?? "runtime"})`
            logSkipThrottled(sid, runtime.kind, `[${tag}] ${sid} ${detail}`)
            continue
          }
          const parent = await checkLiveness(sid)
          if (parent.state === "active") continue
          if (parent.state === "gone") continue
          let parentMsgs: unknown = []
          try {
            parentMsgs = await cx.session.context({ sessionID: sid })
          } catch {}
          const children = Array.isArray(gf.pendingChildIDs) ? gf.pendingChildIDs.filter((c) => isSessionID(c)) : []
          // Digest grace is about children only: with none registered a report
          // cannot exist, so the watchdog skips the awaiting-reply check.
          if (children.length > 0 && parentAwaitingReply(parentMsgs, children)) {
            const since = typeof gf.digestSince === "number" ? gf.digestSince : 0
            if (!since) {
              mergeWriteScanState(path, { digestSince: Date.now() })
              logSkipThrottled(sid, "digest-start", `[SKIP-DIGESTING] ${sid} awaiting-reply, grace starts`)
              continue
            }
            if (Date.now() - since < DIGEST_GRACE_MS) {
              logSkipThrottled(sid, "digest-grace", `[SKIP-DIGESTING] ${sid} awaiting-reply in grace`)
              continue
            }
          } else if (gf.digestSince) {
            mergeWriteScanState(path, { digestSince: null })
          }
          let childActive = false
          let outstanding = 0
          let stalled: string[] = []
          for (const cid of children.slice(0, 20)) {
            if (liveInFlight(cid) > 0 || hasLiveBusy(cid) || readActiveRuntimeState(cid)) { childActive = true; break }
            const child = await checkLiveness(cid)
            if (child.state === "active") { childActive = true; break }
            if (childFinishedInParent(parentMsgs, cid)) continue
            outstanding++
            const quietSince = Math.max(child.newest, parent.newest)
            if (quietSince > 0 && Date.now() - quietSince > STALL_MS) stalled.push(cid)
          }
          if (childActive) continue
          if (outstanding > 0 && stalled.length === 0) {
            logSkipThrottled(sid, "outstanding", `[SKIP-OUTSTANDING] ${sid} outstanding=${outstanding}`)
            continue
          }
          // The plugin stops after three nudges in a row that produce no agent activity
          // at all: no reasoning, no tool call, no text. At that point the
          // session is wedged in a way a prompt cannot fix, and repeating the
          // prompt only burns tokens. The count resets as soon as the agent
          // produces anything.
          const actedAt = newestAgentActivityTime(parentMsgs)
          let streak = typeof gf.nudgeStreak === "number" ? gf.nudgeStreak : 0
          if (actedAt > 0 && actedAt > lastNudge) {
            if (streak !== 0) {
              streak = 0
              mergeWriteScanState(path, { nudgeStreak: 0 })
            }
          } else if (streak >= 3) {
            logSkipThrottled(sid, "capped", `[SKIP-CAPPED] ${sid} silent after ${streak} nudges`)
            continue
          }
          const stallNote = stalled.length > 0 ? `\nPossibly stalled children (no signal anywhere for 30+ min): ${stalled.slice(0, 5).join(", ")}.` : ""
          const moreNote = children.length > 20 ? `\nNote: ${children.length - 20} more registered children were not checked in this cycle.` : ""
          // With a long custom interval the agent may think the watchdog stopped between two
          // nudges, so the nudge states the cadence when it is not the default.
          const everyNote = typeof gf.nudgeEveryMs === "number" && gf.nudgeEveryMs > 0 ? `\nNudges in this session are throttled to one per ${formatEvery(gf.nudgeEveryMs)}.` : ""
          const lines = open.slice(0, 10).map((g, i) => `${i + 1}. [${g.id ?? "g"}] ${g.target}`).join("\n")
          const text = `GOAL watchdog: open GOALs detected with no progress in parent or child sessions (${reason}).\nopen GOALs:\n${lines}${stallNote}${moreNote}${everyNote}\nKeep working and update pendingChildIDs while progress is possible. If the work is complete or no viable path remains, call goal with action done, id and doneReason. Review the five conditions yourself. Only if one applies, confirm with a second done call using the returned confirmationToken and written evidence. The watchdog never closes GOALs.`
          try {
            await cx.session.prompt({ sessionID: sid, text })
            debugLogLine(`[NUDGE] ${sid} open=${open.length} reason=${reason}`)
            // Start the cooldown only when the nudge actually went out.
            mergeWriteScanState(path, { lastNudgeAt: Date.now(), digestSince: null, nudgeStreak: streak + 1 })
          } catch (e) {
            logSkipThrottled(sid, "nudge-fail", `[NUDGE-FAIL] ${sid} err=${String(e).slice(0, 200)}`)
          }
        } catch (e) {
          debugLogLine(`[SCAN-ERROR] ${path} err=${String(e).slice(0, 200)}`)
        }
      }
      } catch (e) {
        debugLogLine(`[SCAN-FATAL] ${reason} err=${String(e).slice(0, 200)}`)
      } finally {
        releaseScanLock(lockToken)
      }
    }

    const controller = new AbortController()
    let lastEventScanAt = 0
    const EVENT_SCAN_MIN_GAP_MS = 15000
    const timer = setInterval(() => { void scanOnce("interval") }, SCAN_INTERVAL_MS)
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          try {
            const asked = extractGoalApprovalAsked(event)
            if (asked) pendingGoalApprovals.set(asked.requestID, asked.sessionID)
            const reply = extractGoalApprovalReply(event)
            if (reply) {
              const mapped = pendingGoalApprovals.get(reply.requestID)
              if (mapped) pendingGoalApprovals.delete(reply.requestID)
              if (reply.reply === "always") {
                const targetSession = mapped ?? (awaitingGoalApproval.has(reply.sessionID) ? reply.sessionID : null)
                if (targetSession) {
                  grantPermanentAllow(targetSession)
                  debugLogLine(`[APPROVAL-ALWAYS] ${targetSession} request=${reply.requestID}`)
                }
              }
            }
            const rt = extractRuntimeEvent(event)
            if (rt) {
              if (rt.action === "set") writeRuntimeState(rt.sessionID, rt.state)
              else clearRuntimeState(rt.sessionID)
            }
            const ev = event as { type?: string }
            const t = typeof ev?.type === "string" ? ev.type : ""
            // V2 emits no session.idle, so the plugin treats session.step.ended and
            // session.execution.succeeded/failed as turn ends. All of them
            // trigger a scan, throttled to one per 15 s against event storms
            // ("idle" stays in the pattern in case upstream restores it).
            const isTurnEnd = /idle|step\.ended|execution\.(succeeded|failed)/i.test(t)
            if (isTurnEnd) {
              try {
                // V2 keeps the event payload in `data` (properties is V1), and
                // session events also carry the session id in
                // durable.aggregateID. The old code read only `properties`,
                // which made this branch dead.
                const evx = ev as {
                  data?: Record<string, unknown>
                  properties?: Record<string, unknown>
                  durable?: { aggregateID?: unknown }
                }
                const props = (evx.data ?? evx.properties ?? {}) as Record<string, unknown>
                const esid = props["sessionID"] ?? props["sessionId"] ?? evx.durable?.aggregateID
                if (isSessionID(esid)) {
                  lastTurnEnd.set(esid, Date.now())
                  noteTurnEndDisk(esid)
                }
              } catch {}
            }
            if (isTurnEnd && Date.now() - lastEventScanAt >= EVENT_SCAN_MIN_GAP_MS) {
              lastEventScanAt = Date.now()
              void scanOnce(`event:${t}`)
            }
          } catch {}
        }
      } catch (e) {
        debugLogLine(`[EVENT-FAIL] ${String(e).slice(0, 200)}`)
      }
    })()

    return () => {
      controller.abort()
      clearInterval(timer)
      void approvalHook?.dispose().catch(() => {})
      void retryHook?.dispose().catch(() => {})
    }
  },
})
