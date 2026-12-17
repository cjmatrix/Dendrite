import {
  useMutation,
  useQueryClient,
  type InfiniteData,
  type QueryKey,
} from "@tanstack/react-query";
import {
  createFolder as apiCreateFolder,
  updateFolder as apiUpdateFolder,
  deleteFolder as apiDeleteFolder,
  createChat as apiCreateChat,
  updateChat as apiUpdateChat,
  deleteChat as apiDeleteChat,
  explorerKeys,
  type ExplorerChildrenResponse,
} from "../api/explorerApi";
import { useAppSelector } from "../../../store/store";
import type { FileNode } from "../types/types";
import {
  insertNodeInChildrenCache,
  removeNodeFromChildrenCache,
  updateNodeInChildrenCache,
} from "./explorerCacheUtils";

function findParentQueryKey(
  queryClient: ReturnType<typeof useQueryClient>,
  nodeId: string,
): QueryKey | undefined {
  const entries = queryClient.getQueriesData<
    InfiniteData<ExplorerChildrenResponse>
  >({
    queryKey: explorerKeys.all,
  });

  for (const [key, data] of entries) {
    if (!data) continue;
    const found = data.pages.some((page) =>
      page.items.some((item) => item.id === nodeId),
    );
    if (found) return key;
  }
  return undefined;
}

