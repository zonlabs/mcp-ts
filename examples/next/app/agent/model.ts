import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import {
  wrapLanguageModel,
  extractReasoningMiddleware,
  type LanguageModel,
} from "ai";
import { isInputRequiredResult } from "@mcp-ts/client";

const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const AUTO_MODEL = "openrouter/auto";

export function getModelConfig(): LanguageModel {
  const provider = createOpenRouter({
    apiKey: process.env.OPENROUTER_API_KEY?.trim(),
    baseURL: process.env.OPENROUTER_BASE_URL?.trim() || DEFAULT_OPENROUTER_BASE_URL,
  });
  const modelId = process.env.OPENROUTER_MODEL?.trim() || AUTO_MODEL;

  return wrapLanguageModel({
    model: provider.chat(modelId),
    middleware: extractReasoningMiddleware({ tagName: "think" }),
  });
}

/**
 * Stop condition helper that pauses `ToolLoopAgent` as soon as a tool step
 * returns a 2026-07-28 `input_required` elicitation result.
 */
export function hasInputRequiredToolResult({
  steps,
}: {
  steps: ReadonlyArray<{ toolResults?: ReadonlyArray<{ output: unknown }> }>;
}): boolean {
  const lastStep = steps[steps.length - 1];
  return Boolean(
    lastStep?.toolResults?.some((tr) => isInputRequiredResult(tr.output)),
  );
}
