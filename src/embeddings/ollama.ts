import type { QueryEmbeddingProvider } from "./provider.ts";

export const DEFAULT_OLLAMA_TIMEOUT_MS = 3000;

export const QWEN3_QUERY_INSTRUCTION =
  "Instruct: Given a search query, retrieve relevant conversation passages that answer the query\nQuery: ";

export type OllamaEmbeddingProviderOptions = {
  baseUrl: string;
  model: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

export function formatOllamaQueryInput(model: string, query: string): string {
  if (model.toLowerCase().includes("qwen3-embedding")) {
    return `${QWEN3_QUERY_INSTRUCTION}${query}`;
  }
  return query;
}

function normalizeModelName(name: string): string {
  return name.endsWith(":latest") ? name.slice(0, -":latest".length) : name;
}

function modelMatches(requested: string, candidate: string): boolean {
  if (requested === candidate) {
    return true;
  }
  return normalizeModelName(requested) === normalizeModelName(candidate);
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function isFiniteNumberArray(value: unknown): value is number[] {
  if (!Array.isArray(value)) {
    return false;
  }
  for (const item of value) {
    if (typeof item !== "number" || !Number.isFinite(item)) {
      return false;
    }
  }
  return true;
}

export class OllamaEmbeddingProvider implements QueryEmbeddingProvider {
  readonly model: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OllamaEmbeddingProviderOptions) {
    this.model = options.model;
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_OLLAMA_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async isAvailable(): Promise<boolean> {
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/tags`, {
        method: "GET",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        return false;
      }
      const body: unknown = await response.json();
      if (typeof body !== "object" || body === null) {
        return false;
      }
      const models = (body as { models?: unknown }).models;
      if (!Array.isArray(models)) {
        return false;
      }
      for (const entry of models) {
        if (typeof entry !== "object" || entry === null) {
          continue;
        }
        const record = entry as { name?: unknown; model?: unknown };
        const names = [record.name, record.model].filter(
          (value): value is string => typeof value === "string",
        );
        for (const name of names) {
          if (modelMatches(this.model, name)) {
            return true;
          }
        }
      }
      return false;
    } catch {
      return false;
    }
  }

  async embed(texts: readonly string[]): Promise<Float32Array[]> {
    if (texts.length === 0) {
      return [];
    }
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/api/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: this.model, input: texts }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Ollama embedding request failed for model ${this.model}: ${message}`, {
        cause: error,
      });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(
        `Ollama embedding request failed with HTTP ${response.status}${text.length > 0 ? `: ${text}` : ""}`,
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Ollama embedding response was not valid JSON: ${message}`, {
        cause: error,
      });
    }
    if (typeof body !== "object" || body === null) {
      throw new Error("Ollama embedding response body must be an object");
    }
    const embeddings = (body as { embeddings?: unknown }).embeddings;
    if (!Array.isArray(embeddings)) {
      throw new Error("Ollama embedding response is missing embeddings array");
    }
    if (embeddings.length !== texts.length) {
      throw new Error(
        `Ollama embedding count mismatch: expected ${texts.length}, received ${embeddings.length}`,
      );
    }
    const vectors: Float32Array[] = [];
    for (const embedding of embeddings) {
      if (!isFiniteNumberArray(embedding)) {
        throw new Error("Ollama embedding response contains non-finite or non-numeric values");
      }
      vectors.push(Float32Array.from(embedding));
    }
    return vectors;
  }

  async embedQuery(query: string): Promise<Float32Array> {
    const vectors = await this.embed([formatOllamaQueryInput(this.model, query)]);
    const first = vectors[0];
    if (first === undefined) {
      throw new Error("Ollama embedQuery returned no vector");
    }
    return first;
  }
}
