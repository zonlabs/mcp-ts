'use client';

import { useState } from 'react';
import { ExternalLink, Loader2, ShieldQuestion } from 'lucide-react';
import type {
  ElicitResult,
  InputRequest,
  InputRequiredResult,
  InputResponse,
  InputResponses,
} from '@mcp-ts/client/react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { ServerIcon } from '@/components/common/ServerIcon';
import type { McpServerMetadata } from '@/agent/chat-agent';

type JsonRecord = Record<string, unknown>;
type FieldValue = string | number | boolean | string[];

function defaultFieldValue(schema: JsonRecord): FieldValue {
  if (schema.default !== undefined) {
    return schema.default as FieldValue;
  }
  if (schema.type === 'boolean') return false;
  if (schema.type === 'array') return [];
  return '';
}

function getRoundKey(result: InputRequiredResult): string {
  return `${result.requestState ?? ''}:${JSON.stringify(result.inputRequests ?? {})}`;
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export interface ElicitationPanelProps {
  inputRequired: InputRequiredResult;
  isSubmitting: boolean;
  onSubmit: (inputResponses: InputResponses) => void;
  title?: string;
  mcp?: McpServerMetadata;
  errorMessage?: string;
  disabledReason?: string;
}

export function ElicitationPanel({
  inputRequired,
  isSubmitting,
  onSubmit,
  title,
  mcp,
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
    rawOverrides[roundKey]?.[reqKey] ?? '{}';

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

  const handleSubmit = (action: 'accept' | 'decline' | 'cancel') => {
    clearValidationError();
    const inputResponses: InputResponses = {};

    for (const [reqKey, req] of Object.entries(inputRequired.inputRequests ?? {})) {
      if (req.method === 'elicitation/create') {
        const params = req.params as {
          mode?: string;
          requestedSchema?: {
            properties?: Record<string, JsonRecord>;
            required?: string[];
          };
        };
        if (action !== 'accept') {
          inputResponses[reqKey] = { action } satisfies ElicitResult;
        } else if (params.mode === 'url') {
          inputResponses[reqKey] = { action: 'accept' } satisfies ElicitResult;
        } else {
          const properties = params.requestedSchema?.properties ?? {};
          const requiredSet = new Set(params.requestedSchema?.required ?? []);
          const content: Record<string, FieldValue> = {};
          for (const [field, schema] of Object.entries(properties)) {
            const label = typeof schema.title === 'string' ? schema.title : field;
            const val = getFieldValue(reqKey, field, schema);
            const isEmpty =
              val === undefined ||
              val === '' ||
              (Array.isArray(val) && val.length === 0);

            if (requiredSet.has(field) && isEmpty) {
              setValidationErrors((prev) => ({
                ...prev,
                [roundKey]: `"${label}" is required.`,
              }));
              return;
            }
            if (isEmpty) continue;

            if (schema.type === 'number' || schema.type === 'integer') {
              const num = Number(val);
              if (!Number.isFinite(num) || (schema.type === 'integer' && !Number.isInteger(num))) {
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
          inputResponses[reqKey] = { action: 'accept', content } satisfies ElicitResult;
        }
      } else if (action !== 'accept') {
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

  const serverLabel = mcp?.serverName || mcp?.serverId;

  return (
    <div className="w-full max-w-none sm:max-w-2xl rounded-sm border border-hairline bg-muted/20 p-3.5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <ShieldQuestion className="h-4 w-4 text-muted-foreground shrink-0" />
          <span className="text-[14px] font-semibold text-foreground truncate">
            {title || 'Input Required'}
          </span>
          {serverLabel ? (
            <span className="inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded-sm bg-muted/60 text-foreground font-medium border border-hairline text-[11px]">
              <ServerIcon
                serverName={serverLabel}
                serverUrl={mcp?.serverUrl}
                size={13}
                className="shrink-0 rounded-sm"
              />
              <span className="truncate max-w-[140px]">{serverLabel}</span>
            </span>
          ) : null}
        </div>
        <Badge variant="secondary" className="rounded-sm text-[10px] font-medium">
          Input Required
        </Badge>
      </div>

      {Object.entries(inputRequired.inputRequests ?? {}).map(
        ([reqKey, req]: [string, InputRequest]) => {
          if (req.method === 'elicitation/create') {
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
                className="space-y-2.5 rounded-sm border border-hairline bg-background p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {reqKey}
                  </span>
                  <Badge variant="outline" className="rounded-sm border-hairline text-[10px]">
                    {params.mode === 'url' ? 'url' : 'form'}
                  </Badge>
                </div>
                {params.message ? (
                  <p className="text-xs font-medium text-foreground">{params.message}</p>
                ) : null}

                {params.mode === 'url' ? (
                  <div className="space-y-2">
                    {params.url && isSafeHttpUrl(params.url) ? (
                      <>
                        <Button
                          asChild
                          variant="outline"
                          size="sm"
                          className="h-8 rounded-sm border-hairline gap-1.5 text-xs"
                        >
                          <a
                            href={params.url}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            <span>Open authorization / verification URL</span>
                            <ExternalLink className="size-3.5" />
                          </a>
                        </Button>
                        <p className="break-all font-mono text-[10px] text-muted-foreground">
                          {params.url}
                        </p>
                      </>
                    ) : (
                      <p className="text-xs text-destructive">
                        {params.url
                          ? 'Blocked unsafe non-HTTP(S) verification URL.'
                          : 'No verification URL was provided by the server.'}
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
                          typeof schema.title === 'string' ? schema.title : field;
                        const val = getFieldValue(reqKey, field, schema);
                        const enumValues = Array.isArray(schema.enum)
                          ? (schema.enum as string[])
                          : null;

                        return (
                          <div key={field} className="space-y-1.5">
                            <Label className="text-xs font-medium text-foreground">
                              <span>{label}</span>
                              {isRequired ? (
                                <span className="text-destructive">*</span>
                              ) : null}
                            </Label>
                            {typeof schema.description === 'string' ? (
                              <p className="text-[11px] text-muted-foreground">
                                {schema.description}
                              </p>
                            ) : null}

                            {schema.type === 'boolean' ? (
                              <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer">
                                <Checkbox
                                  checked={Boolean(val)}
                                  disabled={isDisabled}
                                  onCheckedChange={(checked) =>
                                    setFieldValue(reqKey, field, checked === true)
                                  }
                                />
                                <span>{Boolean(val) ? 'Yes' : 'No'}</span>
                              </label>
                            ) : enumValues ? (
                              <Select
                                value={val ? String(val) : undefined}
                                disabled={isDisabled}
                                onValueChange={(nextVal) =>
                                  setFieldValue(reqKey, field, nextVal)
                                }
                              >
                                <SelectTrigger size="sm" className="w-full rounded-sm border-hairline text-xs">
                                  <SelectValue placeholder="Select an option…" />
                                </SelectTrigger>
                                <SelectContent>
                                  {enumValues.map((opt) => (
                                    <SelectItem key={opt} value={opt} className="text-xs">
                                      {opt}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            ) : schema.type === 'array' ? (
                              <Input
                                type="text"
                                placeholder="Comma-separated values"
                                value={Array.isArray(val) ? val.join(', ') : String(val ?? '')}
                                disabled={isDisabled}
                                onChange={(e) =>
                                  setFieldValue(
                                    reqKey,
                                    field,
                                    e.target.value
                                      .split(',')
                                      .map((item) => item.trim())
                                      .filter(Boolean),
                                  )
                                }
                                className="h-8 rounded-sm border-hairline text-xs"
                              />
                            ) : (
                              <Input
                                type={
                                  schema.type === 'number' || schema.type === 'integer'
                                    ? 'number'
                                    : schema.format === 'email'
                                      ? 'email'
                                      : schema.format === 'uri'
                                        ? 'url'
                                        : schema.format === 'date'
                                          ? 'date'
                                          : 'text'
                                }
                                value={String(val ?? '')}
                                disabled={isDisabled}
                                onChange={(e) =>
                                  setFieldValue(reqKey, field, e.target.value)
                                }
                                className="h-8 rounded-sm border-hairline text-xs"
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
              className="space-y-1.5 rounded-sm border border-hairline bg-background p-3"
            >
              <p className="font-mono text-xs text-foreground">
                {reqKey} ({req.method})
              </p>
              <Textarea
                value={getRawValue(reqKey)}
                disabled={isDisabled}
                onChange={(e) => setRawValue(reqKey, e.target.value)}
                className="min-h-[80px] rounded-sm border-hairline font-mono text-xs"
              />
            </div>
          );
        },
      )}

      {disabledReason ? (
        <p className="text-xs text-muted-foreground">{disabledReason}</p>
      ) : null}
      {validationError || errorMessage ? (
        <p className="text-xs text-destructive">{validationError ?? errorMessage}</p>
      ) : null}

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => handleSubmit('cancel')}
          disabled={isDisabled}
          className="h-8 px-3 rounded-sm border-hairline text-xs cursor-pointer"
        >
          Cancel
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => handleSubmit('decline')}
          disabled={isDisabled}
          className="h-8 px-3 rounded-sm border-hairline text-xs cursor-pointer"
        >
          Decline
        </Button>
        <Button
          type="button"
          size="sm"
          onClick={() => handleSubmit('accept')}
          disabled={isDisabled}
          className="h-8 px-3 rounded-sm text-xs gap-1.5 cursor-pointer"
        >
          {isSubmitting ? (
            <>
              <Loader2 className="size-3.5 animate-spin" />
              Submitting…
            </>
          ) : (
            'Submit & Continue'
          )}
        </Button>
      </div>
    </div>
  );
}
