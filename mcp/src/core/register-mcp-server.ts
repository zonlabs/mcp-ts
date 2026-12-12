import {
  acceptedContent,
  inputRequired,
  inputResponse,
  type McpServer,
} from "@modelcontextprotocol/server";
import { createClient, type McpServerAuthRequest } from "@mcp-ts/client";
import { z } from "zod";
import type { OAuthCodeStore } from "../durable-objects/oauth-code-store";
import {
  extractInputResponses,
  extractRawRequestState,
  supportsStatelessElicitation,
} from "./elicitation";
import { registerServerToolDefinition } from "./mcp-core-schemas";
import { getMcpManager } from "./mcp-core-tools";
import { getRequestContext } from "./request-context";
import { errorResponse, jsonResponse } from "./tool-result";

const STATE_TTL_MS = 10 * 60 * 1000;
const OAUTH_BIND_TTL_SECONDS = 600;
const DEFAULT_PUBLIC_ORIGIN = "https://mcp.linkos.in";

type RegisterAuthType = "auto" | "none" | "bearer" | "oauth";

type RegisterRequestState =
  | {
      step: "collect_server";
      userId: string;
      serverId?: string;
      exp: number;
    }
  | {
      step: "await_oauth";
      userId: string;
      serverId: string;
      name: string;
      url: string;
      exp: number;
    };

type OAuthCodeNamespace = DurableObjectNamespace<OAuthCodeStore>;

const collectServerFormSchema = z.object({
  name: z.string().min(1).describe("Display name for the MCP server"),
  url: z.string().url().describe("Streamable HTTP or SSE URL (https://...)"),
  authType: z
    .enum(["auto", "none", "bearer", "oauth"])
    .default("auto")
    .describe("Authentication type (use 'bearer' to provide a Bearer token)"),
  bearerToken: z
    .string()
    .optional()
    .describe("Bearer token (required only when authType is 'bearer')"),
});

let ephemeralDevSecret: string | null = null;

