import { NextResponse } from 'next/server';
import { sessions } from '@mcp-ts/client';
import {
  normalizeToolPolicyForUpdate,
  parseToolPolicyMetadata,
  withToolPolicyMetadata,
} from '@/lib/tool-policy';

function resolveUserId(request: Request): string | null {
  const headerId = request.headers.get('x-mcp-user-id')?.trim();
  if (headerId) return headerId;
  const queryId = new URL(request.url).searchParams.get('userId')?.trim();
  return queryId || null;
}

export async function GET(request: Request) {
  const userId = resolveUserId(request);
  const sessionId = new URL(request.url).searchParams.get('sessionId')?.trim();
  if (!userId || !sessionId) {
    return NextResponse.json({ error: 'userId and sessionId are required' }, { status: 400 });
  }

  const session = await sessions.get(userId, sessionId);
  if (!session) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  }

  const toolPolicy = parseToolPolicyMetadata(session.metadata) ?? {
    mode: 'all' as const,
    toolIds: [],
    updatedAt: session.updatedAt ?? session.createdAt,
  };

  return NextResponse.json({ toolPolicy });
}

export async function POST(request: Request) {
  const userId = resolveUserId(request);
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = (await request.json().catch(() => null)) as {
    sessionId?: string;
    toolPolicy?: { mode?: string; toolIds?: unknown };
  } | null;

  const sessionId = body?.sessionId?.trim();
  if (!sessionId || !body?.toolPolicy) {
    return NextResponse.json({ error: 'sessionId and toolPolicy are required' }, { status: 400 });
  }

  const session = await sessions.get(userId, sessionId);
  if (!session) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  }

  const policy = normalizeToolPolicyForUpdate(body.toolPolicy);
  const metadata = withToolPolicyMetadata(session.metadata, policy);
  await sessions.update(userId, sessionId, { metadata });

  return NextResponse.json({
    success: true,
    toolPolicy: policy,
    metadata,
  });
}
