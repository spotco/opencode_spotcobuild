import { expect, test } from "bun:test"
import { boundOutputTokens, outputExhaustionDecision } from "../../src/session/small-model-behavior"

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

test("keeps the output ceiling when the prompt still fits", () => {
  expect(
    boundOutputTokens({ context: 131072, outputCeiling: 16384, promptTokens: 1000, headroom: 4096 }),
  ).toBe(16384)
})

test("shrinks the output ceiling to the remaining context", () => {
  expect(
    boundOutputTokens({ context: 131072, outputCeiling: 16384, promptTokens: 120000, headroom: 4096 }),
  ).toBe(6976)
})

test("does not report a zero-token success when no room remains", () => {
  expect(
    boundOutputTokens({ context: 8192, outputCeiling: 8192, promptTokens: 8100, headroom: 4096 }),
  ).toBe(1)
})

test("leaves a normal stop and a tool-call turn alone", () => {
  expect(outputExhaustionDecision({ finish: "stop", recoveries: 0, hasError: false, hasToolCalls: false })).toBe(
    "continue",
  )
  expect(outputExhaustionDecision({ finish: "length", recoveries: 0, hasError: false, hasToolCalls: true })).toBe(
    "continue",
  )
})
