/** Bound buffered JSON/request bodies; check actual bytes, not just Content-Length. */
export const MAX_PROXY_BODY = 8 * 1024 * 1024;

export class BodyTooLargeError extends Error {}

export async function readLimitedBody(body: ReadableStream<Uint8Array> | null): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PROXY_BODY) {
        await reader.cancel();
        throw new BodyTooLargeError("Body exceeds proxy buffer limit");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
