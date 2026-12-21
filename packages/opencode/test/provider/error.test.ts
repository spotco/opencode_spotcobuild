import { describe, expect, test } from "bun:test"
import { ProviderError } from "@/provider/error"

describe("provider stream errors", () => {
  test("retries provider stream errors without a code", () => {
    const messages = [
      "The model is currently at capacity due to high demand. Please try again in a few minutes, or use a higher service tier for priority processing: https://docs.x.ai/developers/advanced-api-usage/priority-processing",
      "The model is temporarily unavailable.",
    ]

    for (const message of messages)
      expect(
        ProviderError.parseStreamError({
          type: "error",
          error: { message },
        }),
      ).toEqual({
        type: "api_error",
        message,
        isRetryable: true,
        responseBody: JSON.stringify({ type: "error", error: { message } }),
      })
  })
})

describe("provider image rejection detection", () => {
  test("parses muse-inference 8-image limit error", () => {
    const responseBody = JSON.stringify({
      error: {
        message: "At most 8 images are supported per conversation. Remove earlier image_url parts to send new ones.",
        type: "invalid_request_error",
        code: "invalid_image",
      },
    })
    expect(
      ProviderError.parseImageRejection({
        message: "At most 8 images are supported per conversation. Remove earlier image_url parts to send new ones.",
        statusCode: 400,
        responseBody,
      }),
    ).toEqual({ kind: "image_limit", maxImages: 8 })

    expect(
      ProviderError.parseImageRejectionFromError({
        name: "APIError",
        data: {
          message: "At most 8 images are supported per conversation. Remove earlier image_url parts to send new ones.",
          statusCode: 400,
          responseBody,
        },
      }),
    ).toEqual({ kind: "image_limit", maxImages: 8 })
  })

  test("parses generic image limit and unsupported image rejections", () => {
    expect(
      ProviderError.parseImageRejection({
        message: "Too many images in request",
        statusCode: 400,
      }),
    ).toEqual({ kind: "image_limit" })

    expect(
      ProviderError.parseImageRejection({
        message: "Bad request",
        statusCode: 400,
        responseBody: JSON.stringify({ error: { code: "invalid_image", message: "corrupt PNG" } }),
      }),
    ).toEqual({ kind: "image_unsupported" })

    expect(
      ProviderError.parseImageRejection({
        message: "This model does not support images",
        statusCode: 400,
      }),
    ).toEqual({ kind: "image_unsupported" })
  })

  test("ignores non-image and server 5xx errors", () => {
    expect(
      ProviderError.parseImageRejection({
        message: "Invalid JSON syntax",
        statusCode: 400,
      }),
    ).toBeUndefined()

    expect(
      ProviderError.parseImageRejection({
        message: "At most 8 images are supported per conversation.",
        statusCode: 500,
      }),
    ).toBeUndefined()
  })
})
