import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { LLMRequestPrep } from "../../src/session/llm/request"

const plugin = {
  trigger: (_name: string, _input: unknown, output: unknown) => Effect.succeed(output),
  list: () => Effect.succeed([]),
  init: () => Effect.void,
} as any

function model(providerID: string, options: Record<string, unknown>) {
  return {
    id: `${providerID}/model`,
    providerID,
    api: { id: "model", url: "http://localhost/v1", npm: "@ai-sdk/openai-compatible" },
    name: "local test model",
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: false,
      toolcall: true,
      input: { text: true, audio: false, image: false, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    limit: { context: 65536, output: 8192 },
    cost: { input: 0, output: 0 },
    status: "active",
    options,
    headers: {},
  } as any
}

async function prepare(providerID: string, options: Record<string, unknown>) {
  return Effect.runPromise(
    LLMRequestPrep.prepare({
      user: {
        id: "msg_user-test",
        sessionID: "ses_test",
        role: "user",
        time: { created: Date.now() },
        agent: "build",
        model: { providerID, modelID: "model" },
      } as any,
      sessionID: "ses_test",
      model: model(providerID, options),
      agent: { name: "build", mode: "primary", options: {}, permission: [] } as any,
      system: [],
      messages: [{ role: "user", content: "Hello" }],
      tools: {},
      provider: { id: providerID, options: {} } as any,
      auth: undefined,
      plugin,
      flags: { outputTokenMax: 32000, client: "test" } as any,
      isWorkflow: false,
    }),
  )
}

describe("local sampler request wiring", () => {
  test("promotes local sampler values into the effective request", async () => {
    const result = await prepare("qwen-local", {
      temperature: 0.6,
      top_p: 0.95,
      top_k: 20,
      min_p: 0,
      presence_penalty: 0,
      repetition_penalty: 1,
    })
    expect(result.params.temperature).toBe(0.6)
    expect(result.params.topP).toBe(0.95)
    expect(result.params.topK).toBe(20)
    expect(result.params.presencePenalty).toBe(0)
    expect(result.params.options.min_p).toBe(0)
    expect(result.params.options.repetition_penalty).toBe(1)
  })

  test("drops inherited reasoning effort when the agent disables thinking", async () => {
    const result = await Effect.runPromise(
      LLMRequestPrep.prepare({
        user: {
          id: "msg_user-test",
          sessionID: "ses_test",
          role: "user",
          time: { created: Date.now() },
          agent: "compaction",
          model: { providerID: "qwen4-local", modelID: "model", variant: "high" },
        } as any,
        sessionID: "ses_test",
        model: {
          ...model("qwen4-local", { temperature: 1, reasoning_effort: "high" }),
          variants: { high: { reasoning_effort: "high" } },
        },
        agent: {
          name: "compaction",
          mode: "primary",
          options: { chat_template_kwargs: { enable_thinking: false } },
          permission: [],
        } as any,
        system: [],
        messages: [{ role: "user", content: "Summarize" }],
        tools: {},
        provider: { id: "qwen4-local", options: {} } as any,
        auth: undefined,
        plugin,
        flags: { outputTokenMax: 32000, client: "test" } as any,
        isWorkflow: false,
      }),
    )
    expect(result.params.options.chat_template_kwargs.enable_thinking).toBe(false)
    expect(result.params.options.reasoning_effort).toBeUndefined()
  })

  test("promotes Colab loopback sampler values and keeps camelCase reasoning effort", async () => {
    const result = await prepare("spotco-colab", {
      temperature: 1,
      top_p: 0.95,
      top_k: 20,
      min_p: 0,
      presence_penalty: 0,
      repetition_penalty: 1,
      reasoning_effort: "high",
      chat_template_kwargs: { preserve_thinking: true },
    })
    expect(result.params.temperature).toBe(1)
    expect(result.params.topP).toBe(0.95)
    expect(result.params.topK).toBe(20)
    expect(result.params.presencePenalty).toBe(0)
    expect(result.params.options.min_p).toBe(0)
    expect(result.params.options.repetition_penalty).toBe(1)
    expect(result.params.options.reasoningEffort).toBe("high")
    expect(result.params.options.chat_template_kwargs.preserve_thinking).toBe(true)
  })

  test("bounds quality-mode output by the remaining context and strips the control flags", async () => {
    const result = await Effect.runPromise(
      LLMRequestPrep.prepare({
        user: {
          id: "msg_user-test",
          sessionID: "ses_test",
          role: "user",
          time: { created: Date.now() },
          agent: "build",
          model: { providerID: "spotco-colab", modelID: "model" },
        } as any,
        sessionID: "ses_test",
        model: {
          ...model("spotco-colab", {
            temperature: 1,
            spotco_bound_output: true,
            spotco_context_headroom: 4096,
          }),
          limit: { context: 131072, output: 16384 },
        },
        agent: { name: "build", mode: "primary", options: {}, permission: [] } as any,
        system: ["system"],
        messages: [{ role: "user", content: "x".repeat(480_000) }],
        tools: {},
        provider: { id: "spotco-colab", options: {} } as any,
        auth: undefined,
        plugin,
        flags: { outputTokenMax: 32000, client: "test" } as any,
        isWorkflow: false,
      }),
    )
    expect(result.params.maxOutputTokens).toBeLessThan(16384)
    expect(result.params.maxOutputTokens).toBeGreaterThan(1)
    expect(result.params.options.spotco_bound_output).toBeUndefined()
    expect(result.params.options.spotco_context_headroom).toBeUndefined()
    expect(result.params.temperature).toBe(1)
  })

  test("drops camelCase reasoning effort when compaction disables thinking but keeps preserve_thinking", async () => {
    const result = await Effect.runPromise(
      LLMRequestPrep.prepare({
        user: {
          id: "msg_user-test",
          sessionID: "ses_test",
          role: "user",
          time: { created: Date.now() },
          agent: "compaction",
          model: { providerID: "spotco-colab", modelID: "model" },
        } as any,
        sessionID: "ses_test",
        model: model("spotco-colab", {
          temperature: 1,
          reasoningEffort: "high",
          chat_template_kwargs: { preserve_thinking: true },
        }),
        agent: {
          name: "compaction",
          mode: "primary",
          options: { chat_template_kwargs: { enable_thinking: false } },
          permission: [],
        } as any,
        system: [],
        messages: [{ role: "user", content: "Summarize" }],
        tools: {},
        provider: { id: "spotco-colab", options: {} } as any,
        auth: undefined,
        plugin,
        flags: { outputTokenMax: 32000, client: "test" } as any,
        isWorkflow: false,
      }),
    )
    expect(result.params.options.chat_template_kwargs.enable_thinking).toBe(false)
    expect(result.params.options.chat_template_kwargs.preserve_thinking).toBe(true)
    expect(result.params.options.reasoningEffort).toBeUndefined()
    expect(result.params.options.reasoning_effort).toBeUndefined()
    expect(result.params.temperature).toBe(1)
  })

  test("does not invent local top-level sampler defaults for cloud-compatible providers", async () => {
    const result = await prepare("cloud-compatible", { temperature: 0.2, top_k: 4, min_p: 0.1 })
    expect(result.params.temperature).toBeUndefined()
    expect(result.params.topP).toBeUndefined()
    expect(result.params.topK).toBeUndefined()
    expect(result.params.options.top_k).toBe(4)
    expect(result.params.options.min_p).toBe(0.1)
  })
})
