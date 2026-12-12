/**
 * MCP TS Shared Package
 * Shared types and utilities for both server and client
 */

// Events
export {
  Emitter,
  DisposableStore,
  createObservabilityLogger,
  type Disposable,
  type Event,
  type McpConnectionState,
  type McpConnectionEvent,
  type McpObservabilityEvent,
} from './events';

// Constants
export * from './constants';

// Errors
export * from './errors';

// Types
export type {
  BaseClient,
  BaseClientProvider,
  ToolClient,
  ToolClientProvider,
  ToolInfo,
  McpRpcRequest,
  McpRpcResponse,
  McpRpcMethod,
  McpRpcParams,
  TransportType,
  // API types
  ConnectRequest,
  ConnectResponse,
  ConnectSuccessResponse,
  ConnectAuthRequiredResponse,
  ConnectErrorResponse,
  ListToolsResponse,
  CallToolRequest,
  CallToolResponse,
  // Stateless 2026-07-28 input_required / elicitation types
  InputRequiredCallOptions,
  InputRequiredResult,
  InputRequests,
  InputResponses,
  InputRequest,
  InputResponse,
  ElicitRequest,
  ElicitResult,
  // RPC param types
  ConnectParams,
  DisconnectParams,
  SessionParams,
  CallToolParams,
  GetPromptParams,
  ReadResourceParams,
  ListSkillsParams,
  GetSkillParams,
  ReadSkillParams,
  ReadSkillDirectoryParams,
  FinishAuthParams,
  // RPC result types
  SessionInfo,
  SessionListResult,
  ConnectResult,
  DisconnectResult,
  GetSessionResult,
  FinishAuthResult,
  ListToolsRpcResult,
  ListPromptsResult,
  ListResourcesResult,
  ListResourceTemplatesResult,
  ListSkillsRpcResult,
  GetSkillRpcResult,
  SerializedSkillFile,
  ReadSkillDirectoryRpcResult,
  Skill,
  SkillListing,
  SkillFile,
  SkillCacheScope,
  DirectoryResource,
  InvalidSkillEntry,
  SkillsClientOptions,
  McpServer,
  McpServerAuth,
  McpServerAuthRequest,
  McpServersFindParameters,
  McpServersFindResponse,
  McpServersCreateParameters,
  McpServersGetByIdParameters,
  McpServersUpdateParameters,
  McpServersDeleteParameters,
  McpServersDeleteResponse,
  McpServersCreateOAuthUrlParameters,
  McpServersCreateOAuthUrlResponse,
  McpServerOAuthAuthorization,
  McpServersFinishAuthParameters,
  McpServersDiscoverOAuthParameters,
  McpServersDiscoverOAuthResponse,
  McpServersListToolsParameters,
  McpServersListToolsResponse,
  McpServersCallToolParameters,
  McpServersListPromptsParameters,
  McpServersListPromptsResponse,
  McpServersGetPromptParameters,
  McpServersListResourcesParameters,
  McpServersListResourcesResponse,
  McpServersReadResourceParameters,
  McpServersListResourceTemplatesParameters,
  McpServersListResourceTemplatesResponse,
  McpServersListSkillsParameters,
  McpServersListSkillsResponse,
  McpServersGetSkillParameters,
  McpServersGetSkillResponse,
  McpServersReadSkillParameters,
  McpServersReadSkillDirectoryParameters,
  McpServersReadSkillDirectoryResponse,
} from './types';

export {
  isConnectSuccess,
  isConnectAuthRequired,
  isConnectError,
  isListToolsSuccess,
  isCallToolSuccess,
  isInputRequiredResult,
} from './types';

// Utilities
export { sanitizeServerLabel } from './utils.js';
export {
  getToolUiResourceUri,
  findToolByName,
  type ToolUiConfig,
} from './tool-utils.js';

// Tool Router — Context window optimization
export {
  ToolRouter,
  type ToolRouterOptions,
  type ToolRouterClientInput,
} from './tool-router.js';

export {
  ToolIndex,
  type ToolSummary,
  type ToolServerSummary,
  type ToolSearchOptions,
  type ToolListResult,
  type IndexedTool,
  type ToolIndexOptions,
  type EmbedFn,
} from './tool-index.js';

export {
  SchemaCompressor,
  type CompactTool,
} from './schema-compressor.js';

export {
  createSearchToolDefinition,
  createListServersToolDefinition,
  createRegexSearchToolDefinition,
  createGetSchemaToolDefinition,
  createExecuteToolDefinition,
  executeMetaTool,
  isMetaTool,
  resolveMetaToolProxy,
  type CallToolFn,
} from './meta-tools.js';

