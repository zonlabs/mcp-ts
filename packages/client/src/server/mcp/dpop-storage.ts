import {
  DpopSession,
  generateDpopKeyPair,
  type DpopAlg,
  type DpopKeyPair,
} from '@modelcontextprotocol/client';
import type { StoredDpopKeyPair } from '../storage/types.js';

function algorithmParamsForDpop(alg: DpopAlg): RsaHashedImportParams | EcKeyImportParams | AlgorithmIdentifier {
  switch (alg) {
    case 'ES256': return { name: 'ECDSA', namedCurve: 'P-256' };
    case 'ES384': return { name: 'ECDSA', namedCurve: 'P-384' };
    case 'ES512': return { name: 'ECDSA', namedCurve: 'P-521' };
    case 'RS256': return { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
    case 'RS384': return { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-384' };
    case 'RS512': return { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-512' };
    case 'PS256': return { name: 'RSA-PSS', hash: 'SHA-256' };
    case 'PS384': return { name: 'RSA-PSS', hash: 'SHA-384' };
    case 'PS512': return { name: 'RSA-PSS', hash: 'SHA-512' };
    case 'EdDSA': return { name: 'Ed25519' };
    default: throw new Error(`Unsupported DPoP algorithm: ${String(alg)}`);
  }
}

export async function exportDpopKeyPair(keyPair: DpopKeyPair): Promise<StoredDpopKeyPair> {
  const [privateJwk, publicJwk] = await Promise.all([
    crypto.subtle.exportKey('jwk', keyPair.privateKey),
    crypto.subtle.exportKey('jwk', keyPair.publicKey),
  ]);
  return {
    privateJwk,
    publicJwk,
    thumbprint: keyPair.thumbprint,
    alg: keyPair.alg,
  };
}

export async function importDpopKeyPair(stored: StoredDpopKeyPair): Promise<DpopKeyPair> {
  const algorithm = algorithmParamsForDpop(stored.alg);
  const [privateKey, publicKey] = await Promise.all([
    crypto.subtle.importKey('jwk', stored.privateJwk, algorithm, false, ['sign']),
    crypto.subtle.importKey('jwk', stored.publicJwk, algorithm, true, ['verify']),
  ]);
  return {
    privateKey,
    publicKey,
    publicJwk: stored.publicJwk,
    thumbprint: stored.thumbprint,
    alg: stored.alg,
  };
}

export async function createOrLoadDpopSession(
  stored: StoredDpopKeyPair | null | undefined,
  alg?: DpopAlg,
): Promise<{ session: DpopSession; created?: StoredDpopKeyPair }> {
  if (stored?.privateJwk && stored?.publicJwk && stored?.alg && stored?.thumbprint) {
    const keyPair = await importDpopKeyPair(stored);
    const session = await DpopSession.create({ keyPair });
    return { session };
  }

  const keyPair = await generateDpopKeyPair({ ...(alg ? { alg } : {}), extractable: true });
  const serialized = await exportDpopKeyPair(keyPair);
  const nonExtractableKeyPair = await importDpopKeyPair(serialized);
  const session = await DpopSession.create({ keyPair: nonExtractableKeyPair });
  return { session, created: serialized };
}
