import { z } from "zod";

export const GetExplorerChildrenQuerySchema = z.object({
  parentId: z
    .string()
    .optional()
    .transform((val) => (!val || val === "null" || val === "root" ? null : val))
    .refine((val) => val === null || /^[0-9a-fA-F]{24}$/.test(val), {
      message: "Invalid parentId format",
    }),
  cursor: z
    .string()
    .optional()
    .transform((val) => (!val || val === "null" ? null : val)),
  limit: z.coerce.number().int().min(1).max(100).optional().default(100),
  sort: z.enum(["asc", "desc"]).optional().default("asc"),
  foldersOnly: z
    .union([
      z.boolean(),
      z.enum(["true", "false"]).transform((v) => v === "true"),
    ])
    .optional()
    .default(false),
});

export type GetExplorerChildrenQueryDTO = z.infer<
  typeof GetExplorerChildrenQuerySchema
>;

export interface ExplorerNodeDTO {
  id: string;
  name: string;
  type: "folder" | "chat";
  parentId: string | null;
  chatType?: "normal" | "agent";
  children: ExplorerNodeDTO[];
  isExpanded: boolean;
  isSystemFolder?: boolean;
  color?: string;
  contextParents?: {
    chatId: string;
    sourceHandle: string;
    targetHandle: string;
  }[];
}

export interface GetExplorerChildrenInputDTO {
  userId: string;
  parentId: string | null;
  cursor?: string | null;
  limit: number;
  sort: "asc" | "desc";
  foldersOnly?: boolean;
}

export interface GetExplorerChildrenOutputDTO {
  items: ExplorerNodeDTO[];
  nextCursor: string | null;
  parentFolder?: {
    id: string;
    name: string;
    parentId: string | null;
    breadcrumbs: { id: string; name: string }[];
  } | null;
}
