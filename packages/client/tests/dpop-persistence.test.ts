import { test, expect } from '@playwright/test';
import { StorageOAuthClientProvider } from '../src/server/mcp/storage-oauth-provider';
import { createOrLoadDpopSession } from '../src/server/mcp/dpop-storage';
import { MemoryStorageBackend } from '../src/server/storage/memory-backend';

test.describe('StorageOAuthClientProvider DPoP persistence', () => {
  test('persists and rehydrates DPoP keypair across provider instances and clears on invalidateCredentials(all)', async () => {
    const store = new MemoryStorageBackend();
    await store.create({
      sessionId: 'sess-dpop',
      userId: 'user-dpop',
      serverId: 'srv-dpop',
      serverUrl: 'https://mcp.example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      createdAt: Date.now(),
      status: 'auth_required',
    });

    const providerA = new StorageOAuthClientProvider({
      userId: 'user-dpop',
      serverId: 'srv-dpop',
      sessionId: 'sess-dpop',
      redirectUrl: 'https://app.example.com/callback',
      sessionStore: store,
      dpop: true,
    });

    // Concurrent calls on a cold provider must share the same generated keypair
    const [sessionA1, sessionA2] = await Promise.all([providerA.dpop!(), providerA.dpop!()]);
    expect(sessionA1).toBeDefined();
    expect(sessionA2).toBeDefined();
    expect(sessionA2!.thumbprint).toBe(sessionA1!.thumbprint);

    // Non-credential get() must not leak dpop keypair
    const publicSession = await store.get('user-dpop', 'sess-dpop');
    expect(publicSession?.dpop).toBeUndefined();

    // Second provider simulating a cold start / different replica loads the same thumbprint
    const providerB = new StorageOAuthClientProvider({
      userId: 'user-dpop',
      serverId: 'srv-dpop',
      sessionId: 'sess-dpop',
      redirectUrl: 'https://app.example.com/callback',
      sessionStore: store,
      dpop: true,
    });

    const sessionB = await providerB.dpop!();
    expect(sessionB).toBeDefined();
    expect(sessionB!.thumbprint).toBe(sessionA1!.thumbprint);
    expect(sessionB!.alg).toBe(sessionA1!.alg);

    // Proof signing works after rehydration
    const proof = await sessionB!.buildProof({ htm: 'POST', htu: 'https://mcp.example.com/mcp' });
    expect(proof.split('.')).toHaveLength(3);

    // clearCredentials() removes dpop without deleting the session row
    await store.clearCredentials('user-dpop', 'sess-dpop');
    expect((await store.getCredentials('user-dpop', 'sess-dpop'))?.dpop).toBeNull();
    expect(await store.get('user-dpop', 'sess-dpop')).not.toBeNull();

    // invalidateCredentials('all') removes the session
    await providerB.invalidateCredentials('all');
    expect(await store.getCredentials('user-dpop', 'sess-dpop')).toBeNull();
  });

  test('round-trips non-default DPoP algorithm (PS256) and rejects unsupported alg', async () => {
    const { session: created, created: serialized } = await createOrLoadDpopSession(undefined, 'PS256');
    expect(serialized?.alg).toBe('PS256');

    const { session: reloaded } = await createOrLoadDpopSession(serialized);
    expect(reloaded.thumbprint).toBe(created.thumbprint);
    expect(reloaded.alg).toBe('PS256');
    const proof = await reloaded.buildProof({ htm: 'GET', htu: 'https://mcp.example.com/mcp' });
    expect(proof.split('.')).toHaveLength(3);

    await expect(
      createOrLoadDpopSession({ ...serialized!, alg: 'HS256' as any })
    ).rejects.toThrow(/Unsupported DPoP algorithm/);
  });
});
