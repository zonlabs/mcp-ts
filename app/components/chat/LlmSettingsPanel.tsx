'use client';

import { useState, useEffect, useCallback, useRef } from "react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Eye, EyeOff, ExternalLink, CheckCircle2, AlertCircle, Loader2, ShieldCheck } from "lucide-react";
import { ModelSelector } from "@/components/chat/ModelSelector";
import { DEFAULT_LLM_CONFIG, LlmConfig, normalizeLlmConfig, readLlmConfigFromStorage, writeLlmConfigToStorage } from "@/components/chat/llmConfig";
import { useI18n } from "@/lib/web-i18n";
import type { VerifyKeyResult } from "@/app/api/llm/verify/route";

function formatUsd(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `$${value.toFixed(value > 0 && value < 0.01 ? 4 : 2)}`;
}

export function LlmSettingsPanel() {
  const { t } = useI18n();
  const [config, setConfig] = useState<LlmConfig>(DEFAULT_LLM_CONFIG);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState<VerifyKeyResult | null>(null);
  const lastVerifiedKeyRef = useRef<string>("");

  useEffect(() => {
    setConfig(readLlmConfigFromStorage());
    setHasLoaded(true);
  }, []);

  useEffect(() => {
    if (!hasLoaded) return;
    writeLlmConfigToStorage(config);
  }, [config, hasLoaded]);

  const verifyApiKey = useCallback(async (rawKey: string) => {
    const key = rawKey.trim();
    if (!key) {
      setVerifyResult(null);
      lastVerifiedKeyRef.current = "";
      return;
    }

    setVerifying(true);
    try {
      const res = await fetch("/api/llm/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: key }),
      });
      const data = (await res.json().catch(() => null)) as VerifyKeyResult | null;
      lastVerifiedKeyRef.current = key;
      if (!data) {
        setVerifyResult({ valid: false, error: "Unexpected response from server" });
        return;
      }
      setVerifyResult(data);
    } catch {
      setVerifyResult({ valid: false, error: "Network error while verifying key" });
    } finally {
      setVerifying(false);
    }
  }, []);

  // Auto-verify saved or newly pasted OpenRouter keys (debounced)
  useEffect(() => {
    if (!hasLoaded) return;
    const key = (config.apiKey || "").trim();
    if (!key) {
      setVerifyResult(null);
      lastVerifiedKeyRef.current = "";
      return;
    }
    if (key === lastVerifiedKeyRef.current) return;
    if (!key.startsWith("sk-or-") || key.length < 20) {
      setVerifyResult(null);
      return;
    }

    const timer = setTimeout(() => {
      void verifyApiKey(key);
    }, 600);
    return () => clearTimeout(timer);
  }, [config.apiKey, hasLoaded, verifyApiKey]);

  const updateConfig = (patch: Partial<LlmConfig>) => {
    setConfig((prev) => normalizeLlmConfig({ ...prev, ...patch, provider: "openrouter" }));
  };

  const hasLimit = typeof verifyResult?.limit === "number" && verifyResult.limit > 0;
  const usagePercent =
    hasLimit && typeof verifyResult?.usage === "number"
      ? Math.min(100, Math.round((verifyResult.usage / verifyResult.limit!) * 100))
      : null;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start gap-4">
        {/* Model Selection via OpenRouter */}
        <div className="flex-1 min-w-[240px]">
          <label className="block text-xs font-medium text-muted-foreground mb-1.5">
            {t("model")}
          </label>
          <div className="h-9 flex items-center">
            {hasLoaded ? (
              <ModelSelector
                selectedModel={config.model}
                selectedModelName={config.modelName}
                onSelect={(id, model) =>
                  updateConfig({
                    model: id,
                    modelName: model?.name || (id === "openrouter/auto" ? "Auto Router" : id),
                  })
                }
              />
            ) : null}
          </div>
        </div>

        {/* OpenRouter API Key */}
        <div className="flex-1 min-w-[280px]">
          <div className="flex items-center justify-between mb-1.5">
            <label className="block text-xs font-medium text-muted-foreground">
              OpenRouter API Key
            </label>
            <a
              href="https://openrouter.ai/keys"
              target="_blank"
              rel="noopener noreferrer"
              className="text-[11px] text-primary hover:underline inline-flex items-center gap-1"
            >
              <span>Get API key</span>
              <ExternalLink className="h-2.5 w-2.5" />
            </a>
          </div>
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Input
                type={showApiKey ? "text" : "password"}
                placeholder="sk-or-v1-..."
                value={config.apiKey || ""}
                onChange={(e) => {
                  lastVerifiedKeyRef.current = "";
                  setVerifyResult(null);
                  updateConfig({ apiKey: e.target.value });
                }}
                className="h-9 rounded-md bg-transparent border border-hairline pr-8 font-mono text-xs px-3 focus-visible:ring-1 focus-visible:ring-primary"
              />
              <button
                type="button"
                onClick={() => setShowApiKey((v) => !v)}
                className="absolute inset-y-0 right-2 flex items-center text-muted-foreground hover:text-foreground"
                aria-label={showApiKey ? t("hideApiKey") : t("showApiKey")}
              >
                {showApiKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </button>
            </div>
            <Button
              type="button"
              size="sm"
              className="h-9 px-3.5 text-xs font-medium shrink-0 gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer"
              disabled={verifying || !(config.apiKey || "").trim()}
              onClick={() => void verifyApiKey(config.apiKey || "")}
            >
              {verifying ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ShieldCheck className="h-3.5 w-3.5" />
              )}
              <span>Verify</span>
            </Button>
          </div>
        </div>
      </div>

      {/* Verification Status & Balance */}
      {verifyResult && (
        verifyResult.valid ? (
          <div className="space-y-3 pt-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>API key is valid</span>
                {verifyResult.label && (
                  <span className="font-mono text-[11px] text-foreground/80 bg-background/60 px-1.5 py-0.5 rounded border border-border/60">
                    {verifyResult.label}
                  </span>
                )}
              </div>
              <span className="text-[11px] text-muted-foreground">
                {verifyResult.isFreeTier ? "Free tier" : "Paid tier"}
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
              <div>
                <div className="text-[11px] text-muted-foreground">Balance</div>
                <div className="font-mono font-medium text-foreground mt-0.5">
                  {verifyResult.accountBalance !== null && verifyResult.accountBalance !== undefined
                    ? formatUsd(verifyResult.accountBalance)
                    : verifyResult.remaining !== null && verifyResult.remaining !== undefined
                      ? formatUsd(verifyResult.remaining)
                      : "Unlimited"}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-muted-foreground">Key Usage</div>
                <div className="font-mono font-medium text-foreground mt-0.5">
                  {formatUsd(verifyResult.usage)}
                  {hasLimit ? ` / ${formatUsd(verifyResult.limit)}` : ""}
                </div>
              </div>
              {verifyResult.rateLimit?.requests && (
                <div>
                  <div className="text-[11px] text-muted-foreground">Rate Limit</div>
                  <div className="font-mono font-medium text-foreground mt-0.5">
                    {verifyResult.rateLimit.requests} / {verifyResult.rateLimit.interval || "interval"}
                  </div>
                </div>
              )}
            </div>

            {usagePercent !== null && (
              <div className="space-y-1">
                <div className="h-1.5 w-full rounded-full bg-border/60 overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all ${
                      usagePercent >= 90
                        ? "bg-rose-500"
                        : usagePercent >= 70
                          ? "bg-amber-500"
                          : "bg-emerald-500"
                    }`}
                    style={{ width: `${usagePercent}%` }}
                  />
                </div>
                <div className="text-[10px] text-muted-foreground text-right font-mono">
                  {usagePercent}% of key limit used
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="flex items-center gap-2 text-xs text-rose-600 dark:text-rose-400 pt-1">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{verifyResult.error || "Invalid API key"}</span>
          </div>
        )
      )}

      {/* Max Tokens */}
      <div className="pt-2 border-t border-border/50 flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <label className="block text-xs font-medium text-muted-foreground">
            Max Tokens
          </label>
          <p className="text-[11px] text-muted-foreground/80">
            Limits output length to avoid credit reservation limit errors.
          </p>
        </div>
        <Input
          type="number"
          min={64}
          max={65536}
          step={128}
          placeholder="2048"
          value={config.maxTokens ?? 2048}
          onChange={(e) => {
            const val = e.target.value ? parseInt(e.target.value, 10) : undefined;
            updateConfig({ maxTokens: val && !isNaN(val) ? val : undefined });
          }}
          className="h-9 w-[130px] rounded-md bg-transparent border border-hairline font-mono text-xs px-3 focus-visible:ring-1 focus-visible:ring-primary"
        />
      </div>

      <div className="flex items-center gap-2 text-xs text-muted-foreground pt-1">
        <span className="inline-flex h-4 w-4 items-center justify-center rounded-full overflow-hidden shrink-0">
          <img
            src="/providers/openrouter.svg"
            alt=""
            className="h-3.5 w-3.5 object-contain"
          />
        </span>
        <span>{t("browserKeyPrivacy")}</span>
      </div>
    </div>
  );
}
