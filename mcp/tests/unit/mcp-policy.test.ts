import { beforeEach, describe, expect, it } from "vitest";
import { policyManager } from "../../src/core/policy";
import { createAppToolPolicyMiddleware } from "../../../app/lib/tool-policy";

describe("McpPolicyManager", () => {
  beforeEach(() => {
    // Reset internal state for clean testing
    policyManager.reset();
  });

  it("registers tool tags correctly", () => {
    policyManager.registerToolTags("test_tool", ["admin", "custom"]);
    const requiredScope = policyManager.getRequiredScope("test_tool");
    expect(requiredScope).toBe("mcp:tools:admin");
  });

  it("defaults to mcp:tools:execute if no tags or unrecognized tags are specified", () => {
    policyManager.registerToolTags("standard_tool", ["unknown"]);
    expect(policyManager.getRequiredScope("standard_tool")).toBe("mcp:tools:execute");

    policyManager.registerToolTags("no_tag_tool", []);
    expect(policyManager.getRequiredScope("no_tag_tool")).toBe("mcp:tools:execute");

    expect(policyManager.getRequiredScope("unregistered_tool")).toBe("mcp:tools:execute");
  });

  it("resolves required scopes correctly based on tags", () => {
    policyManager.registerToolTags("admin_tool", ["admin"]);
    policyManager.registerToolTags("read_tool", ["read"]);
    policyManager.registerToolTags("exec_tool", ["execute"]);

    expect(policyManager.getRequiredScope("admin_tool")).toBe("mcp:tools:admin");
    expect(policyManager.getRequiredScope("read_tool")).toBe("mcp:tools:read");
    expect(policyManager.getRequiredScope("exec_tool")).toBe("mcp:tools:execute");
  });

  it("enforces visibility based on scopes", () => {
    policyManager.registerToolTags("admin_tool", ["admin"]);

    // Missing required scope
    expect(policyManager.isToolVisible("admin_tool", ["mcp:tools:read"])).toBe(false);

    // Has required scope
    expect(policyManager.isToolVisible("admin_tool", ["mcp:tools:admin"])).toBe(true);
  });

  it("supports dynamic disable and enable by key", () => {
    policyManager.registerToolTags("test_tool", ["read"]);

    // Visible initially
    expect(policyManager.isToolVisible("test_tool", ["mcp:tools:read"])).toBe(true);

    // Disable key
    policyManager.disableKey("tool:test_tool");
    expect(policyManager.isToolVisible("test_tool", ["mcp:tools:read"])).toBe(false);

    // Enable key
    policyManager.enableKey("tool:test_tool");
    expect(policyManager.isToolVisible("test_tool", ["mcp:tools:read"])).toBe(true);
  });

  it("supports dynamic disable and enable by tag", () => {
    policyManager.registerToolTags("tool_1", ["admin"]);
    policyManager.registerToolTags("tool_2", ["admin"]);

    // Both visible initially
    expect(policyManager.isToolVisible("tool_1", ["mcp:tools:admin"])).toBe(true);
    expect(policyManager.isToolVisible("tool_2", ["mcp:tools:admin"])).toBe(true);

    // Disable tag
    policyManager.disableTag("admin");
    expect(policyManager.isToolVisible("tool_1", ["mcp:tools:admin"])).toBe(false);
    expect(policyManager.isToolVisible("tool_2", ["mcp:tools:admin"])).toBe(false);

    // Enable tag
    policyManager.enableTag("admin");
    expect(policyManager.isToolVisible("tool_1", ["mcp:tools:admin"])).toBe(true);
    expect(policyManager.isToolVisible("tool_2", ["mcp:tools:admin"])).toBe(true);
  });
});

describe("createAppToolPolicyMiddleware", () => {
  const middleware = createAppToolPolicyMiddleware();
  const sampleTools = [{ name: "list_issues" }, { name: "delete_repo" }, { name: "get_me" }];

  it("allows all tools when no policy metadata is present", async () => {
    const listed = await middleware.onListTools!(
      { serverId: "github", session: {} } as never,
      async () => ({ tools: sampleTools }),
    );
    expect(listed.tools).toEqual(sampleTools);

    const called = await middleware.onCallTool!(
      { serverId: "github", toolName: "delete_repo", session: {} } as never,
      async () => ({ content: [{ type: "text", text: "ok" }] }),
    );
    expect(called).toEqual({ content: [{ type: "text", text: "ok" }] });
  });

  it("blocks denied tools by plain name or namespaced id", async () => {
    const session = {
      serverId: "github",
      metadata: {
        toolPolicy: JSON.stringify({
          mode: "denylist",
          toolIds: ["delete_repo", "github::get_me"],
        }),
      },
    };

    const listed = await middleware.onListTools!(
      { serverId: "github", session } as never,
      async () => ({ tools: sampleTools }),
    );
    expect(listed.tools).toEqual([{ name: "list_issues" }]);

    await expect(
      middleware.onCallTool!(
        { serverId: "github", toolName: "delete_repo", session } as never,
        async () => ({ content: [] }),
      ),
    ).rejects.toThrow(/blocked by your MCP tool access policy \(denylist\)/);

    await expect(
      middleware.onCallTool!(
        { serverId: "github", toolName: "get_me", session } as never,
        async () => ({ content: [] }),
      ),
    ).rejects.toThrow(/blocked by your MCP tool access policy \(denylist\)/);
  });

  it("restricts to allowed tools in allowlist mode", async () => {
    const session = {
      serverId: "github",
      metadata: {
        toolPolicy: JSON.stringify({
          mode: "allowlist",
          toolIds: ["github::list_issues"],
        }),
      },
    };

    const listed = await middleware.onListTools!(
      { serverId: "github", session } as never,
      async () => ({ tools: sampleTools }),
    );
    expect(listed.tools).toEqual([{ name: "list_issues" }]);

    await expect(
      middleware.onCallTool!(
        { serverId: "github", toolName: "delete_repo", session } as never,
        async () => ({ content: [] }),
      ),
    ).rejects.toThrow(/blocked by your MCP tool access policy \(allowlist\)/);

    const allowed = await middleware.onCallTool!(
      { serverId: "github", toolName: "list_issues", session } as never,
      async () => ({ content: [{ type: "text", text: "ok" }] }),
    );
    expect(allowed).toEqual({ content: [{ type: "text", text: "ok" }] });
  });
});
