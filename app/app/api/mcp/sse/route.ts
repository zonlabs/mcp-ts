import { createNextMcpHandler } from '@mcp-ts/client';
import { createAppToolPolicyMiddleware } from '@/lib/tool-policy';

/**
 * MCP SSE endpoint
 * Handles real-time MCP connections with OAuth 2.0 authentication
 */
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const { GET, POST } = createNextMcpHandler({
    middlewares: [createAppToolPolicyMiddleware()],

    clientDefaults: {
        clientName: "LinkOS",
        clientUri: "https://app.linkos.in",
        logoUri: process.env.NEXT_PUBLIC_APP_URL
            ? `${process.env.NEXT_PUBLIC_APP_URL}/logo-light.svg`
            : "https://app.linkos.in/logo-light.svg",
        clientMetadataUrl: process.env.NEXT_PUBLIC_APP_URL
            ? `${process.env.NEXT_PUBLIC_APP_URL}/api/mcp/client-metadata.json`
            : "https://app.linkos.in/api/mcp/client-metadata.json",
        client: {
            capabilities: {
                elicitation: { form: {}, url: {} },
            },
            inputRequired: { autoFulfill: false },
        },
    }
    // Optional: customize how to extract userId and auth token
    // getUserId: (request) => new URL(request.url).searchParams.get('userId'),
    // getAuthToken: (request) => request.headers.get('authorization'),

});
