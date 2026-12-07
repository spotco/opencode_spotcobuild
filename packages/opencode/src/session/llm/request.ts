import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import type { Auth } from "@/auth"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import type { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceState } from "@/effect/instance-state"
import { Permission } from "@/permission"
import type { Agent } from "@/agent/agent"
import type { MessageV2 } from "../message-v2"
import type { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { SystemPrompt } from "../system"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { Effect, Record } from "effect"
import { jsonSchema, tool as aiTool, type ModelMessage, type Tool } from "ai"
import type { Plugin } from "@/plugin"
import { mergeDeep } from "remeda"
import { boundOutputTokens, estimateAssembledPromptTokens } from "../small-model-behavior"
import { spotcoCapabilityMarker } from "./spotco-capabilities"

const USER_AGENT = `opencode/${InstallationVersion}`
const RUNTIME_SYSTEM_MARKER = "{{SPOTCOBUILD_RUNTIME_SYSTEM}}"

type PrepareInput = {
  readonly user: SessionV1.User
  readonly sessionID: string
  readonly parentSessionID?: string
  readonly model: Provider.Model
  readonly agent: Agent.Info
  readonly permission?: PermissionV1.Ruleset
  readonly system: string[]
  readonly messages: ModelMessage[]
  readonly small?: boolean
  readonly tools: Record<string, Tool>
  readonly provider: Provider.Info
  readonly auth: Auth.Info | undefined
  readonly plugin: Plugin.Interface
  readonly flags: RuntimeFlags.Info
  readonly isWorkflow: boolean
  readonly maxOutputTokens?: number
}

export type Prepared = {
  readonly system: string[]
  readonly messages: ModelMessage[]
  readonly tools: Record<string, Tool>
  readonly params: {
    readonly temperature?: number
    readonly topP?: number
    readonly topK?: number
    readonly presencePenalty?: number
    readonly maxOutputTokens?: number
    readonly options: Record<string, any>
  }
  readonly messageTransformOptions: Record<string, any>
  readonly headers: Record<string, string>
}

const mergeOptions = (target: Record<string, any>, source: Record<string, any> | undefined): Record<string, any> =>
  mergeDeep(target, source ?? {}) as Record<string, any>

const explicitThinkingDisabled = (source: Record<string, any> | undefined) => {
  if (!source) return false
  const kwargs = source.chat_template_kwargs
  const args = source.chat_template_args
  return (
    source.enable_thinking === false ||
    (kwargs && typeof kwargs === "object" && kwargs.enable_thinking === false) ||
    (args && typeof args === "object" && args.enable_thinking === false)
  )
}

// Qwen4's Jinja template rejects enable_thinking=false unless reasoning_effort
// is off, and a llama-server default fills the field when the request omits it.
// Other providers, including Gemini and non-Qwen local models, do not get that
// explicit value. The marker reference keeps the capability string in the binary.
const qwenThinkingCompatible = (model: Provider.Model, options: Record<string, any>) => {
  if (spotcoCapabilityMarker().length < 10) return false
  if (options.spotco_qwen_thinking === true) return true
  const haystack = [model.id, model.api?.id, model.providerID, model.name].filter(Boolean).join(" ").toLowerCase()
  return haystack.includes("qwen")
}

const alignQwenThinkingOff = (options: Record<string, any>) => {
  delete options.reasoning_effort
  options.reasoningEffort = "off"
  const current = options.chat_template_kwargs
  const kwargs = { ...(current && typeof current === "object" ? current : {}) }
  kwargs.enable_thinking = false
  kwargs.reasoning_effort = "off"
  options.chat_template_kwargs = kwargs
}

export const prepare = Effect.fn("LLMRequestPrep.prepare")(function* (input: PrepareInput) {
  const isOpenaiOauth = input.provider.id === "openai" && input.auth?.type === "oauth"
  const runtimeSystem = [...input.system, ...(input.user.system ? [input.user.system] : [])].filter((x) => x).join("\n")
  const prompt = input.agent.prompt
    ? input.agent.prompt.includes(RUNTIME_SYSTEM_MARKER)
      ? input.agent.prompt.replace(RUNTIME_SYSTEM_MARKER, () => runtimeSystem)
      : [input.agent.prompt, runtimeSystem].filter((x) => x).join("\n")
    : [...SystemPrompt.provider(input.model), runtimeSystem].filter((x) => x).join("\n")
  const system = [prompt]

  const header = system[0]
  yield* input.plugin.trigger(
    "experimental.chat.system.transform",
    { sessionID: input.sessionID, model: input.model },
    { system },
  )
  if (system.length > 2 && system[0] === header) {
    const rest = system.slice(1)
    system.length = 0
    system.push(header, rest.join("\n"))
  }

  const variant =
    !input.small && input.model.variants && input.user.model.variant
      ? input.model.variants[input.user.model.variant]
      : {}
  const base = input.small
    ? ProviderTransform.smallOptions(input.model)
    : ProviderTransform.options({
        model: input.model,
        sessionID: input.sessionID,
        providerOptions: input.provider.options,
      })
  const options = mergeOptions(mergeOptions(mergeOptions(base, input.model.options), input.agent.options), variant)
  // The OpenAI-compatible SDK maps camelCase reasoningEffort onto the body field
  // and then overwrites a snake_case reasoning_effort key with that value.
  // Copy the snake_case profile setting before any deletion so it survives.
  const explicitLocalLlama =
    input.model.api.npm === "@ai-sdk/openai-compatible" &&
    (input.model.providerID.endsWith("-local") || input.model.providerID === "spotco-colab")
  if (explicitLocalLlama && options.reasoningEffort == null && typeof options.reasoning_effort === "string") {
    options.reasoningEffort = options.reasoning_effort
  }
  // Precedence is model, then agent, then variant. A variant that does not
  // itself disable thinking still inherits the agent's disable through the
  // merged kwargs. Only Qwen-compatible models then force effort off, including
  // when a higher layer left a contradictory high effort beside enable_thinking=false.
  const agentDisablesThinking = explicitThinkingDisabled(input.agent.options) && !explicitThinkingDisabled(variant)
  if (qwenThinkingCompatible(input.model, options) && (explicitThinkingDisabled(options) || agentDisablesThinking)) {
    alignQwenThinkingOff(options)
  }
  delete options.spotco_qwen_thinking
  // Local OpenAI-compatible servers accept llama.cpp sampler fields both as
  // top-level chat-completions parameters and as provider-specific options.
  // Keep cloud-provider transforms untouched, but make the local profile's
  // intended recipe explicit in the request object so it is observable and
  // cannot be silently lost between config generation and the SDK call.
  const isLocalSampling = explicitLocalLlama
  const localSampling = isLocalSampling
    ? {
        temperature: numberOption(options, "temperature"),
        topP: numberOption(options, "top_p", "topP"),
        topK: numberOption(options, "top_k", "topK"),
        presencePenalty: numberOption(options, "presence_penalty", "presencePenalty"),
      }
    : undefined
  if (
    input.model.api.npm === "@ai-sdk/azure" &&
    (input.provider.options.useCompletionUrls || input.model.options.useCompletionUrls || options.useCompletionUrls)
  ) {
    delete options.reasoningSummary
    delete options.include
  }
  if (isOpenaiOauth) options.instructions = system.join("\n")

  const messages =
    isOpenaiOauth || input.isWorkflow
      ? input.messages
      : [
          ...system.map(
            (x): ModelMessage => ({
              role: "system",
              content: x,
            }),
          ),
          ...input.messages,
        ]

  const providerMax = ProviderTransform.maxOutputTokens(input.model, input.flags.outputTokenMax)
  let seedMaxOutputTokens =
    input.maxOutputTokens === undefined
      ? providerMax
      : providerMax === undefined || providerMax === null
        ? input.maxOutputTokens
        : Math.min(input.maxOutputTokens, providerMax)
  let outputBound: number | undefined
  if (options.spotco_bound_output === true && input.model.limit.context > 0) {
    delete options.spotco_bound_output
    const headroom = numberOption(options, "spotco_context_headroom") ?? 4096
    delete options.spotco_context_headroom
    const promptTokens = estimateAssembledPromptTokens({
      messages,
      tools: input.tools,
    })
    outputBound = boundOutputTokens({
      context: input.model.limit.context,
      outputCeiling: seedMaxOutputTokens ?? input.model.limit.output,
      promptTokens,
      headroom,
    })
    if (outputBound < 1) {
      return yield* Effect.fail(
        new SessionV1.ContextOverflowError({
          message:
            "Assembled prompt leaves no useful output budget inside the model context. Compact the session instead of requesting a one-token completion.",
        }),
      )
    }
    seedMaxOutputTokens =
      seedMaxOutputTokens === undefined ? outputBound : Math.min(seedMaxOutputTokens, outputBound)
  } else {
    delete options.spotco_bound_output
    delete options.spotco_context_headroom
  }

  const params = yield* input.plugin.trigger(
    "chat.params",
    {
      sessionID: input.sessionID,
      agent: input.agent.name,
      model: input.model,
      provider: input.provider,
      message: input.user,
    },
    {
      temperature: isLocalSampling
        ? (input.agent.temperature ?? localSampling?.temperature)
        : input.model.capabilities.temperature
          ? (input.agent.temperature ?? ProviderTransform.temperature(input.model))
          : undefined,
      topP: input.agent.topP ?? localSampling?.topP ?? ProviderTransform.topP(input.model),
      topK: localSampling?.topK ?? ProviderTransform.topK(input.model),
      presencePenalty: localSampling?.presencePenalty,
      maxOutputTokens: seedMaxOutputTokens,
      options,
    },
  )

  // summary_max_tokens / explicit maxOutputTokens is a hard ceiling — plugins must not raise it.
  if (input.maxOutputTokens !== undefined) {
    let clamped = Math.min(params.maxOutputTokens ?? input.maxOutputTokens, input.maxOutputTokens)
    if (providerMax !== undefined && providerMax !== null) {
      clamped = Math.min(clamped, providerMax)
    }
    ;(params as { maxOutputTokens?: number }).maxOutputTokens = clamped
  }
  if (outputBound !== undefined) {
    ;(params as { maxOutputTokens?: number }).maxOutputTokens = Math.min(
      params.maxOutputTokens ?? outputBound,
      outputBound,
    )
  }

  const { headers } = yield* input.plugin.trigger(
    "chat.headers",
    {
      sessionID: input.sessionID,
      agent: input.agent.name,
      model: input.model,
      provider: input.provider,
      message: input.user,
    },
    {
      headers: {},
    },
  )

  const tools = resolveTools(input)
  // Codex parity: OpenAI Responses-family providers hardcode `strict: false`
  // on every function tool so MCP-sourced and dynamic schemas that don't
  // satisfy OpenAI's structured-outputs constraints still register.
  if (
    input.model.api.npm === "@ai-sdk/openai" ||
    input.model.api.npm === "@ai-sdk/azure" ||
    input.model.api.npm === "@ai-sdk/amazon-bedrock/mantle"
  ) {
    for (const key of Object.keys(tools)) tools[key] = { ...tools[key], strict: false }
  }
  if (
    input.model.providerID.includes("github-copilot") &&
    Object.keys(tools).length === 0 &&
    hasToolCalls(input.messages)
  ) {
    // Copilot needs a tools field when replaying prior tool calls, even if no tools are currently enabled.
    tools["_noop"] = aiTool({
      description: "Do not call this tool. It exists only for API compatibility and must never be invoked.",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          reason: { type: "string", description: "Unused" },
        },
      }),
      execute: async () => ({ output: "", title: "", metadata: {} }),
    })
  }

  const opencodeProjectID = input.model.providerID.startsWith("opencode")
    ? (yield* InstanceState.context).project.id
    : undefined

  return {
    system,
    messages,
    tools: Object.fromEntries(Object.entries(tools).toSorted(([a], [b]) => a.localeCompare(b))),
    params,
    messageTransformOptions: options,
    headers: {
      ...(input.model.providerID.startsWith("opencode")
        ? {
            ...(opencodeProjectID ? { "x-opencode-project": opencodeProjectID } : {}),
            "x-opencode-session": input.sessionID,
            "x-opencode-request": input.user.id,
            "x-opencode-client": input.flags.client,
            "User-Agent": USER_AGENT,
          }
        : {
            "x-session-affinity": input.sessionID,
            "X-Session-Id": input.sessionID,
            "User-Agent": USER_AGENT,
          }),
      ...(input.parentSessionID ? { "x-parent-session-id": input.parentSessionID } : {}),
      ...input.model.headers,
      ...headers,
    },
  }
})

function resolveTools(input: Pick<PrepareInput, "tools" | "agent" | "permission" | "user">) {
  const disabled = Permission.disabled(
    Object.keys(input.tools),
    Permission.merge(input.agent.permission, input.permission ?? []),
  )
  return Record.filter(input.tools, (_, k) => input.user.tools?.[k] !== false && !disabled.has(k))
}

function numberOption(options: Record<string, any>, ...keys: string[]) {
  for (const key of keys) {
    const value = options[key]
    if (typeof value === "number" && Number.isFinite(value)) return value
  }
  return undefined
}

export function hasToolCalls(messages: ModelMessage[]): boolean {
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue
    for (const part of msg.content) {
      if (part.type === "tool-call" || part.type === "tool-result") return true
    }
  }
  return false
}

export * as LLMRequestPrep from "./request"
