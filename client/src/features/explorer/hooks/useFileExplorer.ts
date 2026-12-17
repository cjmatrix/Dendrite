import { useEffect } from "react";
import { useParams } from "react-router-dom";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from "@tanstack/react-query";
import {
  getExplorerChildren,
  getDueCount,
  createFolder as apiCreateFolder,
  createChat as apiCreateChat,
  explorerKeys,
  type ExplorerChildrenResponse,
} from "../api/explorerApi";
import { useAppDispatch, useAppSelector } from "../../../store/store";
import { setSystemChatsFolderId, setTree } from "../store/explorerSlice";
import type { FileNode } from "../types/types";
import type { Folder } from "../types/Folder";
import type { Chat } from "../../chat/types/Chat";
import { insertNodeInChildrenCache } from "./explorerCacheUtils";

export function useFolderChildren(
  parentId: string | null,
  options?: {
    enabled?: boolean;
    limit?: number;
    sort?: "asc" | "desc";
  },
) {
  const { enabled = true, limit = 100, sort = "asc" } = options ?? {};

  return useInfiniteQuery({
    queryKey: explorerKeys.children(parentId),
    initialPageParam: null as string | null,
    enabled,
    staleTime: 60_000,
    queryFn: ({ pageParam }) =>
      getExplorerChildren({
        parentId,
        cursor: pageParam,
        limit,
        sort,
      }),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
}

function findNode(node: FileNode, targetId: string): FileNode | null {
  if (node.id === targetId) return node;
  for (const child of node.children || []) {
    const found = findNode(child, targetId);
    if (found) return found;
  }
  return null;
}

export function useFileExplorer() {
  const dispatch = useAppDispatch();
  const { token } = useParams<{ token?: string }>();
  const { activeSidebarRootId, systemChatsFolderId, tree } = useAppSelector(
    (state) => state.explorer,
  );

  
  const rootQuery = useFolderChildren(null, {
    enabled: !token,
    limit: 100,
    sort: "asc",
  });

  const isSystemChatsRoot =
    !!activeSidebarRootId && activeSidebarRootId === systemChatsFolderId;

  const focusedQuery = useFolderChildren(activeSidebarRootId, {
    enabled: !token && !!activeSidebarRootId,
    limit: isSystemChatsRoot ? 30 : 100,
    sort: isSystemChatsRoot ? "desc" : "asc",
  });

  const rootItems = rootQuery.data?.pages.flatMap((page) => page.items) ?? [];

  useEffect(() => {
    if (token) return;
    const chatsSysFolder = rootItems.find(
      (node) =>
        node.type === "folder" && node.isSystemFolder && node.name === "Chats",
    );
    if (chatsSysFolder) {
      dispatch(setSystemChatsFolderId(chatsSysFolder.id));
    }
  }, [rootItems, token, dispatch]);

  // Share-mode cache bridge (populated by ChatPage via resolveSharedLink; no network requests)
  const { data: sharedFolders } = useQuery<Folder[]>({
    queryKey: ["folders"],
    queryFn: () => Promise.resolve([]),
    enabled: false,
  });

  const { data: sharedChats } = useQuery<Chat[]>({
    queryKey: ["chats"],
    queryFn: () => Promise.resolve([]),
    enabled: false,
  });

  useEffect(() => {
    if (!token || !sharedFolders) return;

    const chatsSysFolder = sharedFolders.find(
      (f) => f.isSystemFolder && f.name === "Chats",
    );
    if (chatsSysFolder) {
      dispatch(setSystemChatsFolderId(chatsSysFolder.id));
    }

    const folderNodes: FileNode[] = JSON.parse(JSON.stringify(sharedFolders));

    if (sharedChats) {
      const rootChats: FileNode[] = [];
      for (const chat of sharedChats) {
        const chatNode: FileNode = {
          id: chat._id,
          name: chat.title,
          type: "chat",
          chatType: chat.type,
          isExpanded: false,
          children: [],
          contextParents: chat.contextParents || [],
        };
        if (chat.folderId) {
          const addToFolder = (nodes: FileNode[]): boolean => {
            for (const node of nodes) {
              if (node.id === chat.folderId) {
                node.children = [...(node.children || []), chatNode];
                return true;
              }
              if (node.type === "folder" && node.children && addToFolder(node.children)) {
                return true;
              }
            }
            return false;
          };
          addToFolder(folderNodes);
        } else {
          rootChats.push(chatNode);
        }
      }
      folderNodes.push(...rootChats);
    }

    dispatch(
      setTree({
        id: "root",
        name: "PROJECT",
        type: "folder",
        isExpanded: true,
        children: folderNodes,
      }),
    );
  }, [token, sharedFolders, sharedChats, dispatch]);

  const { data: recallCount, refetch: refetchRecallCount } = useQuery({
    queryKey: ["recallCount"],
    queryFn: () => getDueCount(),
    enabled: !token,
  });

  useEffect(() => {
    const handleRecallNotification = () => {
      refetchRecallCount();
    };

    window.addEventListener("recall:notification-pushed", handleRecallNotification);
    return () =>
      window.removeEventListener(
        "recall:notification-pushed",
        handleRecallNotification,
      );
  }, [refetchRecallCount]);

  if (token) {
    const shareRoot = activeSidebarRootId
      ? findNode(tree, activeSidebarRootId) || tree
      : tree;
    return {
      items: shareRoot.children ?? [],
      activeRootName: activeSidebarRootId ? shareRoot.name : "SHARED PREVIEW",
      isSystemChatsRoot: false,
      isLoading: false,
      hasNextPage: false,
      isFetchingNextPage: false,
      fetchNextPage: () => Promise.resolve(),
      recallCount: recallCount ?? 0,
    };
  }

  const activeQuery = activeSidebarRootId ? focusedQuery : rootQuery;
  const items = activeQuery.data?.pages.flatMap((page) => page.items) ?? [];

  return {
    items,
    activeRootName:
      focusedQuery.data?.pages[0]?.parentFolder?.name ?? "WORKSPACE",
    isSystemChatsRoot,
    isLoading: activeQuery.isLoading,
    hasNextPage: activeQuery.hasNextPage,
    isFetchingNextPage: activeQuery.isFetchingNextPage,
    fetchNextPage: activeQuery.fetchNextPage,
    recallCount: recallCount ?? 0,
  };
}

export function useExplorerMutations() {
  const queryClient = useQueryClient();
  const systemChatsFolderId = useAppSelector(
    (state) => state.explorer.systemChatsFolderId,
  );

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

  const { mutate: createChat, mutateAsync: createChatAsync } = useMutation({
    mutationFn: ({
      title,
      folderId,
      type,
    }: {
      title: string;
      folderId: string | null;
      type?: string;
    }) =>
      type && type === "agent"
        ? apiCreateChat(title, folderId, type)
        : apiCreateChat(title, folderId),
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

  return { createFolder, createChat, createChatAsync };
}