export function useFileItemMutations() {
  const queryClient = useQueryClient();
  const systemChatsFolderId = useAppSelector(
    (state) => state.explorer.systemChatsFolderId,
  );

  // ── Folder mutations ──────────────────────────────────────────────

  const { mutate: createFolder } = useMutation({
    mutationFn: ({ name, parentId }: { name: string; parentId: string | null }) =>
      apiCreateFolder(name, parentId),
    onMutate: async ({ name, parentId }) => {
      const targetKey = explorerKeys.children(parentId ?? null);
      await queryClient.cancelQueries({ queryKey: targetKey });
      const previous =
        queryClient.getQueryData<InfiniteData<ExplorerChildrenResponse>>(targetKey);

      const temp: FileNode = {
        id: `temp-${Date.now()}`,
        name,
        type: "folder",
        parentId: parentId ?? null,
        children: [],
        isExpanded: false,
      };

      queryClient.setQueryData<InfiniteData<ExplorerChildrenResponse>>(
        targetKey,
        (old) => insertNodeInChildrenCache(old, temp, false),
      );
      return { previous, targetKey };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.previous) {
        queryClient.setQueryData(ctx.targetKey, ctx.previous);
      }
    },
    onSettled: (_data, _err, variables) => {
      queryClient.invalidateQueries({
        queryKey: explorerKeys.children(variables.parentId ?? null),
      });
    },
  });

  const { mutate: updateFolder } = useMutation({
    mutationFn: ({
      folderId,
      updates,
    }: {
      folderId: string;
      updates: { name?: string; isExpanded?: boolean; parentId?: string | null };
    }) => apiUpdateFolder(folderId, updates),
    onMutate: async ({ folderId, updates }) => {
      const sourceKey = findParentQueryKey(queryClient, folderId);
      if (!sourceKey) return { sourceKey: undefined };

      await queryClient.cancelQueries({ queryKey: sourceKey });
      const previous =
        queryClient.getQueryData<InfiniteData<ExplorerChildrenResponse>>(sourceKey);

      if (updates.parentId !== undefined) {
        queryClient.setQueryData<InfiniteData<ExplorerChildrenResponse>>(
          sourceKey,
          (old) => removeNodeFromChildrenCache(old, folderId),
        );
      } else {
        queryClient.setQueryData<InfiniteData<ExplorerChildrenResponse>>(
          sourceKey,
          (old) => updateNodeInChildrenCache(old, folderId, updates),
        );
      }

      return { previous, sourceKey };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.sourceKey && ctx.previous) {
        queryClient.setQueryData(ctx.sourceKey, ctx.previous);
      }
    },
    onSettled: (_data, _err, variables, ctx) => {
      if (ctx?.sourceKey) {
        queryClient.invalidateQueries({ queryKey: ctx.sourceKey });
      } else {
        queryClient.invalidateQueries({ queryKey: explorerKeys.all });
      }
      if (variables.updates.parentId !== undefined) {
        queryClient.invalidateQueries({
          queryKey: explorerKeys.children(variables.updates.parentId),
        });
      }
      if (
        variables.updates.name !== undefined ||
        variables.updates.parentId !== undefined
      ) {
        queryClient.invalidateQueries({ queryKey: ["chat"] });
      }
    },
  });

  const { mutate: deleteFolder } = useMutation({
    mutationFn: (folderId: string) => apiDeleteFolder(folderId),
    onMutate: async (folderId) => {
      const sourceKey = findParentQueryKey(queryClient, folderId);
      if (!sourceKey) return { sourceKey: undefined };

      await queryClient.cancelQueries({ queryKey: sourceKey });
      const previous =
        queryClient.getQueryData<InfiniteData<ExplorerChildrenResponse>>(sourceKey);

      queryClient.setQueryData<InfiniteData<ExplorerChildrenResponse>>(
        sourceKey,
        (old) => removeNodeFromChildrenCache(old, folderId),
      );
      return { previous, sourceKey };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.sourceKey && ctx.previous) {
        queryClient.setQueryData(ctx.sourceKey, ctx.previous);
      }
    },
    onSettled: (_data, _err, folderId, ctx) => {
      queryClient.removeQueries({ queryKey: explorerKeys.children(folderId) });
      if (ctx?.sourceKey) {
        queryClient.invalidateQueries({ queryKey: ctx.sourceKey });
      } else {
        queryClient.invalidateQueries({ queryKey: explorerKeys.all });
      }
    },
  });

  // ── Chat mutations ───────────────────────────────────────────────────────

  const { mutate: createChat } = useMutation({
    mutationFn: ({
      title,
      folderId,
      type,
    }: {
      title: string;
      folderId: string | null;
      type?: string;
    }) => apiCreateChat(title, folderId, type),
    onMutate: async ({ title, folderId, type }) => {
      const targetParentId = folderId ?? null;
      const targetKey = explorerKeys.children(targetParentId);
      await queryClient.cancelQueries({ queryKey: targetKey });
      const previous =
        queryClient.getQueryData<InfiniteData<ExplorerChildrenResponse>>(targetKey);

      const temp: FileNode = {
        id: `temp-${Date.now()}`,
        name: title,
        type: "chat",
        parentId: targetParentId,
        chatType: (type as "normal" | "agent") || "normal",
        children: [],
        isExpanded: false,
        contextParents: [],
      };

      const isSystemChats =
        !!targetParentId && targetParentId === systemChatsFolderId;

      queryClient.setQueryData<InfiniteData<ExplorerChildrenResponse>>(
        targetKey,
        (old) => insertNodeInChildrenCache(old, temp, isSystemChats),
      );
      return { previous, targetKey };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.previous) {
        queryClient.setQueryData(ctx.targetKey, ctx.previous);
      }
    },
    onSettled: (_data, _err, variables) => {
      queryClient.invalidateQueries({
        queryKey: explorerKeys.children(variables.folderId ?? null),
      });
    },
  });

  const { mutate: updateChat } = useMutation({
    mutationFn: ({
      chatId,
      updates,
    }: {
      chatId: string;
      updates: { title?: string; folderId?: string | null };
    }) => apiUpdateChat(chatId, updates),
    onMutate: async ({ chatId, updates }) => {
      const sourceKey = findParentQueryKey(queryClient, chatId);
      if (!sourceKey) return { sourceKey: undefined };

      await queryClient.cancelQueries({ queryKey: sourceKey });
      const previous =
        queryClient.getQueryData<InfiniteData<ExplorerChildrenResponse>>(sourceKey);

      if (updates.folderId !== undefined) {
        queryClient.setQueryData<InfiniteData<ExplorerChildrenResponse>>(
          sourceKey,
          (old) => removeNodeFromChildrenCache(old, chatId),
        );
      } else if (updates.title !== undefined) {
        queryClient.setQueryData<InfiniteData<ExplorerChildrenResponse>>(
          sourceKey,
          (old) =>
            updateNodeInChildrenCache(old, chatId, { name: updates.title }),
        );
      }

      return { previous, sourceKey };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.sourceKey && ctx.previous) {
        queryClient.setQueryData(ctx.sourceKey, ctx.previous);
      }
    },
    onSettled: (_data, _err, variables, ctx) => {
      if (ctx?.sourceKey) {
        queryClient.invalidateQueries({ queryKey: ctx.sourceKey });
      } else {
        queryClient.invalidateQueries({ queryKey: explorerKeys.all });
      }
      if (variables.updates.folderId !== undefined) {
        queryClient.invalidateQueries({
          queryKey: explorerKeys.children(variables.updates.folderId),
        });
      }
      queryClient.invalidateQueries({ queryKey: ["chat", variables.chatId] });
    },
  });

  const { mutate: deleteChat } = useMutation({
    mutationFn: (chatId: string) => apiDeleteChat(chatId),
    onMutate: async (chatId) => {
      const sourceKey = findParentQueryKey(queryClient, chatId);
      if (!sourceKey) return { sourceKey: undefined };

      await queryClient.cancelQueries({ queryKey: sourceKey });
      const previous =
        queryClient.getQueryData<InfiniteData<ExplorerChildrenResponse>>(sourceKey);

      queryClient.setQueryData<InfiniteData<ExplorerChildrenResponse>>(
        sourceKey,
        (old) => removeNodeFromChildrenCache(old, chatId),
      );
      return { previous, sourceKey };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.sourceKey && ctx.previous) {
        queryClient.setQueryData(ctx.sourceKey, ctx.previous);
      }
    },
    onSettled: (_data, _err, _chatId, ctx) => {
      if (ctx?.sourceKey) {
        queryClient.invalidateQueries({ queryKey: ctx.sourceKey });
      } else {
        queryClient.invalidateQueries({ queryKey: explorerKeys.all });
      }
    },
  });

  return {
    createFolder,
    updateFolder,
    deleteFolder,
    createChat,
    updateChat,
    deleteChat,
  };
}
