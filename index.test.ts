import { describe, expect, mock, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

mock.module("@opencode/plugin", () => ({
  Plugin: {
    define: <T>(def: T) => def,
  },
}))

const { debugLogLine, goalApprovalMessage, isSessionID, saveGoalFile } = await import("./index")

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
