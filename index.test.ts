import { describe, expect, mock, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

mock.module("@opencode/plugin", () => ({
  Plugin: {
    define: <T>(def: T) => def,
  },
}))

const { debugLogLine, goalApprovalMessage, goalDeclinedMessage, goalTimeoutMessage, isSessionID, saveGoalFile } = await import("./index")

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
})
