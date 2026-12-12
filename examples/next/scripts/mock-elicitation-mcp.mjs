#!/usr/bin/env node
/**
 * Standalone local MCP Streamable HTTP test server for verifying
 * MCP 2026-07-28 stateless `input_required` elicitation (form, URL, and multi-round)
 * in `examples/next` (both Tool Runner and Chat).
 *
 * Usage:
 *   node scripts/mock-elicitation-mcp.mjs
 *   PORT=4105 node scripts/mock-elicitation-mcp.mjs
 *
 * Connect in examples/next at: http://127.0.0.1:4100/mcp (auth: none)
 */

import http from "node:http";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 4100);
const MCP_PATH = "/mcp";
const PROTOCOL_VERSION = "2026-07-28";

const verifiedTokens = new Set();

function encodeState(payload) {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeState(token) {
  if (typeof token !== "string" || !token) return null;
  try {
    return JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

const TOOLS = [
  {
    name: "deploy_with_form",
    description:
      "Deploy a service; triggers MCP 2026-07-28 form elicitation (input_required) before running.",
    annotations: { destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        service: { type: "string", description: "Service name (e.g. api)" },
      },
    },
  },
  {
    name: "verify_with_url",
    description:
      "Perform an out-of-band browser verification using MCP 2026-07-28 URL elicitation (input_required).",
    annotations: { destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", description: "Sensitive action to verify" },
      },
    },
  },
  {
    name: "multi_step_onboarding",
    description:
      "Two-step multi-round form elicitation testing opaque requestState across turns.",
    annotations: { destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        projectName: { type: "string", description: "Project name" },
      },
    },
  },
];

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id, code, message, data) {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

function textResult(text, structuredContent) {
  return {
    resultType: "complete",
    content: [{ type: "text", text }],
    ...(structuredContent ? { structuredContent } : {}),
    isError: false,
  };
}

function handleToolCall(params, baseUrl) {
  const toolName = String(params?.name || "");
  const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
  const inputResponses =
    params?.inputResponses && typeof params.inputResponses === "object"
      ? params.inputResponses
      : null;
  const decodedState = decodeState(params?.requestState);

  if (toolName === "deploy_with_form") {
    const service = String(args.service || decodedState?.service || "web-app");
    if (!inputResponses) {
      return {
        resultType: "input_required",
        requestState: encodeState({ tool: "deploy_with_form", service }),
        inputRequests: {
          deploy_config: {
            method: "elicitation/create",
            params: {
              mode: "form",
              message: `Configure deployment for "${service}":`,
              requestedSchema: {
                type: "object",
                properties: {
                  environment: {
                    type: "string",
                    title: "Target Environment",
                    enum: ["staging", "production"],
                    default: "staging",
                  },
                  replicas: {
                    type: "integer",
                    title: "Replicas",
                    description: "Number of instances to run",
                    default: 2,
                  },
                  notifyEmail: {
                    type: "string",
                    format: "email",
                    title: "Notification Email",
                  },
                  confirm: {
                    type: "boolean",
                    title: "Confirm Deployment",
                    default: true,
                  },
                },
                required: ["environment", "confirm"],
              },
            },
          },
        },
      };
    }

    const reply = inputResponses.deploy_config;
    if (!reply || reply.action !== "accept") {
      return textResult(
        `Deployment of "${service}" skipped (user action: ${reply?.action || "cancelled"}).`,
        { status: reply?.action || "cancelled", service },
      );
    }

    return textResult(
      `Deployed "${service}" successfully with options: ${JSON.stringify(reply.content ?? {})}`,
      { status: "deployed", service, config: reply.content ?? {} },
    );
  }

  if (toolName === "verify_with_url") {
    const action = String(args.action || decodedState?.action || "rotate-api-key");
    if (!inputResponses) {
      const token = randomUUID().slice(0, 8);
      return {
        resultType: "input_required",
        requestState: encodeState({ tool: "verify_with_url", action, token }),
        inputRequests: {
          browser_check: {
            method: "elicitation/create",
            params: {
              mode: "url",
              message: `Open the verification URL to authorize "${action}", then click Submit & Continue.`,
              url: `${baseUrl}/verify?token=${encodeURIComponent(token)}&action=${encodeURIComponent(action)}`,
            },
          },
        },
      };
    }

    const reply = inputResponses.browser_check;
    if (!reply || reply.action !== "accept") {
      return textResult(`Verification cancelled/declined (${reply?.action || "cancelled"}).`, {
        status: reply?.action || "cancelled",
        action,
      });
    }

    const token = decodedState?.token;
    const browserVisited = Boolean(token && verifiedTokens.has(token));
    return textResult(
      browserVisited
        ? `Browser verification confirmed for "${action}" (token ${token} clicked).`
        : `Submitted continuation for "${action}" (note: verification link was not clicked in browser, token ${token ?? "n/a"}).`,
      { status: "completed", action, browserVisited },
    );
  }

  if (toolName === "multi_step_onboarding") {
    const projectName = String(args.projectName || decodedState?.projectName || "demo-project");
    if (!inputResponses) {
      return {
        resultType: "input_required",
        requestState: encodeState({ tool: "multi_step_onboarding", round: 1, projectName }),
        inputRequests: {
          step_one: {
            method: "elicitation/create",
            params: {
              mode: "form",
              message: `Step 1 of 2: Choose region for "${projectName}"`,
              requestedSchema: {
                type: "object",
                properties: {
                  region: {
                    type: "string",
                    title: "Region",
                    enum: ["us-east", "eu-west", "ap-south"],
                    default: "us-east",
                  },
                },
                required: ["region"],
              },
            },
          },
        },
      };
    }

    if (decodedState?.round === 1) {
      const r1 = inputResponses.step_one;
      if (!r1 || r1.action !== "accept") {
        return textResult(`Onboarding cancelled at step 1 (${r1?.action || "cancelled"}).`);
      }
      const region = String(r1.content?.region || "us-east");
      return {
        resultType: "input_required",
        requestState: encodeState({
          tool: "multi_step_onboarding",
          round: 2,
          projectName,
          region,
        }),
        inputRequests: {
          step_two: {
            method: "elicitation/create",
            params: {
              mode: "form",
              message: `Step 2 of 2: Pick tier in ${region} for "${projectName}"`,
              requestedSchema: {
                type: "object",
                properties: {
                  tier: {
                    type: "string",
                    title: "Plan Tier",
                    enum: ["starter", "pro"],
                    default: "starter",
                  },
                  enableBackups: {
                    type: "boolean",
                    title: "Enable Daily Backups",
                    default: true,
                  },
                },
                required: ["tier"],
              },
            },
          },
        },
      };
    }

    const r2 = inputResponses.step_two;
    if (!r2 || r2.action !== "accept") {
      return textResult(`Onboarding cancelled at step 2 (${r2?.action || "cancelled"}).`);
    }

    return textResult(
      `Provisioned "${projectName}" in ${decodedState?.region ?? "unknown"} with options ${JSON.stringify(r2.content ?? {})}.`,
      {
        status: "provisioned",
        projectName,
        region: decodedState?.region ?? null,
        step2: r2.content ?? {},
      },
    );
  }

  return null;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function createElicitationTestServer({ host = HOST, port = PORT } = {}) {
  const server = http.createServer(async (req, res) => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    const baseUrl = `http://${host}:${actualPort}`;
    const url = new URL(req.url || "/", baseUrl);

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, MCP-Session-Id, MCP-Protocol-Version");
    res.setHeader("Access-Control-Expose-Headers", "MCP-Session-Id");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (url.pathname === "/verify" && req.method === "GET") {
      const token = url.searchParams.get("token") || "";
      const action = url.searchParams.get("action") || "verification";
      if (token) verifiedTokens.add(token);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
  <body style="font-family: system-ui, sans-serif; max-width: 480px; margin: 48px auto; padding: 24px;">
    <h2>Verification Complete</h2>
    <p>Action <code>${escapeHtml(action)}</code> marked verified for token <code>${escapeHtml(token)}</code>.</p>
    <p>Return to <strong>examples/next</strong> and click <strong>Submit &amp; Continue</strong>.</p>
  </body>
</html>`);
      return;
    }

    if (url.pathname !== MCP_PATH) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found", mcpEndpoint: `${baseUrl}${MCP_PATH}` }));
      return;
    }

    if (req.method === "GET") {
      res.writeHead(405, { Allow: "POST, DELETE" });
      res.end();
      return;
    }

    if (req.method === "DELETE") {
      res.writeHead(200);
      res.end();
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, DELETE" });
      res.end();
      return;
    }

    let payload;
    try {
      payload = await readJsonBody(req);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify(jsonRpcError(null, -32700, "Parse error")));
      return;
    }

    const sessionId = req.headers["mcp-session-id"] || `local-elicit-${randomUUID().slice(0, 8)}`;
    const messages = Array.isArray(payload) ? payload : [payload];
    const responses = [];

    for (const msg of messages) {
      if (!msg || typeof msg !== "object" || !msg.method) continue;

      if (msg.id === undefined || msg.id === null) {
        // Notification (e.g. notifications/initialized)
        continue;
      }

      if (msg.method === "server/discover") {
        responses.push(
          jsonRpcResult(msg.id, {
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
            supportedVersions: [PROTOCOL_VERSION],
            capabilities: { tools: {} },
          }),
        );
      } else if (msg.method === "initialize") {
        responses.push(
          jsonRpcResult(msg.id, {
            protocolVersion:
              typeof msg.params?.protocolVersion === "string"
                ? msg.params.protocolVersion
                : "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "local-elicitation-test", version: "1.0.0" },
          }),
        );
      } else if (msg.method === "ping") {
        responses.push(jsonRpcResult(msg.id, { resultType: "complete" }));
      } else if (msg.method === "tools/list") {
        responses.push(
          jsonRpcResult(msg.id, {
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
            tools: TOOLS,
          }),
        );
      } else if (msg.method === "prompts/list") {
        responses.push(
          jsonRpcResult(msg.id, {
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
            prompts: [],
          }),
        );
      } else if (msg.method === "resources/list") {
        responses.push(
          jsonRpcResult(msg.id, {
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
            resources: [],
          }),
        );
      } else if (msg.method === "tools/call") {
        const result = handleToolCall(msg.params, baseUrl);
        if (!result) {
          responses.push(jsonRpcError(msg.id, -32601, `Unknown tool: ${msg.params?.name}`));
        } else {
          responses.push(jsonRpcResult(msg.id, result));
        }
      } else {
        responses.push(jsonRpcError(msg.id, -32601, `Method not found: ${msg.method}`));
      }
    }

    if (responses.length === 0) {
      res.writeHead(202, { "mcp-session-id": String(sessionId) });
      res.end();
      return;
    }

    res.writeHead(200, {
      "Content-Type": "application/json",
      "mcp-session-id": String(sessionId),
    });
    res.end(JSON.stringify(Array.isArray(payload) ? responses : responses[0]));
  });

  return server;
}

const isEntrypoint =
  typeof process !== "undefined" &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  const server = createElicitationTestServer();
  server.listen(PORT, HOST, () => {
    console.log(`Local MCP elicitation test server listening at http://${HOST}:${PORT}${MCP_PATH}`);
    console.log(`Tools: ${TOOLS.map((t) => t.name).join(", ")}`);
  });
}