function getStateSigningSecret(): string {
  const configured =
    process.env.MCP_OAUTH_CODE_SECRET ||
    process.env.STORAGE_ENCRYPTION_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.MCP_OAUTH_ACCESS_TOKEN_SECRET;
  if (configured) return configured;

  if (process.env.NODE_ENV === "production") {
    throw new Error("Server state signing secret is not configured.");
  }
  if (!ephemeralDevSecret) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    ephemeralDevSecret = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return ephemeralDevSecret;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array | null {
  try {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function signRequestState(payload: RegisterRequestState): Promise<string> {
  const encodedPayload = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await importHmacKey(getStateSigningSecret());
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(encodedPayload));
  return `${encodedPayload}.${toBase64Url(new Uint8Array(sig))}`;
}

async function verifyRequestState(
  token: string,
  expectedUserId: string,
): Promise<RegisterRequestState | null> {
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const encodedPayload = token.slice(0, dot);
  const sigBytes = fromBase64Url(token.slice(dot + 1));
  const payloadBytes = fromBase64Url(encodedPayload);
  if (!sigBytes || !payloadBytes) return null;

  try {
    const key = await importHmacKey(getStateSigningSecret());
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes,
      new TextEncoder().encode(encodedPayload),
    );
    if (!valid) return null;

    const parsed = JSON.parse(new TextDecoder().decode(payloadBytes)) as RegisterRequestState;
    if (!parsed || parsed.userId !== expectedUserId || typeof parsed.exp !== "number") {
      return null;
    }
    if (parsed.exp <= Date.now()) {
      return null;
    }
    if (parsed.step !== "collect_server" && parsed.step !== "await_oauth") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function resolveMcpCallbackUrl(): string {
  const context = getRequestContext();
  const configured = process.env.MCP_RESOURCE_URL?.trim();
  let origin = context.origin;
  if (configured) {
    try {
      origin = new URL(configured).origin;
    } catch {
      // Fall back to incoming request origin below.
    }
  }
  return `${(origin || DEFAULT_PUBLIC_ORIGIN).replace(/\/$/, "")}/oauth/mcp-callback`;
}

function buildCollectFormSchema(defaults: {
  name?: string;
  url?: string;
  authType?: RegisterAuthType;
}) {
  return z.object({
    name: defaults.name
      ? z.string().min(1).default(defaults.name).describe("Display name for the MCP server")
      : z.string().min(1).describe("Display name for the MCP server"),
    url: defaults.url
      ? z.string().url().default(defaults.url).describe("Streamable HTTP or SSE URL (https://...)")
      : z.string().url().describe("Streamable HTTP or SSE URL (https://...)"),
    authType: z
      .enum(["auto", "none", "bearer", "oauth"])
      .default(defaults.authType ?? "auto")
      .describe("Authentication type (use 'bearer' to provide a Bearer token)"),
    bearerToken: z
      .string()
      .optional()
      .describe("Bearer token (required only when authType is 'bearer')"),
  });
}

function toMcpServerAuth(
  authType: RegisterAuthType | undefined,
  bearerToken: string | undefined,
): McpServerAuthRequest | undefined {
  switch (authType) {
    case "none":
      return { type: "none" };
    case "bearer":
      return { type: "bearer", token: bearerToken?.trim() };
    case "oauth":
      return { type: "oauth" };
    case "auto":
    default:
      return undefined;
  }
}

async function bindPendingOAuthState(
  authUrl: string,
  userId: string,
  serverId: string,
): Promise<void> {
  const oauthCodes = getRequestContext().env?.OAUTH_CODES as OAuthCodeNamespace | undefined;
  if (!oauthCodes) {
    throw new Error("OAuth callback state store (OAUTH_CODES) is not configured.");
  }
  let oauthState = "";
  try {
    oauthState = new URL(authUrl).searchParams.get("state") ?? "";
  } catch {
    oauthState = "";
  }
  if (!oauthState) {
    throw new Error("OAuth authorization URL did not include a state parameter.");
  }
  const stub = oauthCodes.get(oauthCodes.idFromName("global"));
  await stub.bindMcpOAuth(oauthState, { userId, serverId }, OAUTH_BIND_TTL_SECONDS);
}

async function buildConnectedServerResponse(
  sdkClient: ReturnType<typeof createClient>,
  userId: string,
  server: { id: string; name: string; url: string },
) {
  let tools: Array<{ name: string; description?: string }> = [];
  try {
    const listed = await sdkClient.mcpServers.listTools({ userId, serverId: server.id });
    tools = (listed.tools ?? []).map((tool) => ({
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
    }));
  } catch {
    // Server is connected; tool listing/refresh stays best effort.
  }

  try {
    await getMcpManager(userId, { publishOnConnect: true });
  } catch {
    // Best-effort catalog refresh for bridge sessions.
  }

  return jsonResponse({
    status: "connected",
    server: {
      id: server.id,
      name: server.name,
      url: server.url,
    },
    toolCount: tools.length,
    tools,
  });
}

export function registerMcpServerTool(server: McpServer): void {
  server.registerTool(
    "register_mcp_server",
    registerServerToolDefinition,
    async (params, extra) => {
      try {
        const userId = getRequestContext().userId!;
        const sdkClient = createClient();
        const rawRequestState = extractRawRequestState(extra);
        const inputResponses = extractInputResponses(extra);
        const callbackUrl = resolveMcpCallbackUrl();

        let verifiedState: RegisterRequestState | undefined;
        if (rawRequestState !== undefined) {
          const verified = await verifyRequestState(rawRequestState, userId);
          if (!verified) {
            return errorResponse(
              "Registration state is invalid or expired. Please invoke register_mcp_server again.",
            );
          }
          verifiedState = verified;
        }

        // Handle continuation after URL-mode OAuth elicitation.
        if (verifiedState?.step === "await_oauth") {
          const oauthReply = inputResponse(inputResponses, "oauth_authorize");
          if (
            oauthReply.kind === "elicit" &&
            (oauthReply.action === "decline" || oauthReply.action === "cancel")
          ) {
            await sdkClient.mcpServers
              .delete({ userId, serverId: verifiedState.serverId })
              .catch(() => undefined);
            return jsonResponse({
              status: "cancelled",
              serverId: verifiedState.serverId,
              message: `Cancelled registration for ${verifiedState.name}.`,
            });
          }

          const current = await sdkClient.mcpServers.getById({
            userId,
            serverId: verifiedState.serverId,
          });
          if (!current) {
            return errorResponse("Pending MCP server registration was not found. Please start again.");
          }
          if (current.status.state === "connected") {
            return await buildConnectedServerResponse(sdkClient, userId, current);
          }
          if (current.status.state === "error") {
            return errorResponse(current.status.message);
          }

          const authUrl =
            current.status.authorizationUrl ??
            (
              await sdkClient.mcpServers.createOAuthAuthorizationUrl({
                userId,
                serverId: current.id,
                callbackUrl,
              })
            ).url;
          await bindPendingOAuthState(authUrl, userId, current.id);
          const refreshedState = await signRequestState({
            step: "await_oauth",
            userId,
            serverId: current.id,
            name: current.name,
            url: current.url,
            exp: Date.now() + STATE_TTL_MS,
          });

          return inputRequired({
            inputRequests: {
              oauth_authorize: inputRequired.elicitUrl({
                message: `Authorization is still pending. Open the URL to authorize ${current.name}, then click Continue.`,
                url: authUrl,
              }),
            },
            requestState: refreshedState,
          }) as never;
        }

        // Initial call or continuation after form-mode elicitation.
        const formReply = inputResponse(inputResponses, "server_details");
        if (
          formReply.kind === "elicit" &&
          (formReply.action === "decline" || formReply.action === "cancel")
        ) {
          return jsonResponse({
            status: "cancelled",
            message: "Server registration cancelled.",
          });
        }

        const acceptedForm = acceptedContent(
          inputResponses,
          "server_details",
          collectServerFormSchema,
        );

        const url = (acceptedForm?.url ?? params.url)?.trim();
        const authType: RegisterAuthType = acceptedForm?.authType ?? params.authType ?? "auto";
        const bearerToken = acceptedForm?.bearerToken?.trim();
        const rawName = (acceptedForm?.name ?? params.name)?.trim();
        const serverIdOverride =
          params.serverId?.trim() ||
          (verifiedState?.step === "collect_server" ? verifiedState.serverId : undefined);

        const needsBearerToken = authType === "bearer" && !bearerToken;
        if (!url || needsBearerToken) {
          if (!supportsStatelessElicitation(server, extra)) {
            return errorResponse(
              "Interactive form elicitation requires an MCP 2026-07-28 client with elicitation capability. Provide url (and non-bearer auth) or register via https://app.linkos.in.",
            );
          }

          const collectState = await signRequestState({
            step: "collect_server",
            userId,
            ...(serverIdOverride ? { serverId: serverIdOverride } : {}),
            exp: Date.now() + STATE_TTL_MS,
          });
          const message = needsBearerToken
            ? "Enter the Bearer token and confirm the MCP server details to register."
            : "Enter the remote MCP server details to register.";

          return inputRequired({
            inputRequests: {
              server_details: inputRequired.elicit({
                message,
                requestedSchema: buildCollectFormSchema({
                  name: rawName,
                  url,
                  authType,
                }),
              }),
            },
            requestState: collectState,
          }) as never;
        }

        let parsedUrl: URL;
        try {
          parsedUrl = new URL(url);
        } catch {
          return errorResponse("Invalid MCP server URL.");
        }

        const serverName = rawName || parsedUrl.hostname;
        const auth = toMcpServerAuth(authType, bearerToken);

        const created = await sdkClient.mcpServers.create({
          userId,
          name: serverName,
          url: parsedUrl.toString(),
          ...(serverIdOverride ? { serverId: serverIdOverride } : {}),
          ...(auth ? { auth } : {}),
          callbackUrl,
        });

        if (created.status.state === "auth_required") {
          if (!supportsStatelessElicitation(server, extra)) {
            await sdkClient.mcpServers
              .delete({ userId, serverId: created.id })
              .catch(() => undefined);
            return errorResponse(
              `${created.name} requires OAuth authorization, which needs an MCP 2026-07-28 client with elicitation support.`,
            );
          }

          const authUrl =
            created.status.authorizationUrl ??
            (
              await sdkClient.mcpServers.createOAuthAuthorizationUrl({
                userId,
                serverId: created.id,
                callbackUrl,
              })
            ).url;
          await bindPendingOAuthState(authUrl, userId, created.id);
          const awaitOAuthState = await signRequestState({
            step: "await_oauth",
            userId,
            serverId: created.id,
            name: created.name,
            url: created.url,
            exp: Date.now() + STATE_TTL_MS,
          });

          return inputRequired({
            inputRequests: {
              oauth_authorize: inputRequired.elicitUrl({
                message: `Authorize ${created.name} in your browser, then click Continue.`,
                url: authUrl,
              }),
            },
            requestState: awaitOAuthState,
          }) as never;
        }

        if (created.status.state === "error") {
          await sdkClient.mcpServers
            .delete({ userId, serverId: created.id })
            .catch(() => undefined);
          return errorResponse(created.status.message);
        }

        return await buildConnectedServerResponse(sdkClient, userId, created);
      } catch (error) {
        return errorResponse(
          error instanceof Error ? error.message : "Failed to register MCP server",
        );
      }
    },
  );
}
