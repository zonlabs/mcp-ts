import { createDeepSeek } from "@ai-sdk/deepseek";

const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_OPENROUTER_MODEL = "deepseek/deepseek-chat";
const DEFAULT_DEEPSEEK_MODEL = "deepseek-chat";

/**
 * Resolves the chat language model for `examples/next` agents.
 *
 * Uses OpenRouter when `OPENROUTER_API_KEY` is set (customizable via
 * `OPENROUTER_MODEL` and `OPENROUTER_BASE_URL`), falling back to direct
 * DeepSeek (`DEEPSEEK_API_KEY` / `DEEPSEEK_MODEL`).
 */
export function getAgentModel() {
  const openRouterKey = process.env.OPENROUTER_API_KEY?.trim();
  if (openRouterKey) {
    const provider = createDeepSeek({
      apiKey: openRouterKey,
      baseURL: process.env.OPENROUTER_BASE_URL?.trim() || DEFAULT_OPENROUTER_BASE_URL,
    });
    return provider(process.env.OPENROUTER_MODEL?.trim() || DEFAULT_OPENROUTER_MODEL);
  }

  const deepSeekKey = process.env.DEEPSEEK_API_KEY?.trim();
  const provider = createDeepSeek({
    apiKey: deepSeekKey || "dummy-key",
  });
  return provider(process.env.DEEPSEEK_MODEL?.trim() || DEFAULT_DEEPSEEK_MODEL);
}
