import type { InfiniteData } from "@tanstack/react-query";
import type { ExplorerChildrenResponse } from "../api/explorerApi";
import type { FileNode } from "../types/types";

export function insertNodeInChildrenCache(
  old: InfiniteData<ExplorerChildrenResponse> | undefined,
  node: FileNode,
  isSystemChats: boolean,
): InfiniteData<ExplorerChildrenResponse> | undefined {
  if (!old || old.pages.length === 0) return old;

  const pages = old.pages.map((page, index) => {
    if (node.type === "folder" && index === 0) {
   
      const firstChatIndex = page.items.findIndex((item) => item.type === "chat");
      if (firstChatIndex === -1) {
        return { ...page, items: [...page.items, node] };
      }
      const nextItems = [...page.items];
      nextItems.splice(firstChatIndex, 0, node);
      return { ...page, items: nextItems };
    }

    if (node.type === "chat" && isSystemChats && index === 0) {
    
      return { ...page, items: [node, ...page.items] };
    }

    if (node.type === "chat" && !isSystemChats && index === old.pages.length - 1) {
      return { ...page, items: [...page.items, node] };
    }

    return page;
  });

  return { ...old, pages };
}

export function updateNodeInChildrenCache(
  old: InfiniteData<ExplorerChildrenResponse> | undefined,
  nodeId: string,
  updates: Partial<FileNode>,
): InfiniteData<ExplorerChildrenResponse> | undefined {
  if (!old) return old;
  return {
    ...old,
    pages: old.pages.map((page) => ({
      ...page,
      items: page.items.map((item) =>
        item.id === nodeId ? { ...item, ...updates } : item,
      ),
    })),
  };
}

export function removeNodeFromChildrenCache(
  old: InfiniteData<ExplorerChildrenResponse> | undefined,
  nodeId: string,
): InfiniteData<ExplorerChildrenResponse> | undefined {
  if (!old) return old;
  return {
    ...old,
    pages: old.pages.map((page) => ({
      ...page,
      items: page.items.filter((item) => item.id !== nodeId),
    })),
  };
}
