"use client";

import { useState } from "react";
import { ExternalLink } from "lucide-react";
import {
  isInputRequiredResult,
  type ElicitResult,
  type InputRequest,
  type InputRequiredCallOptions,
  type InputRequiredResult,
  type InputResponse,
  type InputResponses,
} from "@mcp-ts/client/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";

interface ToolExecutorProps {
  selectedTool: {
    sessionId: string;
    toolName: string;
  } | null;
  onClose: () => void;
  onExecute: (
    sessionId: string,
    toolName: string,
    toolArgs: string,
    options?: InputRequiredCallOptions,
  ) => Promise<unknown>;
  isExecuting: boolean;
  toolResult: unknown;
}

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

function getRoundKey(result: InputRequiredResult | null): string {
  if (!result) return "";
  return `${result.requestState ?? ""}:${JSON.stringify(result.inputRequests ?? {})}`;
}

export default function ToolExecutor({
  selectedTool,
  onClose,
  onExecute,
  isExecuting,
  toolResult: externalToolResult,
}: ToolExecutorProps) {
  const [toolArgs, setToolArgs] = useState("{}");
  const [formOverrides, setFormOverrides] = useState<
    Record<string, Record<string, Record<string, FieldValue>>>
  >({});
  const [rawOverrides, setRawOverrides] = useState<
    Record<string, Record<string, string>>
  >({});

  const inputRequired = isInputRequiredResult(externalToolResult)
    ? externalToolResult
    : null;
  const roundKey = getRoundKey(inputRequired);

  const getFieldValue = (reqKey: string, field: string, schema: JsonRecord): FieldValue => {
    const override = formOverrides[roundKey]?.[reqKey]?.[field];
    return override !== undefined ? override : defaultFieldValue(schema);
  };

  const setFieldValue = (reqKey: string, field: string, value: FieldValue) => {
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
    setRawOverrides((prev) => ({
      ...prev,
      [roundKey]: {
        ...(prev[roundKey] ?? {}),
        [reqKey]: value,
      },
    }));
  };

  const handleExecute = () => {
    if (!selectedTool) return;
    void onExecute(selectedTool.sessionId, selectedTool.toolName, toolArgs);
  };

  const handleElicitationSubmit = (action: "accept" | "decline" | "cancel") => {
    if (!selectedTool || !inputRequired) return;

    const inputResponses: InputResponses = {};
    for (const [reqKey, req] of Object.entries(inputRequired.inputRequests ?? {})) {
      if (req.method === "elicitation/create") {
        const params = req.params as {
          mode?: string;
          requestedSchema?: { properties?: Record<string, JsonRecord> };
        };
        if (action !== "accept") {
          inputResponses[reqKey] = { action } satisfies ElicitResult;
        } else if (params.mode === "url") {
          inputResponses[reqKey] = { action: "accept" } satisfies ElicitResult;
        } else {
          const properties = params.requestedSchema?.properties ?? {};
          const content: Record<string, FieldValue> = {};
          for (const [field, schema] of Object.entries(properties)) {
            const val = getFieldValue(reqKey, field, schema);
            if (val === undefined || val === "") continue;
            if (schema.type === "number" || schema.type === "integer") {
              const num = Number(val);
              if (!Number.isNaN(num)) content[field] = num;
            } else {
              content[field] = val;
            }
          }
          inputResponses[reqKey] = { action: "accept", content } satisfies ElicitResult;
        }
      } else {
        try {
          inputResponses[reqKey] = JSON.parse(getRawValue(reqKey)) as InputResponse;
        } catch {
          inputResponses[reqKey] = {} as InputResponse;
        }
      }
    }

    void onExecute(selectedTool.sessionId, selectedTool.toolName, toolArgs, {
      allowInputRequired: true,
      requestState: inputRequired.requestState,
      inputResponses,
    });
  };

  return (
    <Dialog
      open={!!selectedTool}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="max-h-[min(90vh,620px)] gap-4 overflow-y-auto sm:max-w-lg"
        showCloseButton
      >
        {selectedTool ? (
          <>
            <DialogHeader>
              <DialogTitle className="font-mono text-sm">
                {selectedTool.toolName}
              </DialogTitle>
              <DialogDescription>
                {inputRequired
                  ? "The MCP server requested additional input to continue."
                  : "Edit JSON arguments and run the tool on this session."}
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-3">
              <div className="space-y-1.5">
                <label
                  htmlFor="tool-args"
                  className="text-xs font-medium text-muted-foreground"
                >
                  Arguments (JSON)
                </label>
                <Textarea
                  id="tool-args"
                  value={toolArgs}
                  onChange={(e) => setToolArgs(e.target.value)}
                  placeholder='{"key": "value"}'
                  className="min-h-[110px] font-mono text-xs"
                  disabled={isExecuting}
                />
              </div>

              {inputRequired ? (
                <div className="space-y-3 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <Badge variant="outline" className="border-amber-500/50 text-amber-500">
                      Input Required (2026-07-28)
                    </Badge>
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
                              <p className="text-xs font-medium text-foreground">
                                {params.message}
                              </p>
                            ) : null}

                            {params.mode === "url" && params.url ? (
                              <div className="space-y-2">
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
                              </div>
                            ) : (
                              <div className="space-y-2.5">
                                {Object.entries(
                                  params.requestedSchema?.properties ?? {},
                                ).map(([field, schema]) => {
                                  const isRequired =
                                    params.requestedSchema?.required?.includes(field) ??
                                    false;
                                  const label =
                                    typeof schema.title === "string"
                                      ? schema.title
                                      : field;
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
                                            disabled={isExecuting}
                                            onChange={(e) =>
                                              setFieldValue(
                                                reqKey,
                                                field,
                                                e.target.checked,
                                              )
                                            }
                                            className="size-4 rounded border-border accent-primary"
                                          />
                                          <span>{Boolean(val) ? "Yes" : "No"}</span>
                                        </label>
                                      ) : enumValues ? (
                                        <select
                                          value={String(val ?? "")}
                                          disabled={isExecuting}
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
                                      ) : (
                                        <Input
                                          type={
                                            schema.type === "number" ||
                                            schema.type === "integer"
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
                                          disabled={isExecuting}
                                          onChange={(e) =>
                                            setFieldValue(reqKey, field, e.target.value)
                                          }
                                          className="h-8 text-xs"
                                        />
                                      )}
                                    </div>
                                  );
                                })}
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
                            disabled={isExecuting}
                            onChange={(e) => setRawValue(reqKey, e.target.value)}
                            className="min-h-[80px] font-mono text-xs"
                          />
                        </div>
                      );
                    },
                  )}
                </div>
              ) : externalToolResult != null ? (
                <div
                  className={`rounded-lg border px-3 py-2 text-xs ${
                    typeof externalToolResult === "object" &&
                    "error" in externalToolResult
                      ? "border-destructive/30 bg-destructive/10 text-destructive"
                      : "border-border bg-muted/40 text-foreground"
                  }`}
                >
                  <p className="mb-1 font-medium text-muted-foreground">Result</p>
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed">
                    {JSON.stringify(externalToolResult, null, 2)}
                  </pre>
                </div>
              ) : (
                <div className="rounded-lg border border-dashed border-border p-6 text-center">
                  <p className="text-xs text-muted-foreground">
                    Run the tool to see the JSON result here.
                  </p>
                </div>
              )}
            </div>

            <DialogFooter className="gap-2 border-0 bg-transparent p-0 sm:justify-end">
              {inputRequired ? (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => handleElicitationSubmit("cancel")}
                    disabled={isExecuting}
                  >
                    Cancel input
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => handleElicitationSubmit("decline")}
                    disabled={isExecuting}
                  >
                    Decline
                  </Button>
                  <Button
                    type="button"
                    onClick={() => handleElicitationSubmit("accept")}
                    disabled={isExecuting}
                    className="gap-2"
                  >
                    {isExecuting ? (
                      <>
                        <Spinner className="size-3.5" />
                        Submitting…
                      </>
                    ) : (
                      "Submit & Continue"
                    )}
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={onClose}
                    disabled={isExecuting}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    onClick={handleExecute}
                    disabled={isExecuting}
                    className="gap-2"
                  >
                    {isExecuting ? (
                      <>
                        <Spinner className="size-3.5" />
                        Running…
                      </>
                    ) : (
                      "Run tool"
                    )}
                  </Button>
                </>
              )}
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
