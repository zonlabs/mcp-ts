"use client";

import { useState } from "react";
import { ExternalLink } from "lucide-react";
import type {
  ElicitResult,
  InputRequest,
  InputRequiredResult,
  InputResponse,
  InputResponses,
} from "@mcp-ts/client/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";

type JsonRecord = Record<string, unknown>;
type FieldValue = string | number | boolean | string[];

function defaultFieldValue(schema: JsonRecord): FieldValue {
  if (schema.default !== undefined) {
    return schema.default as FieldValue;
  }
  if (schema.type === "boolean") return false;
  if (schema.type === "array") return [];
  return "";
}

function getRoundKey(result: InputRequiredResult): string {
  return `${result.requestState ?? ""}:${JSON.stringify(result.inputRequests ?? {})}`;
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export interface ElicitationPanelProps {
  inputRequired: InputRequiredResult;
  isSubmitting: boolean;
  onSubmit: (inputResponses: InputResponses) => void;
  title?: string;
  errorMessage?: string;
  disabledReason?: string;
}

export default function ElicitationPanel({
  inputRequired,
  isSubmitting,
  onSubmit,
  title,
  errorMessage,
  disabledReason,
}: ElicitationPanelProps) {
  const [formOverrides, setFormOverrides] = useState<
    Record<string, Record<string, Record<string, FieldValue>>>
  >({});
  const [rawOverrides, setRawOverrides] = useState<
    Record<string, Record<string, string>>
  >({});
  const [validationErrors, setValidationErrors] = useState<Record<string, string>>({});

  const roundKey = getRoundKey(inputRequired);
  const isDisabled = isSubmitting || Boolean(disabledReason);
  const validationError = validationErrors[roundKey];

  const clearValidationError = () => {
    if (!(roundKey in validationErrors)) return;
    setValidationErrors((prev) => {
      const next = { ...prev };
      delete next[roundKey];
      return next;
    });
  };

  const getFieldValue = (reqKey: string, field: string, schema: JsonRecord): FieldValue => {
    const override = formOverrides[roundKey]?.[reqKey]?.[field];
    return override !== undefined ? override : defaultFieldValue(schema);
  };

  const setFieldValue = (reqKey: string, field: string, value: FieldValue) => {
    clearValidationError();
    setFormOverrides((prev) => ({
      ...prev,
      [roundKey]: {
        ...(prev[roundKey] ?? {}),
        [reqKey]: {
          ...(prev[roundKey]?.[reqKey] ?? {}),
          [field]: value,
        },
      },
    }));
  };

  const getRawValue = (reqKey: string): string =>
    rawOverrides[roundKey]?.[reqKey] ?? "{}";

  const setRawValue = (reqKey: string, value: string) => {
    clearValidationError();
    setRawOverrides((prev) => ({
      ...prev,
      [roundKey]: {
        ...(prev[roundKey] ?? {}),
        [reqKey]: value,
      },
    }));
  };

  const handleSubmit = (action: "accept" | "decline" | "cancel") => {
    clearValidationError();
    const inputResponses: InputResponses = {};

    for (const [reqKey, req] of Object.entries(inputRequired.inputRequests ?? {})) {
      if (req.method === "elicitation/create") {
        const params = req.params as {
          mode?: string;
          requestedSchema?: {
            properties?: Record<string, JsonRecord>;
            required?: string[];
          };
        };
        if (action !== "accept") {
          inputResponses[reqKey] = { action } satisfies ElicitResult;
        } else if (params.mode === "url") {
          inputResponses[reqKey] = { action: "accept" } satisfies ElicitResult;
        } else {
          const properties = params.requestedSchema?.properties ?? {};
          const requiredSet = new Set(params.requestedSchema?.required ?? []);
          const content: Record<string, FieldValue> = {};
          for (const [field, schema] of Object.entries(properties)) {
            const label = typeof schema.title === "string" ? schema.title : field;
            const val = getFieldValue(reqKey, field, schema);
            const isEmpty =
              val === undefined ||
              val === "" ||
              (Array.isArray(val) && val.length === 0);

            if (requiredSet.has(field) && isEmpty) {
              setValidationErrors((prev) => ({
                ...prev,
                [roundKey]: `"${label}" is required.`,
              }));
              return;
            }
            if (isEmpty) continue;

            if (schema.type === "number" || schema.type === "integer") {
              const num = Number(val);
              if (!Number.isFinite(num) || (schema.type === "integer" && !Number.isInteger(num))) {
                setValidationErrors((prev) => ({
                  ...prev,
                  [roundKey]: `"${label}" must be a valid ${schema.type}.`,
                }));
                return;
              }
              content[field] = num;
            } else {
              content[field] = val;
            }
          }
          inputResponses[reqKey] = { action: "accept", content } satisfies ElicitResult;
        }
      } else if (action !== "accept") {
        inputResponses[reqKey] = { action } as unknown as InputResponse;
      } else {
        try {
          inputResponses[reqKey] = JSON.parse(getRawValue(reqKey)) as InputResponse;
        } catch {
          setValidationErrors((prev) => ({
            ...prev,
            [roundKey]: `Invalid JSON response for "${reqKey}".`,
          }));
          return;
        }
      }
    }

    onSubmit(inputResponses);
  };

  return (
    <div className="space-y-3 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Badge variant="outline" className="border-amber-500/50 text-amber-500">
            Input Required (2026-07-28)
          </Badge>
          {title ? (
            <span className="font-mono text-xs text-muted-foreground">{title}</span>
          ) : null}
        </div>
        {inputRequired.requestState ? (
          <span className="max-w-[200px] truncate font-mono text-[10px] text-muted-foreground">
            state: {inputRequired.requestState}
          </span>
        ) : null}
      </div>

      {Object.entries(inputRequired.inputRequests ?? {}).map(
        ([reqKey, req]: [string, InputRequest]) => {
          if (req.method === "elicitation/create") {
            const params = req.params as {
              mode?: string;
              message?: string;
              url?: string;
              requestedSchema?: {
                properties?: Record<string, JsonRecord>;
                required?: string[];
              };
            };

            return (
              <div
                key={reqKey}
                className="space-y-2.5 rounded-md border border-border/70 bg-background/80 p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {reqKey}
                  </span>
                  <Badge variant="secondary" className="text-[10px]">
                    {params.mode === "url" ? "url" : "form"}
                  </Badge>
                </div>
                {params.message ? (
                  <p className="text-xs font-medium text-foreground">{params.message}</p>
                ) : null}

                {params.mode === "url" ? (
                  <div className="space-y-2">
                    {params.url && isSafeHttpUrl(params.url) ? (
                      <>
                        <a
                          href={params.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 rounded-md border border-primary/40 bg-primary/10 px-2.5 py-1.5 text-xs font-medium text-primary hover:bg-primary/20"
                        >
                          <span>Open authorization / verification URL</span>
                          <ExternalLink className="size-3.5" />
                        </a>
                        <p className="break-all font-mono text-[10px] text-muted-foreground">
                          {params.url}
                        </p>
                      </>
                    ) : (
                      <p className="text-xs text-destructive">
                        {params.url
                          ? "Blocked unsafe non-HTTP(S) verification URL."
                          : "No verification URL was provided by the server."}
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {Object.entries(params.requestedSchema?.properties ?? {}).map(
                      ([field, schema]) => {
                        const isRequired =
                          params.requestedSchema?.required?.includes(field) ?? false;
                        const label =
                          typeof schema.title === "string" ? schema.title : field;
                        const val = getFieldValue(reqKey, field, schema);
                        const enumValues = Array.isArray(schema.enum)
                          ? (schema.enum as string[])
                          : null;

                        return (
                          <div key={field} className="space-y-1">
                            <label className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                              <span>{label}</span>
                              {isRequired ? (
                                <span className="text-destructive">*</span>
                              ) : null}
                            </label>
                            {typeof schema.description === "string" ? (
                              <p className="text-[11px] text-muted-foreground">
                                {schema.description}
                              </p>
                            ) : null}

                            {schema.type === "boolean" ? (
                              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                                <input
                                  type="checkbox"
                                  checked={Boolean(val)}
                                  disabled={isDisabled}
                                  onChange={(e) =>
                                    setFieldValue(reqKey, field, e.target.checked)
                                  }
                                  className="size-4 rounded border-border accent-primary"
                                />
                                <span>{Boolean(val) ? "Yes" : "No"}</span>
                              </label>
                            ) : enumValues ? (
                              <select
                                value={String(val ?? "")}
                                disabled={isDisabled}
                                onChange={(e) =>
                                  setFieldValue(reqKey, field, e.target.value)
                                }
                                className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs"
                              >
                                <option value="">Select an option…</option>
                                {enumValues.map((opt) => (
                                  <option key={opt} value={opt}>
                                    {opt}
                                  </option>
                                ))}
                              </select>
                            ) : schema.type === "array" ? (
                              <Input
                                type="text"
                                placeholder="Comma-separated values"
                                value={Array.isArray(val) ? val.join(", ") : String(val ?? "")}
                                disabled={isDisabled}
                                onChange={(e) =>
                                  setFieldValue(
                                    reqKey,
                                    field,
                                    e.target.value
                                      .split(",")
                                      .map((item) => item.trim())
                                      .filter(Boolean),
                                  )
                                }
                                className="h-8 text-xs"
                              />
                            ) : (
                              <Input
                                type={
                                  schema.type === "number" || schema.type === "integer"
                                    ? "number"
                                    : schema.format === "email"
                                      ? "email"
                                      : schema.format === "uri"
                                        ? "url"
                                        : schema.format === "date"
                                          ? "date"
                                          : "text"
                                }
                                value={String(val ?? "")}
                                disabled={isDisabled}
                                onChange={(e) =>
                                  setFieldValue(reqKey, field, e.target.value)
                                }
                                className="h-8 text-xs"
                              />
                            )}
                          </div>
                        );
                      },
                    )}
                  </div>
                )}
              </div>
            );
          }

          return (
            <div
              key={reqKey}
              className="space-y-1.5 rounded-md border border-border/70 bg-background/80 p-3"
            >
              <p className="font-mono text-xs text-foreground">
                {reqKey} ({req.method})
              </p>
              <Textarea
                value={getRawValue(reqKey)}
                disabled={isDisabled}
                onChange={(e) => setRawValue(reqKey, e.target.value)}
                className="min-h-[80px] font-mono text-xs"
              />
            </div>
          );
        },
      )}

      {disabledReason ? (
        <p className="text-xs text-amber-500">{disabledReason}</p>
      ) : null}
      {validationError || errorMessage ? (
        <p className="text-xs text-destructive">{validationError ?? errorMessage}</p>
      ) : null}

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => handleSubmit("cancel")}
          disabled={isDisabled}
        >
          Cancel input
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => handleSubmit("decline")}
          disabled={isDisabled}
        >
          Decline
        </Button>
        <Button
          type="button"
          size="sm"
          onClick={() => handleSubmit("accept")}
          disabled={isDisabled}
          className="gap-2"
        >
          {isSubmitting ? (
            <>
              <Spinner className="size-3.5" />
              Submitting…
            </>
          ) : (
            "Submit & Continue"
          )}
        </Button>
      </div>
    </div>
  );
}
