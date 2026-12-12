'use client';

import React, { memo } from 'react';
import { isToolUIPart, getToolName, type ToolUIPart, type DynamicToolUIPart } from 'ai';
import {
  isInputRequiredResult,
  type InputRequiredResult,
  type InputResponses,
} from '@mcp-ts/client/react';
import { AssistantMessage } from '@/components/chat/ChatMessage';
import { ElicitationPanel } from '@/components/chat/ElicitationPanel';
import { MCPToolApproval } from '@/components/chat/MCPToolApproval';
import { WorkedTimelineSection } from '@/components/chat/WorkedTimelineSection';
import { buildExecutionTimeline } from '@/components/chat/execution-timeline-utils';
import type { ActiveMcpApp } from '@/components/chat/ActiveMcpAppOverlay';
import { useMcpContext } from '@/components/providers/McpProvider';
import { useI18n } from '@/lib/web-i18n';
import { cn } from '@/lib/utils';
import type { ChatUIMessage } from '@/agent/chat-agent';

export interface ElicitSubmitParams {
  messageId: string;
  toolCallId: string;
  sessionId: string;
  serverId: string;
  toolName: string;
  args: Record<string, unknown>;
  inputRequired: InputRequiredResult;
  inputResponses: InputResponses;
}


export interface MessagePartsRendererProps {
  message: ChatUIMessage;
  isLastMessage: boolean;
  status: 'ready' | 'submitted' | 'streaming' | 'error';
  allMessages: ChatUIMessage[];
  isThoughtOpen: boolean;
  onToggleThought: () => void;
  onRegenerate: () => void;
  onApproveTool: (approvalId: string) => void;
  onDenyTool: (approvalId: string, reason: string) => void;
  onElicitSubmit?: (params: ElicitSubmitParams) => void;
  submittingToolCalls?: Record<string, boolean>;
  elicitErrors?: Record<string, string>;
  onExpandMcpApp: (app: ActiveMcpApp) => void;
}

