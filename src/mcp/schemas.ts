import { z } from "zod";

export const memoryReadInputShape = {
  scope: z.enum(["global-memory", "global-user", "project-memory", "all"]).default("all"),
  projectId: z.string().min(1).optional(),
};

export const memoryReadInputSchema = z
  .object(memoryReadInputShape)
  .refine((value) => value.scope !== "project-memory" || value.projectId !== undefined, {
    message: "projectId is required when scope is project-memory",
    path: ["projectId"],
  });

export type MemoryReadInput = z.infer<typeof memoryReadInputSchema>;

export const memoryMutateInputShape = {
  action: z.enum(["add", "replace", "remove"]),
  scope: z.enum(["global-memory", "global-user", "project-memory"]),
  projectId: z.string().min(1).optional(),
  text: z.string().optional(),
  oldText: z.string().optional(),
  newText: z.string().optional(),
  expectedSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .optional(),
};

export const memoryMutateInputSchema = z
  .object(memoryMutateInputShape)
  .refine((value) => value.scope !== "project-memory" || value.projectId !== undefined, {
    message: "projectId is required when scope is project-memory",
    path: ["projectId"],
  })
  .refine((value) => value.action !== "add" || (value.text ?? "").trim().length > 0, {
    message: "text is required when action is add",
    path: ["text"],
  })
  .refine(
    (value) =>
      value.action !== "replace" ||
      ((value.oldText ?? "").trim().length > 0 && (value.newText ?? "").trim().length > 0),
    {
      message: "oldText and newText are required when action is replace",
      path: ["oldText"],
    },
  )
  .refine((value) => value.action !== "remove" || (value.oldText ?? "").trim().length > 0, {
    message: "oldText is required when action is remove",
    path: ["oldText"],
  });

export type MemoryMutateInput = z.infer<typeof memoryMutateInputSchema>;

export const sessionMessageInputSchema = z.object({
  threadId: z.string().min(1),
  projectId: z.string().min(1),
  title: z.string(),
  position: z.number().int().min(0),
  role: z.enum(["user", "assistant", "tool"]),
  text: z.string(),
  createdAt: z.string().min(1),
});

export type SessionMessageInput = z.infer<typeof sessionMessageInputSchema>;

export const sessionIngestInputShape = {
  messages: z.array(sessionMessageInputSchema).min(1),
  embed: z.boolean().default(true),
};

export const sessionIngestInputSchema = z.object(sessionIngestInputShape);

export type SessionIngestInput = z.infer<typeof sessionIngestInputSchema>;

export const sessionSearchInputShape = {
  query: z.string().default(""),
  projectId: z.string().min(1).optional(),
  threadId: z.string().min(1).optional(),
  aroundPosition: z.number().int().min(0).optional(),
  windowSize: z.number().int().min(0).max(50).default(5),
  mode: z.enum(["hybrid", "fts", "semantic"]).default("hybrid"),
  limit: z.number().int().min(1).max(100).default(10),
};

export const sessionSearchInputSchema = z
  .object(sessionSearchInputShape)
  .refine(
    (value) =>
      value.aroundPosition !== undefined
        ? value.threadId !== undefined
        : value.query.trim().length > 0,
    {
      message:
        "query is required unless aroundPosition and threadId are provided",
      path: ["query"],
    },
  );

export type SessionSearchInput = z.infer<typeof sessionSearchInputSchema>;

export const skillManageInputShape = {
  action: z.enum(["list", "read", "create", "patch", "delete", "record_use"]),
  name: z.string().min(1).optional(),
  content: z.string().optional(),
  oldText: z.string().optional(),
  newText: z.string().optional(),
  staleDays: z.number().int().min(1).optional(),
  usedAt: z.string().min(1).optional(),
  recordUse: z.boolean().default(false),
};

export const skillManageInputSchema = z
  .object(skillManageInputShape)
  .refine((value) => value.action !== "read" || value.name !== undefined, {
    message: "name is required when action is read",
    path: ["name"],
  })
  .refine((value) => value.action !== "delete" || value.name !== undefined, {
    message: "name is required when action is delete",
    path: ["name"],
  })
  .refine((value) => value.action !== "record_use" || value.name !== undefined, {
    message: "name is required when action is record_use",
    path: ["name"],
  })
  .refine(
    (value) => value.action !== "create" || (value.name !== undefined && value.content !== undefined),
    {
      message: "name and content are required when action is create",
      path: ["content"],
    },
  )
  .refine(
    (value) =>
      value.action !== "patch" ||
      (value.name !== undefined && value.oldText !== undefined && value.newText !== undefined),
    {
      message: "name, oldText, and newText are required when action is patch",
      path: ["oldText"],
    },
  );

export type SkillManageInput = z.infer<typeof skillManageInputSchema>;
