import { expect, test } from "bun:test"
import { outputExhaustionDecision } from "../../src/session/small-model-behavior"

test("recovers once from a reasoning-only length finish", () => {
  expect(outputExhaustionDecision({ finish: "length", recoveries: 0, hasError: false, hasToolCalls: false })).toBe(
    "recover",
  )
})

test("fails after the recovery budget", () => {
  expect(outputExhaustionDecision({ finish: "length", recoveries: 1, hasError: false, hasToolCalls: false })).toBe(
    "fail",
  )
})

test("leaves a normal stop and a tool-call turn alone", () => {
  expect(outputExhaustionDecision({ finish: "stop", recoveries: 0, hasError: false, hasToolCalls: false })).toBe(
    "continue",
  )
  expect(outputExhaustionDecision({ finish: "length", recoveries: 0, hasError: false, hasToolCalls: true })).toBe(
    "continue",
  )
})
