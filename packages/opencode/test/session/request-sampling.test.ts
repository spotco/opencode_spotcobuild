import { describe, expect, test } from "bun:test"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { createGoogleGenerativeAI } from "@ai-sdk/google"
import { Effect } from "effect"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { ProviderTransform } from "../../src/provider/transform"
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
    expect(result.params.options.chat_template_kwargs.reasoning_effort).toBe("off")
    expect(result.params.options.reasoning_effort).toBeUndefined()
    expect(result.params.options.reasoningEffort).toBe("off")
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

  test("bounds quality-mode output by the assembled prompt and strips the control flags", async () => {
    const result = await Effect.runPromise(
      LLMRequestPrep.prepare({
        user: {
          id: "msg_user-test",
          sessionID: "ses_test",
          role: "user",
          time: { created: Date.now() },
          agent: "build",
          model: { providerID: "spotco-colab", modelID: "qwen4-35b-a3b" },
        } as any,
        sessionID: "ses_test",
        model: {
          ...model("spotco-colab", {
            temperature: 1,
            spotco_bound_output: true,
            spotco_context_headroom: 1000,
          }),
          id: "qwen4-35b-a3b",
          limit: { context: 20000, output: 16384 },
        },
        agent: { name: "build", mode: "primary", options: {}, permission: [] } as any,
        system: ["final assembled system"],
        messages: [{ role: "user", content: "x".repeat(30_000) }],
        tools: {
          read: {
            description: "Read a file",
            inputSchema: { jsonSchema: { type: "object", properties: { filePath: { type: "string", description: "p".repeat(3000) } } } },
          } as any,
        },
        provider: { id: "spotco-colab", options: {} } as any,
        auth: undefined,
        plugin,
        flags: { outputTokenMax: 32000, client: "test" } as any,
        isWorkflow: false,
      }),
    )
    expect(result.params.maxOutputTokens).toBeLessThan(16384)
    expect(result.params.maxOutputTokens).toBeGreaterThan(64)
    expect(result.params.options.spotco_bound_output).toBeUndefined()
    expect(result.params.options.spotco_context_headroom).toBeUndefined()
    expect(result.params.temperature).toBe(1)
  })

  test("fails instead of requesting one output token when the assembled prompt does not fit", async () => {
    let failed: unknown
    try {
      await Effect.runPromise(
        LLMRequestPrep.prepare({
          user: {
            id: "msg_user-test",
            sessionID: "ses_test",
            role: "user",
            time: { created: Date.now() },
            agent: "build",
            model: { providerID: "spotco-colab", modelID: "qwen4-35b-a3b" },
          } as any,
          sessionID: "ses_test",
          model: {
            ...model("spotco-colab", { spotco_bound_output: true, spotco_context_headroom: 4096 }),
            id: "qwen4-35b-a3b",
            limit: { context: 8192, output: 16384 },
          },
          agent: { name: "build", mode: "primary", options: {}, permission: [] } as any,
          system: ["system"],
          messages: [{ role: "user", content: "x".repeat(40_000) }],
          tools: {},
          provider: { id: "spotco-colab", options: {} } as any,
          auth: undefined,
          plugin,
          flags: { outputTokenMax: 32000, client: "test" } as any,
          isWorkflow: false,
        }),
      )
    } catch (error) {
      failed = error
    }
    expect(SessionV1.ContextOverflowError.isInstance(failed)).toBe(true)
  })

  test("sets reasoning effort off when compaction disables thinking and keeps preserve_thinking", async () => {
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
        model: {
          ...model("spotco-colab", {
            temperature: 1,
            reasoningEffort: "high",
            chat_template_kwargs: { preserve_thinking: true },
            spotco_qwen_thinking: true,
          }),
          id: "qwen4-35b-a3b",
          api: { id: "qwen4-35b-a3b", url: "http://127.0.0.1:18101/v1", npm: "@ai-sdk/openai-compatible" },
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
        provider: { id: "spotco-colab", options: {} } as any,
        auth: undefined,
        plugin,
        flags: { outputTokenMax: 32000, client: "test" } as any,
        isWorkflow: false,
      }),
    )
    expect(result.params.options.chat_template_kwargs.enable_thinking).toBe(false)
    expect(result.params.options.chat_template_kwargs.preserve_thinking).toBe(true)
    expect(result.params.options.reasoningEffort).toBe("off")
    expect(result.params.options.reasoning_effort).toBeUndefined()
    expect(result.params.temperature).toBe(1)
  })

  test("does not force reasoning effort off for Gemini or a non-Qwen local model", async () => {
    const agent = {
      name: "compaction",
      mode: "primary",
      options: { chat_template_kwargs: { enable_thinking: false } },
      permission: [],
    } as any
    const gemini = await Effect.runPromise(
      LLMRequestPrep.prepare({
        user: {
          id: "msg_user-test",
          sessionID: "ses_test",
          role: "user",
          time: { created: Date.now() },
          agent: "compaction",
          model: { providerID: "google", modelID: "gemini-2.5-pro" },
        } as any,
        sessionID: "ses_test",
        model: {
          ...model("google", { reasoningEffort: "high" }),
          id: "gemini-2.5-pro",
          api: { id: "gemini-2.5-pro", url: "https://generativelanguage.googleapis.com/v1beta", npm: "@ai-sdk/google" },
          name: "Gemini 2.5 Pro",
        },
        agent,
        system: [],
        messages: [{ role: "user", content: "Summarize" }],
        tools: {},
        provider: { id: "google", options: {} } as any,
        auth: undefined,
        plugin,
        flags: { outputTokenMax: 32000, client: "test" } as any,
        isWorkflow: false,
      }),
    )
    expect(gemini.params.options.reasoningEffort).toBe("high")
    const local = await Effect.runPromise(
      LLMRequestPrep.prepare({
        user: {
          id: "msg_user-test",
          sessionID: "ses_test",
          role: "user",
          time: { created: Date.now() },
          agent: "compaction",
          model: { providerID: "hy4-local", modelID: "hy4" },
        } as any,
        sessionID: "ses_test",
        model: {
          ...model("hy4-local", { reasoning_effort: "high" }),
          id: "hy4",
          name: "Hy4",
        },
        agent,
        system: [],
        messages: [{ role: "user", content: "Summarize" }],
        tools: {},
        provider: { id: "hy4-local", options: {} } as any,
        auth: undefined,
        plugin,
        flags: { outputTokenMax: 32000, client: "test" } as any,
        isWorkflow: false,
      }),
    )
    expect(local.params.options.reasoningEffort).not.toBe("off")
    expect(local.params.options.reasoning_effort).toBe("high")
  })

  test("serializes Qwen thinking-off and leaves Gemini's request body unchanged", async () => {
    const prepared = await Effect.runPromise(
      LLMRequestPrep.prepare({
        user: {
          id: "msg_user-test",
          sessionID: "ses_test",
          role: "user",
          time: { created: Date.now() },
          agent: "compaction",
          model: { providerID: "spotco-colab", modelID: "qwen4-35b-a3b" },
        } as any,
        sessionID: "ses_test",
        model: {
          ...model("spotco-colab", {
            reasoningEffort: "high",
            chat_template_kwargs: { preserve_thinking: true },
            spotco_qwen_thinking: true,
          }),
          id: "qwen4-35b-a3b",
          api: { id: "qwen4-35b-a3b", url: "http://127.0.0.1:18101/v1", npm: "@ai-sdk/openai-compatible" },
        },
        agent: {
          name: "compaction",
          mode: "primary",
          options: { chat_template_kwargs: { enable_thinking: false, preserve_thinking: true } },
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
    const qwenModel = {
      ...model("spotco-colab", prepared.params.options),
      id: "qwen4-35b-a3b",
      api: { id: "qwen4-35b-a3b", url: "http://127.0.0.1:18101/v1", npm: "@ai-sdk/openai-compatible" },
    }
    let qwenBody: any
    const qwen = createOpenAICompatible({
      name: "spotco-colab",
      baseURL: "http://127.0.0.1:18101/v1",
      fetch: (async (_url: URL | RequestInfo, init?: RequestInit) => {
        qwenBody = JSON.parse(String(init?.body))
        return new Response(
          JSON.stringify({
            id: "chatcmpl",
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }) as typeof fetch,
    })
    await qwen.languageModel("qwen4-35b-a3b").doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "Summarize" }] }],
      providerOptions: ProviderTransform.providerOptions(qwenModel, prepared.params.options),
    } as any)
    expect(qwenBody.reasoning_effort).toBe("off")
    expect(qwenBody.chat_template_kwargs.enable_thinking).toBe(false)
    expect(qwenBody.chat_template_kwargs.preserve_thinking).toBe(true)
    expect(qwenBody.chat_template_kwargs.reasoning_effort).toBe("off")
    expect(qwenBody.spotco_qwen_thinking).toBeUndefined()

    const geminiPrepared = await Effect.runPromise(
      LLMRequestPrep.prepare({
        user: {
          id: "msg_user-test",
          sessionID: "ses_test",
          role: "user",
          time: { created: Date.now() },
          agent: "compaction",
          model: { providerID: "google", modelID: "gemini-2.5-pro" },
        } as any,
        sessionID: "ses_test",
        model: {
          ...model("google", { reasoningEffort: "high", thinkingConfig: { includeThoughts: true } }),
          id: "gemini-2.5-pro",
          api: { id: "gemini-2.5-pro", url: "https://generativelanguage.googleapis.com", npm: "@ai-sdk/google" },
          name: "Gemini 2.5 Pro",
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
        provider: { id: "google", options: {} } as any,
        auth: undefined,
        plugin,
        flags: { outputTokenMax: 32000, client: "test" } as any,
        isWorkflow: false,
      }),
    )
    const geminiModel = {
      ...model("google", geminiPrepared.params.options),
      id: "gemini-2.5-pro",
      api: { id: "gemini-2.5-pro", url: "https://generativelanguage.googleapis.com", npm: "@ai-sdk/google" },
      name: "Gemini 2.5 Pro",
    }
    let geminiBody: any
    const google = createGoogleGenerativeAI({
      apiKey: "test",
      fetch: (async (_url: URL | RequestInfo, init?: RequestInit) => {
        geminiBody = JSON.parse(String(init?.body))
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }) as typeof fetch,
    })
    try {
      await google.languageModel("gemini-2.5-pro").doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "Summarize" }] }],
        providerOptions: ProviderTransform.providerOptions(geminiModel, geminiPrepared.params.options),
      } as any)
    } catch {
      // The captured body is the assertion. Response parsing is not.
    }
    expect(geminiBody.generationConfig.thinkingConfig).toEqual({ includeThoughts: true })
    expect(JSON.stringify(geminiBody)).not.toContain("reasoning_effort")
    expect(JSON.stringify(geminiBody)).not.toContain('"off"')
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
