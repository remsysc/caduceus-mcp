export type MemoryScope =
  | { kind: "global-memory" }
  | { kind: "global-user" }
  | { kind: "project-memory"; projectId: string };

export type MemoryMutation =
  | { action: "add"; scope: MemoryScope; text: string; expectedSha256?: string }
  | { action: "replace"; scope: MemoryScope; oldText: string; newText: string; expectedSha256?: string }
  | { action: "remove"; scope: MemoryScope; oldText: string; expectedSha256?: string };

export type MemoryErrorCode = "CAPACITY_EXCEEDED" | "CONFLICT" | "NOT_FOUND" | "INVALID_INPUT";

export type MemoryResult =
  | { ok: true; charsUsed: number; charsLimit: number; sha256: string; content: string }
  | {
      ok: false;
      code: MemoryErrorCode;
      charsUsed: number;
      charsLimit: number;
      sha256: string;
      message: string;
    };

export type SessionMessageRole = "user" | "assistant" | "tool";

export type SessionMessage = {
  threadId: string;
  projectId: string;
  title: string;
  position: number;
  role: SessionMessageRole;
  text: string;
  createdAt: string;
};

export type SessionSearchMode = "hybrid" | "fts" | "semantic";

export type SessionSearchQuery = {
  query: string;
  projectId?: string;
  threadId?: string;
  aroundPosition?: number;
  windowSize?: number;
  mode: SessionSearchMode;
  limit: number;
};

export type EmbeddingProvider = {
  readonly model: string;
  isAvailable(): Promise<boolean>;
  embed(texts: readonly string[]): Promise<Float32Array[]>;
};

export type CaduceusConfig = {
  dataDir: string;
  skillsDir: string;
  ollamaUrl: string;
  embedModel: string;
  charLimits: {
    globalMemory: number;
    globalUser: number;
    projectMemory: number;
  };
};
