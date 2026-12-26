import { NextResponse } from 'next/server';

export interface VerifyKeyResult {
  valid: boolean;
  label?: string | null;
  usage?: number | null;
  limit?: number | null;
  remaining?: number | null;
  totalCredits?: number | null;
  totalUsage?: number | null;
  accountBalance?: number | null;
  isFreeTier?: boolean;
  rateLimit?: {
    requests?: number;
    interval?: string;
  } | null;
  error?: string;
}

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({}));
    const apiKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';

    if (!apiKey) {
      return NextResponse.json(
        { valid: false, error: 'OpenRouter API key is required' },
        { status: 400 }
      );
    }

    const headers = {
      Authorization: `Bearer ${apiKey}`,
      'HTTP-Referer': process.env.NEXT_PUBLIC_APP_URL || 'https://app.linkos.in',
      'X-Title': 'LinkOS',
    };

    const [response, creditsRes] = await Promise.all([
      fetch('https://openrouter.ai/api/v1/auth/key', { method: 'GET', headers }),
      fetch('https://openrouter.ai/api/v1/credits', { method: 'GET', headers }).catch(() => null),
    ]);

    const data = await response.json().catch(() => null);

    if (!response.ok) {
      const status = response.status;
      let errorMsg = 'Failed to verify API key';

      if (status === 401) {
        errorMsg = 'Invalid API key. Please check the key in OpenRouter.';
      } else if (data?.error?.message) {
        errorMsg = data.error.message;
      }

      return NextResponse.json(
        { valid: false, error: errorMsg },
        { status: response.status }
      );
    }

    const keyData = data?.data || {};
    const usage = typeof keyData.usage === 'number' ? keyData.usage : null;
    const limit = typeof keyData.limit === 'number' ? keyData.limit : null;
    const remaining =
      typeof keyData.limit_remaining === 'number'
        ? keyData.limit_remaining
        : limit !== null && usage !== null
          ? Math.max(0, limit - usage)
          : null;

    let totalCredits: number | null = null;
    let totalUsage: number | null = null;
    let accountBalance: number | null = null;

    if (creditsRes?.ok) {
      const creditsData = await creditsRes.json().catch(() => null);
      const c = creditsData?.data;
      if (typeof c?.total_credits === 'number') totalCredits = c.total_credits;
      if (typeof c?.total_usage === 'number') totalUsage = c.total_usage;
      if (totalCredits !== null && totalUsage !== null) {
        accountBalance = Math.max(0, totalCredits - totalUsage);
      }
    }

    return NextResponse.json<VerifyKeyResult>({
      valid: true,
      label: keyData.label || null,
      usage,
      limit,
      remaining,
      totalCredits,
      totalUsage,
      accountBalance,
      isFreeTier: Boolean(keyData.is_free_tier),
      rateLimit: keyData.rate_limit || null,
    });
  } catch (err: any) {
    console.error('[Verify API Key] Error:', err);
    return NextResponse.json(
      { valid: false, error: err?.message || 'Network error verifying key' },
      { status: 500 }
    );
  }
}
