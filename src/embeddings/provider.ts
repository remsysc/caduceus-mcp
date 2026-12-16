import type { EmbeddingProvider } from "../domain/types.ts";

export type { EmbeddingProvider } from "../domain/types.ts";

export type QueryEmbeddingProvider = EmbeddingProvider & {
  embedQuery?(query: string): Promise<Float32Array>;
};

export function encodeFloat32Vector(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
}

export function decodeFloat32Vector(blob: Uint8Array, dimensions: number): Float32Array {
  const expectedByteLength = dimensions * 4;
  if (!Number.isSafeInteger(dimensions) || dimensions < 0) {
    throw new RangeError(`Invalid embedding dimensions: ${dimensions}`);
  }
  if (blob.byteLength !== expectedByteLength) {
    throw new RangeError(
      `Embedding blob byteLength ${blob.byteLength} does not match ${expectedByteLength} for ${dimensions} dimensions`,
    );
  }
  if (blob.byteOffset % 4 === 0) {
    return new Float32Array(blob.buffer, blob.byteOffset, dimensions);
  }
  const aligned = new Uint8Array(expectedByteLength);
  aligned.set(blob);
  return new Float32Array(aligned.buffer, 0, dimensions);
}
