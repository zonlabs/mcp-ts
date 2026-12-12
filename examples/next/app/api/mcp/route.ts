import { createNextMcpHandler } from "@mcp-ts/client";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const handler = createNextMcpHandler({
  clientDefaults: {
    clientName: "next-example",
    client: {
      capabilities: {
        elicitation: { form: {}, url: {} },
      },
      inputRequired: { autoFulfill: false },
    },
  },
});

export async function GET(req: Request) {
  return (handler.GET as (...args: unknown[]) => Promise<Response>)(req);
}

export async function POST(req: Request) {
  return (handler.POST as (...args: unknown[]) => Promise<Response>)(req);
}
