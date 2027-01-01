import { describe, expect, mock, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

mock.module("@opencode/plugin", () => ({
  Plugin: {
    define: <T>(def: T) => def,
  },
}))

const {
  clearPermanentAllow,
  clearRuntimeState,
  computeRetryUntil,
  debugLogLine,
  extractGoalApprovalAsked,
  extractGoalApprovalReply,
  extractRuntimeEvent,
  goalApprovalMessage,
  goalDeclinedMessage,
  goalTimeoutMessage,
  grantPermanentAllow,
  hasPermanentAllow,
  isRetryableFailureError,
  isSessionID,
  readActiveRuntimeState,
  requestGoalClosure,
  saveGoalFile,
  writeRuntimeState,
} = await import("./index")

describe("GOAL closure confirmation", () => {
  function withGoals(run: (path: string) => void) {
    const dir = mkdtempSync(join(tmpdir(), "goal-close-test-"))
    try {
      const path = join(dir, "ses_test.json")
      saveGoalFile(path, {
        goals: [
          { id: "g1", target: "Ship", doneCriteria: "Tests pass", plan: "Run tests", status: "open" },
          { id: "g2", target: "Deploy", status: "open" },
        ],
      })
      run(path)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  const read = (path: string) => JSON.parse(readFileSync(path, "utf-8"))
  const token = (reply: string) => reply.match(/confirmationToken="([^"]+)"/)?.[1]

  for (const doneReason of ["done", "need_human_decision", "need_human_action", "blocked"]) {
    test(`${doneReason} requires a review and a written explanation in a second call`, () => {
      withGoals((path) => {
        const args = { id: "g1", doneReason }
        const review = requestGoalClosure(path, read(path), args)
        expect(review).toContain("Are you sure")
        expect(review).toContain("Acceptance criteria: Tests pass")
        expect(review).toContain("Plan: Run tests")
        expect(review.match(/^\d\. /gm)).toHaveLength(5)
        expect(review).toContain("keep working")
        expect(review).not.toMatch(/[^\x00-\x7f]/)
        expect(read(path).goals[0].status).toBe("open")
        const blank = requestGoalClosure(path, read(path), { ...args, confirmationToken: token(review), evidence: " \n" })
        expect(read(path).goals[0].status).toBe("open")
        const confirm = { ...args, confirmationToken: token(blank), evidence: "  Verified result.  " }
        expect(requestGoalClosure(path, read(path), confirm)).toContain("1 open remaining")
        const saved = read(path).goals[0]
        expect(saved.status).toBe("done")
        expect(saved.doneReason).toBe(doneReason)
        expect(saved.evidence).toBe("Verified result.")
        expect(saved.pendingClose).toBeUndefined()
        expect(requestGoalClosure(path, read(path), { ...confirm, evidence: "Replacement" })).toContain("already closed")
        expect(read(path).goals[0]).toEqual(saved)
      })
    })
  }

  test("rejects prefilled, cross-goal, mismatched and superseded confirmations", () => {
    withGoals((path) => {
      const args = { id: "g1", doneReason: "done", evidence: "Tests passed." }
      const first = requestGoalClosure(path, read(path), { ...args, confirmationToken: "guessed" })
      const confirm = { ...args, confirmationToken: token(first) }
      expect(confirm.confirmationToken).toBeTruthy()
      expect(requestGoalClosure(path, read(path), { ...confirm, id: "g2" })).toContain("still open")
      expect(requestGoalClosure(path, read(path), { ...confirm, doneReason: "blocked" })).toContain("still open")
      const next = requestGoalClosure(path, read(path), args)
      expect(token(next)).not.toBe(confirm.confirmationToken)
      expect(requestGoalClosure(path, read(path), confirm)).toContain("still open")
      expect(read(path).goals.map((g: { status: string }) => g.status)).toEqual(["open", "open"])
    })
  })
})

describe("goal-for-opencode stability patches", () => {
  test("isSessionID accepts hyphens and underscores and rejects invalid IDs", () => {
    expect(isSessionID("ses_abc123")).toBe(true)
    expect(isSessionID("ses_abc-123_XYZ")).toBe(true)
    expect(isSessionID("ses_bad/path")).toBe(false)
    expect(isSessionID("other_123")).toBe(false)
    expect(isSessionID(null)).toBe(false)
  })

  test("saveGoalFile preserves nudgeStreak alongside lastNudgeAt and digestSince from disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "goal-save-test-"))
    try {
      const p = join(dir, "ses_1.json")
      writeFileSync(
        p,
        JSON.stringify({
          version: 1,
          sessionID: "ses_1",
          lastNudgeAt: 123456,
          digestSince: 789000,
          nudgeStreak: 2,
          goals: [{ id: "g1", target: "old", status: "open" }],
        }),
        "utf-8",
      )
      // Caller holds stale copy with nudgeStreak: 0 and adds g2
      saveGoalFile(p, {
        version: 1,
        sessionID: "ses_1",
        lastNudgeAt: 0,
        digestSince: null,
        nudgeStreak: 0,
        goals: [
          { id: "g1", target: "old", status: "open" },
          { id: "g2", target: "new", status: "open" },
        ],
      })
      const saved = JSON.parse(readFileSync(p, "utf-8"))
      expect(saved.lastNudgeAt).toBe(123456)
      expect(saved.digestSince).toBe(789000)
      expect(saved.nudgeStreak).toBe(2)
      expect(saved.goals).toHaveLength(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("goalApprovalMessage shows the target, criteria and plan but caps long plans", () => {
    const full = goalApprovalMessage({ target: "Ship v1.3", doneCriteria: "tests green", plan: "step one" })
    expect(full).toContain("Approve opening GOAL: Ship v1.3")
    expect(full).toContain("Done when: tests green")
    expect(full).toContain("Plan: step one")
    expect(goalApprovalMessage({})).toContain("(no target)")
    expect(goalApprovalMessage({ target: "x", plan: "p".repeat(2000) })).toHaveLength(800)
  })

  test("approval result copy is English and ranks the fallbacks", () => {
    const declined = goalDeclinedMessage()
    expect(declined.split("\n")).toHaveLength(5)
    expect(declined).toContain("The user declined the approval request")
    expect(declined).toContain("No GOAL was opened")
    expect(declined).toContain("not as a failure")
    expect(declined).toContain("Do not try to create this same GOAL again")
    expect(declined).toContain("continue the work the user already asked for without a GOAL")
    expect(declined).toContain("revise the target or the plan")
    expect(declined).toContain("ask the user why they declined")
    expect(declined).not.toMatch(/[\u4e00-\u9fff]/)

    const timeout = goalTimeoutMessage(10 * 60 * 1000)
    expect(timeout.split("\n")).toHaveLength(4)
    expect(timeout).toContain("timed out after 10m")
    expect(timeout).toContain("the user may be offline")
    expect(timeout).toContain("A timeout is not permission to proceed")
    expect(timeout).toContain("until the user sends another message")
    expect(timeout).toContain("proceed with the work")
    expect(timeout).toContain("stop and wait for the user to decide")
    expect(timeout).toContain("whether to start the task and whether a GOAL is needed")
    expect(timeout).not.toMatch(/[\u4e00-\u9fff]/)
  })

  test("permanent allow marker is per session and can be cleared", () => {
    const dir = mkdtempSync(join(tmpdir(), "goal-allow-test-"))
    try {
      expect(hasPermanentAllow("ses_allow1", dir)).toBe(false)
      grantPermanentAllow("ses_allow1", dir)
      expect(hasPermanentAllow("ses_allow1", dir)).toBe(true)
      expect(hasPermanentAllow("ses_other", dir)).toBe(false)
      clearPermanentAllow("ses_allow1", dir)
      expect(hasPermanentAllow("ses_allow1", dir)).toBe(false)
      grantPermanentAllow("not-a-session", dir)
      expect(hasPermanentAllow("not-a-session", dir)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("permission event extractors only track GOAL approval requests", () => {
    const asked = {
      type: "permission.asked",
      data: {
        id: "per_1",
        sessionID: "ses_abc123",
        action: "goal_create",
        resources: ["Ship v1.5"],
        metadata: { source: "goal-for-opencode", target: "Ship v1.5" },
      },
    }
    expect(extractGoalApprovalAsked(asked)).toEqual({ sessionID: "ses_abc123", requestID: "per_1" })
    expect(extractGoalApprovalAsked({ ...asked, type: "permission.replied" })).toBeNull()
    expect(
      extractGoalApprovalAsked({ ...asked, data: { ...asked.data, action: "shell" } }),
    ).toBeNull()
    expect(
      extractGoalApprovalAsked({ ...asked, data: { ...asked.data, metadata: { source: "other" } } }),
    ).toBeNull()
    expect(extractGoalApprovalAsked({ type: "permission.asked", properties: asked.data })).toEqual({
      sessionID: "ses_abc123",
      requestID: "per_1",
    })

    const replied = {
      type: "permission.replied",
      data: { sessionID: "ses_abc123", requestID: "per_1", reply: "always" },
    }
    expect(extractGoalApprovalReply(replied)).toEqual({
      sessionID: "ses_abc123",
      requestID: "per_1",
      reply: "always",
    })
    expect(
      extractGoalApprovalReply({ type: "permission.replied", properties: replied.data }),
    ).toEqual({ sessionID: "ses_abc123", requestID: "per_1", reply: "always" })
    expect(extractGoalApprovalReply({ ...replied, type: "permission.asked" })).toBeNull()
  })

  test("debugLogLine rotates log file when reaching maxBytes", () => {
    const dir = mkdtempSync(join(tmpdir(), "goal-log-test-"))
    try {
      const logPath = join(dir, "debug.log")
      writeFileSync(logPath, "x".repeat(200), "utf-8")
      debugLogLine("after rotation", logPath, 100)
      expect(existsSync(`${logPath}.1`)).toBe(true)
      expect(readFileSync(`${logPath}.1`, "utf-8")).toBe("x".repeat(200))
      expect(readFileSync(logPath, "utf-8")).toContain("after rotation")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("computeRetryUntil handles epoch ms, epoch seconds, relative delay and caps max hold", () => {
    const now = 1_750_000_000_000
    expect(computeRetryUntil({ next: now + 34_000 }, now)).toBe(now + 34_000 + 120_000)
    expect(computeRetryUntil({ next: Math.floor(now / 1000) + 60 }, now)).toBe(Math.floor(now / 1000) * 1000 + 60_000 + 120_000)
    expect(computeRetryUntil({ delayMs: 60_000 }, now)).toBe(now + 60_000 + 120_000)
    expect(computeRetryUntil({}, now)).toBe(now + 120_000)
    // Caps absurdly far retry timestamps at 30 minutes
    expect(computeRetryUntil({ next: now + 5 * 3600_000 }, now)).toBe(now + 30 * 60_000)
  })

  test("extractRuntimeEvent tracks retry/busy/idle and quota failure grace", () => {
    const now = 1_750_000_000_000
    const retryEv = extractRuntimeEvent(
      {
        type: "session.status",
        data: {
          sessionID: "ses_abc123",
          status: { type: "retry", attempt: 11, message: "quota exhausted", next: now + 34_000 },
        },
      },
      now,
    )
    expect(retryEv).toEqual({
      sessionID: "ses_abc123",
      action: "set",
      state: {
        kind: "retry",
        until: now + 34_000 + 120_000,
        updatedAt: now,
        attempt: 11,
        source: "session.status",
      },
    })

    const busyEv = extractRuntimeEvent(
      {
        type: "session.status",
        data: { sessionID: "ses_abc123", status: { type: "busy" } },
      },
      now,
    )
    expect(busyEv?.action).toBe("set")
    if (busyEv?.action === "set") {
      expect(busyEv.state.kind).toBe("busy")
      expect(busyEv.state.until).toBe(now + 15 * 60_000)
    }

    expect(
      extractRuntimeEvent({
        type: "session.status",
        data: { sessionID: "ses_abc123", status: { type: "idle" } },
      }),
    ).toEqual({ sessionID: "ses_abc123", action: "clear" })

    expect(
      extractRuntimeEvent({
        type: "session.execution.succeeded",
        durable: { aggregateID: "ses_abc123" },
      }),
    ).toEqual({ sessionID: "ses_abc123", action: "clear" })

    const quotaFail = extractRuntimeEvent(
      {
        type: "session.execution.failed",
        data: {
          sessionID: "ses_abc123",
          error: { type: "provider.rate-limit", message: "All compatible accounts have exhausted their usage quota" },
        },
      },
      now,
    )
    expect(quotaFail?.action).toBe("set")
    if (quotaFail?.action === "set") {
      expect(quotaFail.state.kind).toBe("retry")
      expect(quotaFail.state.until).toBe(now + 120_000)
    }

    const hardFail = extractRuntimeEvent(
      {
        type: "session.execution.failed",
        data: {
          sessionID: "ses_abc123",
          error: { type: "invalid_request", message: "bad parameter" },
        },
      },
      now,
    )
    expect(hardFail).toEqual({ sessionID: "ses_abc123", action: "clear" })

    expect(extractRuntimeEvent({ type: "session.step.ended", data: { sessionID: "ses_abc123" } })).toBeNull()
    expect(isRetryableFailureError({ status: 429 })).toBe(true)
    expect(isRetryableFailureError({ status: 400, message: "bad request" })).toBe(false)
  })

  test("runtime state persists to disk, expires cleanly and clears on demand", () => {
    const dir = mkdtempSync(join(tmpdir(), "goal-runtime-test-"))
    const now = 1_750_000_000_000
    try {
      writeRuntimeState(
        "ses_retry1",
        { kind: "retry", until: now + 60_000, updatedAt: now, attempt: 11, source: "session.status" },
        dir,
      )
      const active = readActiveRuntimeState("ses_retry1", dir, now + 30_000)
      expect(active?.kind).toBe("retry")
      expect(active?.attempt).toBe(11)

      // Expired state returns null and unlinks the file
      expect(readActiveRuntimeState("ses_retry1", dir, now + 60_000)).toBeNull()
      expect(existsSync(join(dir, "ses_retry1.runtime.json"))).toBe(false)

      writeRuntimeState("ses_busy1", { kind: "busy", until: now + 60_000, updatedAt: now, source: "session.status" }, dir)
      clearRuntimeState("ses_busy1", dir)
      expect(readActiveRuntimeState("ses_busy1", dir, now + 1000)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
