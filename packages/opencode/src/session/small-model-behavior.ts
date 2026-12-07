export const ACTION_WATCHDOG_MARKER = "[SpotcoBuild action watchdog]"
export const VERIFICATION_MARKER = "[SpotcoBuild post-edit verification]"

export type ActionWatchdogDecisionInput = {
  enabled: boolean
  finish: string | undefined
  hasAction: boolean
  forcedContinuations: number
  maxForcedContinuations: number
  hasError: boolean
  aborted: boolean
}

export const OUTPUT_EXHAUSTION_RECOVERIES = 1

export function outputExhaustionDecision(input: {
  finish: string | undefined
  recoveries: number
  hasError: boolean
  hasToolCalls: boolean
}) {
  if (input.finish !== "length" || input.hasError || input.hasToolCalls) return "continue" as const
  if (input.recoveries < OUTPUT_EXHAUSTION_RECOVERIES) return "recover" as const
  return "fail" as const
}

// Client-side size estimate used only to keep max_tokens inside the context.
// This process does not have the model's tokenizer. Four characters per token
// is the loose text estimate. Assembled JSON and tool schemas use three
// characters per token so the ceiling shrinks before a server rejection.
export const MIN_USEFUL_OUTPUT_TOKENS = 64

export function estimateTextTokens(text: string) {
  if (!text) return 0
  return Math.ceil(text.length / 4)
}

export function estimateAssembledPromptTokens(input: {
  messages: unknown
  tools: Record<string, { description?: string; inputSchema?: unknown }>
}) {
  let messageChars = 0
  try {
    messageChars = JSON.stringify(input.messages).length
  } catch {
    messageChars = 4096
  }
  let toolChars = 0
  for (const [name, tool] of Object.entries(input.tools ?? {})) {
    toolChars += name.length + (tool?.description?.length ?? 0)
    try {
      toolChars += JSON.stringify(tool?.inputSchema ?? {}).length
    } catch {
      toolChars += 512
    }
  }
  return Math.ceil(messageChars / 3) + Math.ceil(toolChars / 3)
}

export function boundOutputTokens(input: {
  context: number
  outputCeiling: number
  promptTokens: number
  headroom: number
}) {
  const ceiling = Math.max(1, Math.floor(input.outputCeiling))
  if (!Number.isFinite(input.context) || input.context <= 0) return ceiling
  const room =
    Math.floor(input.context) - Math.max(0, Math.floor(input.promptTokens)) - Math.max(0, Math.floor(input.headroom))
  if (room < MIN_USEFUL_OUTPUT_TOKENS) return 0
  return Math.min(ceiling, room)
}

export function shouldTriggerActionWatchdog(input: ActionWatchdogDecisionInput) {
  return (
    input.enabled &&
    input.finish === "length" &&
    !input.hasAction &&
    !input.hasError &&
    !input.aborted &&
    input.forcedContinuations < input.maxForcedContinuations
  )
}

export type VerificationDecisionInput = {
  enabled: boolean
  filesChanged: boolean
  triggered: boolean
  passes: number
  maxPasses: number
  hasError: boolean
  aborted: boolean
}

export function shouldTriggerPostEditVerification(input: VerificationDecisionInput) {
  return (
    input.enabled &&
    input.filesChanged &&
    !input.triggered &&
    input.passes < input.maxPasses &&
    !input.hasError &&
    !input.aborted
  )
}

export function shouldStopPostEditVerificationTurn(input: {
  finish: string | undefined
  turns: number
  maxTurns: number
}) {
  return input.finish === "tool-calls" && input.turns >= input.maxTurns
}

export function compactOriginalUserText(text: string, max = 12_000) {
  const normalized = text.trim()
  return normalized.length <= max ? normalized : `${normalized.slice(0, max)}\n[original request truncated]`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function isInspectionToolName(toolName: string) {
  const name = toolName.toLowerCase()
  const localName = (() => {
    const dot = name.lastIndexOf(".")
    const candidate = dot >= 0 ? name.slice(dot + 1) : name
    const underscorePrefix = candidate.match(/^[^_]+_(?=(?:get_|list_|read_|search_|inspect_|snapshot))/)
    return underscorePrefix ? candidate.slice(underscorePrefix[0].length) : candidate
  })()
  const markers = [
    "read",
    "read_file",
    "cat",
    "grep",
    "glob",
    "find",
    "ls",
    "dir",
    "list",
    "get_page",
    "get_pages",
    "snapshot",
    "inspect",
    "search",
    "stat",
    "status",
    "diff",
    "log",
    "pwd",
  ]
  const matchesMarker = (candidate: string) =>
    markers.some((marker) => candidate === marker || candidate.startsWith(`${marker}_`))
  const readOnlyVerb = /^(?:get_|list_|read_|search_|inspect_|snapshot)/
  return matchesMarker(localName) || readOnlyVerb.test(localName)
}

function isShellProgressCommand(toolInput: unknown) {
  if (!isRecord(toolInput) || typeof toolInput.command !== "string") return false
  const command = toolInput.command
  if (/\b(cat|type|get-content|rg|grep|find|ls|dir|pwd|git\s+(status|diff|log|show))\b/i.test(command)) return false
  return /\b(test|check|verify|build|compile|write|edit|patch|apply|touch|mkdir|mv|cp|rm|set-content|add-content)\b/i.test(
    command,
  )
}

export function isMcpToolName(toolName: string) {
  const name = toolName.toLowerCase()
  return name.includes("__") || name.startsWith("mcp") || name.includes("brave-devtools")
}

export function isProgressAction(toolName: string, toolInput?: unknown) {
  const name = toolName.toLowerCase()
  if (name === "edit" || name === "write" || name === "write_file" || name.includes("apply_patch")) return true
  if (
    name === "bash" ||
    name === "shell" ||
    name === "powershell" ||
    name === "pwsh" ||
    name === "cmd" ||
    name === "terminal"
  ) {
    return isShellProgressCommand(toolInput)
  }
  if (isMcpToolName(name)) return !isInspectionToolName(name)
  return false
}

export function codeModeMcpToolNames(metadata: unknown) {
  return codeModeMcpToolCalls(metadata)
    .filter((call) => call.status === "completed")
    .map((call) => call.tool)
}

export function codeModeMcpToolCalls(metadata: unknown) {
  if (!isRecord(metadata) || !Array.isArray(metadata.toolCalls)) return []
  return metadata.toolCalls.flatMap((call) => {
    if (!isRecord(call) || typeof call.tool !== "string") return []
    const status = call.status
    if (status !== "running" && status !== "completed" && status !== "error") return []
    return [{ tool: call.tool, status, input: call.input }]
  })
}

export function compactVerificationDiff(text: string, max = 16_000) {
  const normalized = text.trim()
  return normalized.length <= max ? normalized : `${normalized.slice(0, max)}\n[current diff truncated]`
}

export function verificationMessageWindow<T extends { info: { id: string } }>(
  messages: readonly T[],
  startMessageID: string | undefined,
) {
  if (!startMessageID) return undefined
  const start = messages.findIndex((message) => message.info.id === startMessageID)
  return start < 0 ? undefined : messages.slice(start)
}
