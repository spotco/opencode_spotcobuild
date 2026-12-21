import { APICallError } from "ai"
import { STATUS_CODES } from "http"
import { iife } from "@/util/iife"
import type { ProviderV2 } from "@opencode-ai/core/provider"
import { isContextOverflow } from "@opencode-ai/llm"

export class HeaderTimeoutError extends Error {
  public override readonly name = "ProviderHeaderTimeoutError"

  constructor(public readonly ms: number) {
    super(`Provider response headers timed out after ${ms}ms`)
  }
}

export class ResponseStreamError extends Error {
  public override readonly name = "ProviderResponseStreamError"

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
  }
}

function isOpenAiErrorRetryable(e: APICallError) {
  const status = e.statusCode
  if (!status) return e.isRetryable
  // openai sometimes returns 404 for models that are actually available
  return status === 404 || e.isRetryable
}

// Providers not reliably handled in this function:
// - z.ai: can accept overflow silently (needs token-count/context-window checks)
function message(providerID: ProviderV2.ID, e: APICallError) {
  return iife(() => {
    const msg = e.message
    if (msg === "") {
      if (e.responseBody) return e.responseBody
      if (e.statusCode) {
        const err = STATUS_CODES[e.statusCode]
        if (err) return err
      }
      return "Unknown error"
    }

    if (!e.responseBody || (e.statusCode && msg !== STATUS_CODES[e.statusCode])) {
      return msg
    }

    try {
      const body = JSON.parse(e.responseBody)
      // try to extract common error message fields
      const errMsg = body.message || body.error || body.error?.message
      if (errMsg && typeof errMsg === "string") {
        return `${msg}: ${errMsg}`
      }
    } catch {}

    // If responseBody is HTML (e.g. from a gateway or proxy error page),
    // provide a human-readable message instead of dumping raw markup
    if (/^\s*<!doctype|^\s*<html/i.test(e.responseBody)) {
      if (e.statusCode === 401) {
        return "Unauthorized: request was blocked by a gateway or proxy. Your authentication token may be missing or expired — try running `opencode auth login <your provider URL>` to re-authenticate."
      }
      if (e.statusCode === 403) {
        return "Forbidden: request was blocked by a gateway or proxy. You may not have permission to access this resource — check your account and provider settings."
      }
      return msg
    }

    return `${msg}: ${e.responseBody}`
  }).trim()
}

function json(input: unknown) {
  if (typeof input === "string") {
    try {
      const result = JSON.parse(input)
      if (result && typeof result === "object") return result
      return undefined
    } catch {
      return undefined
    }
  }
  if (typeof input === "object" && input !== null) {
    return input
  }
  return undefined
}

export type ParsedStreamError =
  | {
      type: "context_overflow"
      message: string
      responseBody: string
    }
  | {
      type: "api_error"
      message: string
      isRetryable: boolean
      responseBody: string
    }

export function parseStreamError(input: unknown): ParsedStreamError | undefined {
  const raw = json(input)
  const body = typeof raw?.message === "string" ? (json(raw.message) ?? raw) : raw
  if (!body) return

  const responseBody = JSON.stringify(body)
  if (body.type !== "error") return

  switch (body?.error?.code) {
    case "context_length_exceeded":
      return {
        type: "context_overflow",
        message: "Input exceeds context window of this model",
        responseBody,
      }
    case "insufficient_quota":
      return {
        type: "api_error",
        message: "Quota exceeded. Check your plan and billing details.",
        isRetryable: false,
        responseBody,
      }
    case "usage_not_included":
      return {
        type: "api_error",
        message: "To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.",
        isRetryable: false,
        responseBody,
      }
    case "invalid_prompt":
      return {
        type: "api_error",
        message: typeof body?.error?.message === "string" ? body?.error?.message : "Invalid prompt.",
        isRetryable: false,
        responseBody,
      }
    case "server_is_overloaded":
    case "server_error":
      return {
        type: "api_error",
        message: typeof body?.error?.message === "string" ? body?.error?.message : "Server error.",
        isRetryable: true,
        responseBody,
      }
  }

  return {
    type: "api_error",
    message: typeof body?.error?.message === "string" ? body.error.message : "Server error.",
    isRetryable: true,
    responseBody,
  }
}

export type ParsedAPICallError =
  | {
      type: "context_overflow"
      message: string
      responseBody?: string
    }
  | {
      type: "api_error"
      message: string
      statusCode?: number
      isRetryable: boolean
      responseHeaders?: Record<string, string>
      responseBody?: string
      metadata?: Record<string, string>
    }

