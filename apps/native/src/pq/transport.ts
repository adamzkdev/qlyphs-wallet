/** Bounded reads of attestation data: a reply past its limit is refused before it is parsed. The URL
 * is the caller's own configuration, never dapp input. */
import { requireThat } from '../../../../packages/native/src/codec.ts';
import { MAX_PROOF_BYTES } from './checkpoint.ts';
/** How long an attestation read waits without a `signal` of its own: 15 s, what the wallet gives its
 * other reads. */
export const READ_MS = 15_000;
/** The JSON at `url`, refused past `limit` bytes: a whole proof by default, a view bundle's bound
 * (MAX_VIEW_BUNDLE_BYTES) for a view. Without a `signal` it waits at most READ_MS. `headers` go with
 * the request. */
export async function boundedJson(
  url: string,
  signal?: AbortSignal,
  limit: number = MAX_PROOF_BYTES,
  headers?: Record<string, string>,
): Promise<unknown> {
  const response = await fetch(url, {
    signal: signal ?? AbortSignal.timeout(READ_MS),
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    ...(headers ? { headers } : {}),
  });
  requireThat(response.ok && response.body, 'attestation endpoint unavailable');
  const length = response.headers.get('content-length');
  requireThat(length === null || Number(length) <= limit, 'attestation response too large');
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      requireThat(bytes <= limit, 'attestation response limit');
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  const out = new Uint8Array(bytes);
  let offset = 0;
  for (const b of chunks) {
    out.set(b, offset);
    offset += b.length;
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(out)) as unknown;
}
