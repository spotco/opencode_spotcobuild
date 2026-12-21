export * as ConfigExperimental from "./experimental"

import { Schema } from "effect"
import { Catalog } from "../catalog"
import { Policy as PolicyV2 } from "../policy"
import { NonNegativeInt } from "../schema"

// Each core domain exports the policy actions it supports. Adding an action to
// this union makes it valid in authored config while keeping Policy generic.
export const PolicyAction = Schema.Union([Catalog.PolicyActions])

export class Policy extends Schema.Class<Policy>("ConfigV2.Experimental.Policy")({
  ...PolicyV2.Info.fields,
  action: PolicyAction,
}) {}

export class Experimental extends Schema.Class<Experimental>("ConfigV2.Experimental")({
  policies: Policy.pipe(Schema.Array, Schema.optional),
  omit_settled_reasoning: Schema.Boolean.pipe(Schema.optional).annotate({
    description:
      "When true, omit finished-turn assistant reasoning from live model replay (default: false). Unfinished/current-turn reasoning is always kept.",
  }),
  max_images_per_request: NonNegativeInt.pipe(Schema.optional).annotate({
    description:
      "Maximum number of image attachments included in a single LLM request (sliding window keeping the most recent images; 0 disables image replay).",
  }),
}) {}
