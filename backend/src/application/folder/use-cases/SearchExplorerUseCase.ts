import { injectable, inject } from "tsyringe";
import { IFolderRepository } from "../../../domain/folder/repositories/IFolderRepository";
import { IChatRepository } from "../../../domain/chat/repositories/IChatRepository";
import { IFolder } from "../../../domain/folder/entities/Folder";

const SEARCH_RESULT_LIMIT = 30;

export interface SearchExplorerInput {
  userId: string;
  query: string;
  type?: "all" | "folder" | "chat" | "agent";
  folderId?: string;
}

export interface SearchResultItem {
  id: string;
  name: string;
  type: "folder" | "chat" | "agent";
  parentId: string | null;
  breadcrumbs: { id: string; name: string }[];
  color?: string;
  isSystemFolder?: boolean;
  createdAt: Date | string;
}

@injectable()
export class SearchExplorerUseCase {
  constructor(
    @inject("IFolderRepository") private folderRepository: IFolderRepository,
    @inject("IChatRepository") private chatRepository: IChatRepository
  ) {}

  public async execute(input: SearchExplorerInput): Promise<SearchResultItem[]> {
    const { userId, query, type = "all", folderId } = input;
    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      return [];
    }

    const allFolders = await this.folderRepository.findAllByUserId(userId);
    const folderMap = new Map<string, IFolder>();
    allFolders.forEach((f) => folderMap.set(f._id, f));

    let allowedFolderIdList: string[] | null = null;
    if (folderId) {
      const allowedFolderIds = new Set<string>([folderId]);

      const getDescendants = (parentId: string) => {
        allFolders.forEach((f) => {
          if (f.parentId === parentId && !allowedFolderIds.has(f._id)) {
            allowedFolderIds.add(f._id);
            getDescendants(f._id);
          }
        });
      };
      getDescendants(folderId);
      allowedFolderIdList = Array.from(allowedFolderIds);
    }

    const escapedQuery = trimmedQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const searchRegex = new RegExp(escapedQuery, "i");
    const results: SearchResultItem[] = [];

    const getBreadcrumbs = (itemFolderId: unknown): { id: string; name: string }[] => {
      const breadcrumbs: { id: string; name: string }[] = [];
      let currentId = itemFolderId ? String(itemFolderId) : null;
      const visited = new Set<string>();
      while (currentId && folderMap.has(currentId) && !visited.has(currentId)) {
        visited.add(currentId);
        const folder = folderMap.get(currentId)!;
        breadcrumbs.unshift({ id: folder._id, name: folder.name });
        currentId = folder.parentId;
      }
      return breadcrumbs;
    };

    if (type === "all" || type === "folder") {
      const matchedFolders = await this.folderRepository.searchByUserId(userId, {
        regex: searchRegex,
        allowedFolderIds: allowedFolderIdList,
        limit: SEARCH_RESULT_LIMIT,
      });

      matchedFolders.forEach((folder) => {
        results.push({
          id: folder._id,
          name: folder.name,
          type: "folder",
          parentId: folder.parentId,
          breadcrumbs: getBreadcrumbs(folder.parentId),
          color: folder.color,
          isSystemFolder: folder.isSystemFolder,
          createdAt: folder.createdAt || new Date(),
        });
      });
    }

    if (type === "all" || type === "chat" || type === "agent") {
      const matchedChats = await this.chatRepository.searchByUserId(userId, {
        regex: searchRegex,
        allowedFolderIds: allowedFolderIdList,
        type: type === "agent" ? "agent" : type === "chat" ? "normal" : undefined,
        limit: SEARCH_RESULT_LIMIT,
      });

      matchedChats.forEach((chat) => {
        const chatFolderIdStr = chat.folderId ? chat.folderId.toString() : null;
        const chatType = chat.type === "agent" ? "agent" : "chat";

        results.push({
          id: chat._id,
          name: chat.title,
          type: chatType,
          parentId: chatFolderIdStr,
          breadcrumbs: getBreadcrumbs(chat.folderId),
          createdAt: chat.createdAt || new Date(),
        });
      });
    }

    results.sort((a, b) => a.name.localeCompare(b.name));

    return results.slice(0, SEARCH_RESULT_LIMIT);
  }
}