export const MessagePartsRenderer = memo(function MessagePartsRenderer({
  message,
  isLastMessage,
  status,
  allMessages,
  isThoughtOpen,
  onToggleThought,
  onRegenerate,
  onApproveTool,
  onDenyTool,
  onElicitSubmit,
  submittingToolCalls,
  elicitErrors,
  onExpandMcpApp,
}: MessagePartsRendererProps) {
  const { t } = useI18n();
  const { connections } = useMcpContext();

  const timelineTasks = React.useMemo(
    () => buildExecutionTimeline(message.parts, message.metadata?.mcp),
    [message.parts, message.metadata]
  );
  const reasoningText = React.useMemo(() => {
    return message.parts
      .filter((p: any) => p.type === 'reasoning' && p.text)
      .map((p: any) => p.text)
      .join('\n\n');
  }, [message.parts]);

  const lastTextIndex = message.parts
    .map((p: any, idx: number) => (p?.type === 'text' && p.text ? idx : -1))
    .filter((idx: number) => idx !== -1)
    .pop();

  const isChatGenerating = status === 'streaming' || status === 'submitted';

  const hasActiveToolOrApproval = message.parts.some((p: any) =>
    p?.state === 'approval-requested' ||
    p?.state === 'input-streaming' ||
    p?.state === 'input-available' ||
    (p?.state === 'output-available' && isInputRequiredResult(p?.output))
  );

  const isHumanInTheLoopPaused = allMessages.some((msg) =>
    msg.parts.some(
      (p: any) =>
        p?.state === 'approval-requested' ||
        (p?.state === 'output-available' && isInputRequiredResult(p?.output))
    )
  );

  const isMessageInProgress =
    (isLastMessage && (isChatGenerating || isHumanInTheLoopPaused)) ||
    hasActiveToolOrApproval;

  return (
    <>
      <WorkedTimelineSection
        tasks={timelineTasks}
        reasoningText={reasoningText}
        isStreaming={isLastMessage && isChatGenerating}
        persistedDuration={message?.metadata?.durationSeconds}
        isOpen={isThoughtOpen}
        onToggle={onToggleThought}
      />
      {message.parts.map((part: any, index: number) => {
        if (part.type === 'reasoning') {
          return null;
        }

        // Ignore source parts in chat stream
        if (part.type === 'source-url' || part.type === 'source-document') {
          return null;
        }

        if (part.type === 'text' && part.text) {
          return (
            <AssistantMessage
              key={`text-${index}`}
              text={part.text}
              parts={[]}
              onRegenerate={onRegenerate}
              usage={message?.metadata?.usage}
              model={message?.metadata?.model}
              metadata={message?.metadata}
              showActions={index === lastTextIndex && !isMessageInProgress}
              isStreaming={isMessageInProgress}
            />
          );
        }

        if (part.type === 'file') {
          return (
            <AssistantMessage
              key={`file-${index}`}
              text=""
              parts={[part]}
            />
          );
        }

        if (isToolUIPart(part)) {
          const toolPart = part as ToolUIPart<any> | DynamicToolUIPart;
          const toolName = getToolName(toolPart);
          const approvalId = 'approval' in toolPart ? toolPart.approval?.id : undefined;

          // Handle human-in-the-loop tool approval for any tool
          if (toolPart.state === 'approval-requested') {
            const input = (toolPart.input || {}) as Record<string, unknown>;
            // mcp info is injected server-side into message.metadata.mcp
            const mcp = message.metadata?.mcp?.[toolName];

            return (
              <div key={`tool-approval-${index}`} className="w-full my-2">
                <MCPToolApproval
                  toolName={toolName}
                  input={input}
                  mcp={mcp}
                  onApprove={() => {
                    if (approvalId) onApproveTool(approvalId);
                  }}
                  onDeny={() => {
                    if (approvalId) onDenyTool(approvalId, t("userDeniedMcpToolRequest"));
                  }}
                />
              </div>
            );
          }

          // Handle stateless 2026-07-28 MCP Elicitation (input_required)
          if (
            toolPart.state === 'output-available' &&
            isInputRequiredResult(toolPart.output)
          ) {
            const inputRequired = toolPart.output;
            const input = (toolPart.input ?? {}) as Record<string, unknown>;
            const isProxyCall = toolName === 'mcp_execute_tool';
            const meta = (inputRequired as { _meta?: Record<string, unknown> })._meta;
            const mcpMeta = message.metadata?.mcp?.[toolName];

            const metaSessionId = typeof meta?.sessionId === 'string' ? meta.sessionId : '';
            const metaServerId = typeof meta?.serverId === 'string' ? meta.serverId : '';
            const metaToolName = typeof meta?.toolName === 'string' ? meta.toolName : '';
            const targetServerId = isProxyCall ? String(input.serverId ?? '') : '';

            const resolvedElicitToolName =
              metaToolName ||
              (isProxyCall ? String(input.toolName ?? '') : '') ||
              toolName;

            const matchedConnection =
              (metaSessionId
                ? connections.find((c) => c.sessionId === metaSessionId)
                : undefined) ??
              (mcpMeta?.sessionId
                ? connections.find((c) => c.sessionId === mcpMeta.sessionId)
                : undefined) ??
              (metaServerId
                ? connections.find((c) => c.serverId === metaServerId)
                : undefined) ??
              (mcpMeta?.serverId
                ? connections.find((c) => c.serverId === mcpMeta.serverId)
                : undefined) ??
              (targetServerId
                ? connections.find(
                    (c) => c.serverId === targetServerId || c.serverName === targetServerId,
                  )
                : undefined) ??
              connections.find((c) =>
                c.tools.some((tool) => tool.name === resolvedElicitToolName),
              );

            const resolvedSessionId =
              metaSessionId || mcpMeta?.sessionId || matchedConnection?.sessionId || '';
            const resolvedServerId =
              metaServerId || mcpMeta?.serverId || matchedConnection?.serverId || targetServerId;

            const proxyRawArgs = isProxyCall ? (input.args ?? input.arguments) : undefined;
            const resolvedArgs = isProxyCall
              ? proxyRawArgs &&
                typeof proxyRawArgs === 'object' &&
                !Array.isArray(proxyRawArgs)
                ? (proxyRawArgs as Record<string, unknown>)
                : {}
              : input;

            const disabledReason = !resolvedSessionId
              ? 'Connect the MCP server session before submitting input.'
              : isChatGenerating
                ? 'Wait for the current response stream to finish before submitting.'
                : undefined;

            return (
              <div key={`tool-elicit-${index}`} className="w-full my-2">
                <ElicitationPanel
                  title={resolvedElicitToolName}
                  mcp={mcpMeta}
                  inputRequired={inputRequired}
                  isSubmitting={Boolean(submittingToolCalls?.[toolPart.toolCallId])}
                  disabledReason={disabledReason}
                  errorMessage={elicitErrors?.[toolPart.toolCallId]}
                  onSubmit={(inputResponses) => {
                    onElicitSubmit?.({
                      messageId: message.id,
                      toolCallId: toolPart.toolCallId,
                      sessionId: resolvedSessionId,
                      serverId: resolvedServerId,
                      toolName: resolvedElicitToolName,
                      args: resolvedArgs,
                      inputRequired,
                      inputResponses,
                    });
                  }}
                />
              </div>
            );
          }

          // Responded, completed, and denied tools are rendered inside WorkedTimelineSection
          return null;
        }

        return null;
      })}
    </>
  );
});