export function parseAPICallError(input: { providerID: ProviderV2.ID; error: APICallError }): ParsedAPICallError {
  const m = message(input.providerID, input.error)
  const body = json(input.error.responseBody)
  if (isContextOverflow(m) || input.error.statusCode === 413 || body?.error?.code === "context_length_exceeded") {
    return {
      type: "context_overflow",
      message: m,
      responseBody: input.error.responseBody,
    }
  }

  const metadata = input.error.url ? { url: input.error.url } : undefined
  return {
    type: "api_error",
    message: m,
    statusCode: input.error.statusCode,
    isRetryable: input.providerID.startsWith("openai") ? isOpenAiErrorRetryable(input.error) : input.error.isRetryable,
    responseHeaders: input.error.responseHeaders,
    responseBody: input.error.responseBody,
    metadata,
  }
}

export type ImageErrorKind = "image_limit" | "image_unsupported"

export type ImageRejection = {
  kind: ImageErrorKind
  maxImages?: number
}

const IMAGE_LIMIT_PATTERNS = [
  /\bat most\s+(\d+)\s+images?\b/i,
  /\b(?:maximum|max)(?:imum)?\s+(?:of\s+)?(\d+)\s+images?\b/i,
  /\b(?:exceed(?:s|ed)?|more than|up to|limit(?:ed)? to|supports?(?:\s+at\s+most)?)\s+(\d+)\s+images?\b/i,
]

const IMAGE_LIMIT_GENERIC_PATTERN = /\btoo many images?\b|\bimage(?:_url)?\s+limit\b/i

const IMAGE_UNSUPPORTED_CODES = new Set([
  "invalid_image",
  "invalid_image_url",
  "image_parse_error",
  "unsupported_image",
  "unsupported_image_format",
])

const IMAGE_UNSUPPORTED_PATTERNS = [
  /\bimage_url\b.*(?:not supported|unsupported|invalid|limit|remove)/i,
  /(?:does not support|doesn't support|not supported|cannot process|unable to process|failed to (?:decode|load|process)|unsupported).*\bimages?\b/i,
  /\bimages?\b.*(?:not supported|unsupported|too large|disabled)/i,
  /\b(?:multimodal|vision)\b.*(?:not supported|unsupported|disabled)/i,
]

export function parseImageRejection(input: {
  message?: string
  statusCode?: number
  responseBody?: string
}): ImageRejection | undefined {
  if (input.statusCode !== undefined && ![400, 413, 415, 422].includes(input.statusCode)) {
    return undefined
  }
  const body = json(input.responseBody)
  const code = typeof body?.error?.code === "string" ? body.error.code.toLowerCase() : ""
  const combined = [
    input.message ?? "",
    typeof body?.error?.message === "string" ? body.error.message : "",
    typeof body?.message === "string" ? body.message : "",
  ]
    .filter(Boolean)
    .join(" ")

  for (const pattern of IMAGE_LIMIT_PATTERNS) {
    const match = combined.match(pattern)
    if (match) {
      const parsed = Number.parseInt(match[1], 10)
      if (Number.isFinite(parsed) && parsed >= 0) {
        return {
          kind: parsed === 0 ? "image_unsupported" : "image_limit",
          maxImages: parsed,
        }
      }
    }
  }

  if (IMAGE_LIMIT_GENERIC_PATTERN.test(combined)) {
    return { kind: "image_limit" }
  }

  if (IMAGE_UNSUPPORTED_CODES.has(code) || IMAGE_UNSUPPORTED_PATTERNS.some((pattern) => pattern.test(combined))) {
    return { kind: "image_unsupported" }
  }

  return undefined
}

export function parseImageRejectionFromError(error: unknown): ImageRejection | undefined {
  if (!error || typeof error !== "object") return undefined
  const err = error as {
    name?: unknown
    data?: { message?: unknown; statusCode?: unknown; responseBody?: unknown }
  }
  if (err.name !== "APIError" || !err.data || typeof err.data !== "object") return undefined
  return parseImageRejection({
    message: typeof err.data.message === "string" ? err.data.message : undefined,
    statusCode: typeof err.data.statusCode === "number" ? err.data.statusCode : undefined,
    responseBody: typeof err.data.responseBody === "string" ? err.data.responseBody : undefined,
  })
}

export * as ProviderError from "./error"
