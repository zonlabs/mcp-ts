import { beforeEach, describe, expect, it, vi } from "vitest";

const mockMcpInstance = { registerTool: vi.fn() };
const {
  mockRegisterMcpCoreTools,
  mockRegisterMcpServerTool,
  mockCreateInstrumentedMcpServer,
} = vi.hoisted(() => ({
  mockRegisterMcpCoreTools: vi.fn(),
  mockRegisterMcpServerTool: vi.fn(),
  mockCreateInstrumentedMcpServer: vi.fn(() => mockMcpInstance),
}));

vi.mock("../../src/core/instrumentation", () => ({
  createInstrumentedMcpServer: mockCreateInstrumentedMcpServer,
  LINKOS_SERVER_ID: "linkos",
}));

vi.mock("../../src/core/mcp-core-tools", () => ({
  registerMcpCoreTools: mockRegisterMcpCoreTools,
  setMcpServerEra: vi.fn(),
}));

vi.mock("../../src/core/register-mcp-server", () => ({
  registerMcpServerTool: mockRegisterMcpServerTool,
}));

describe("createMcpServer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("creates instrumented server and registers core and server-registration tools", async () => {
    const { createMcpServer } = await import("../../src/core/server");

    const server = createMcpServer();

    expect(mockCreateInstrumentedMcpServer).toHaveBeenCalledWith({
      name: "linkos",
      version: "1.0.4",
    });
    expect(server).toBe(mockMcpInstance);
    expect(mockRegisterMcpCoreTools).toHaveBeenCalledWith(mockMcpInstance);
    expect(mockRegisterMcpServerTool).toHaveBeenCalledWith(mockMcpInstance);
  });
});
