import { test, expect } from '@playwright/test';
import { AIAdapter } from '../../src/adapters/ai-adapter';
import { McpClient } from '../../src/server/mcp/client';
import { ToolRouter } from '../../src/shared/tool-router';

class MockMCPClient {
    private connected = true;
    private serverId = 'test-server';
    private sessionId = 'test-session';

    isConnected() {
        return this.connected;
    }

    get session() {
        return {
            serverId: this.serverId,
            serverName: this.serverId,
            sessionId: this.sessionId,
            serverUrl: 'http://test',
        };
    }

    async listTools() {
        return {
            tools: [
                {
                    name: 'test_tool',
                    description: 'A test tool',
                    inputSchema: {
                        type: 'object' as const,
                        properties: {
                            message: { type: 'string' as const }
                        },
                        required: ['message']
                    }
                }
            ]
        };
    }

    async callTool(name: string, args: Record<string, unknown>) {
        return {
            content: [{ type: 'text' as const, text: `Called ${name} with ${JSON.stringify(args)}` }]
        };
    }
}

test.describe('AIAdapter', () => {
    test('should transform tools correctly', async () => {
        const mockClient = new MockMCPClient() as unknown as McpClient;
        const adapter = new AIAdapter(mockClient);

        const tools = await adapter.getTools();

        expect(Object.keys(tools)).toHaveLength(1);
        expect(Object.keys(tools)[0]).toContain('tool_testserv_test_tool');
    });

    test('should use custom prefix', async () => {
        const mockClient = new MockMCPClient() as unknown as McpClient;
        const adapter = new AIAdapter(mockClient, { prefix: 'custom' });

        const tools = await adapter.getTools();

        expect(Object.keys(tools)[0]).toContain('tool_custom_test_tool');
    });

    test('should handle disconnected client', async () => {
        const mockClient = new MockMCPClient() as unknown as McpClient;
        (mockClient as any).connected = false;

        const adapter = new AIAdapter(mockClient);
        const tools = await adapter.getTools();

        expect(Object.keys(tools)).toHaveLength(0);
    });

    test('static getTools should work', async () => {
        const mockClient = new MockMCPClient() as unknown as McpClient;
        const tools = await AIAdapter.getTools(mockClient);

        expect(Object.keys(tools)).toHaveLength(1);
    });

    test('should namespace router-backed duplicate tool names per server', async () => {
        const createRouterClient = (serverId: string, serverName: string, sessionId: string) => ({
            isConnected: () => true,
            session: {
                serverId,
                serverName,
                sessionId,
                serverUrl: 'http://test',
            },
            listTools: async () => ({
                tools: [
                    {
                        name: 'duplicate_tool',
                        description: `Tool from ${serverName}`,
                        inputSchema: {
                            type: 'object' as const,
                            properties: {
                                message: { type: 'string' as const }
                            }
                        }
                    }
                ]
            }),
            callTool: async (name: string, args: Record<string, unknown>) => ({
                content: [{ type: 'text' as const, text: `${serverName}:${name}:${JSON.stringify(args)}` }]
            })
        });

        const alphaClient = createRouterClient('alpha-server', 'Alpha Server', 'alpha-session');
        const betaClient = createRouterClient('beta-server', 'Beta Server', 'beta-session');
        const router = new ToolRouter([alphaClient as any, betaClient as any], { pinnedTools: ['duplicate_tool'] });
        const adapter = new AIAdapter(
            { connections: { 'alpha-server': alphaClient as any, 'beta-server': betaClient as any } } as any,
            { toolRouter: router }
        );

        const tools = await adapter.getTools();
        const keys = Object.keys(tools);
        const duplicateKeys = keys.filter((k) => k.includes('duplicate_tool'));

        expect(duplicateKeys).toHaveLength(2);
        expect(new Set(duplicateKeys).size).toBe(2);

        const results = await Promise.all(
            duplicateKeys.map((key) => (tools[key] as any).execute({ message: key }))
        );

        const texts = results.map((result: any) => result.content[0].text);
        expect(texts).toContain('Alpha Server:duplicate_tool:{"message":"tool_alpha_session_duplicate_tool"}');
        expect(texts).toContain('Beta Server:duplicate_tool:{"message":"tool_beta_session_duplicate_tool"}');
    });

    test('should support deferLoading with clean tool names', async () => {
        const mockClient = new MockMCPClient() as unknown as McpClient;
        const adapter = new AIAdapter(mockClient, { deferLoading: true });

        const tools = await adapter.getTools();
        const toolKeys = Object.keys(tools);

        expect(toolKeys).toContain('test_tool');
        expect((tools['test_tool'] as any).deferLoading).toBe(true);

        const executionResult = await (tools['test_tool'] as any).execute({ message: 'hello' });
        expect(executionResult.content[0].text).toContain('Called test_tool with {"message":"hello"}');
    });

    test('should support ToolRouter with deferLoading: true and direct execution', async () => {
        const mockClient = new MockMCPClient() as unknown as McpClient;
        const router = new ToolRouter([mockClient as any], { pinnedTools: ['test_tool'] });
        const adapter = new AIAdapter(mockClient, { toolRouter: router, deferLoading: true });

        const tools = await adapter.getTools();
        const toolKeys = Object.keys(tools);

        expect(toolKeys).toContain('test_tool');
        expect((tools['test_tool'] as any).deferLoading).toBe(false);

        const executionResult = await (tools['test_tool'] as any).execute({ message: 'hello from deferLoading' });
        expect(executionResult.content[0].text).toContain('Called test_tool with {"message":"hello from deferLoading"}');
    });

    test('ToolRouter with deferLoading: true respects pinnedTools as non-deferred', async () => {
        const mockClient = new MockMCPClient() as unknown as McpClient;
        const router = new ToolRouter([mockClient as any], {
            pinnedTools: ['test_tool'],
        });
        const adapter = new AIAdapter(mockClient, { toolRouter: router, deferLoading: true });

        const tools = await adapter.getTools();
        expect((tools['test_tool'] as any).deferLoading).toBe(false);
    });
});

