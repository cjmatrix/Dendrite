import { inject, injectable } from "tsyringe";
import { IFolderRepository } from "../../../domain/folder/repositories/IFolderRepository";
import { IChatRepository } from "../../../domain/chat/repositories/IChatRepository";
import { AppError } from "../../../utils/AppError";
import {
  ExplorerNodeDTO,
  GetExplorerChildrenInputDTO,
  GetExplorerChildrenOutputDTO,
} from "../dtos/explorer.dto";
import { IGetExplorerChildrenUseCase } from "./interfaces";

const MAX_FOLDERS_PER_PARENT = 200;

@injectable()
export class GetExplorerChildren implements IGetExplorerChildrenUseCase {
  constructor(
    @inject("IFolderRepository") private folderRepository: IFolderRepository,
    @inject("IChatRepository") private chatRepository: IChatRepository,
  ) {}

  async execute(
    input: GetExplorerChildrenInputDTO,
  ): Promise<GetExplorerChildrenOutputDTO> {
    const {
      userId,
      parentId,
      cursor = null,
      limit,
      sort,
      foldersOnly = false,
    } = input;

    let parentFolder: {
      id: string;
      name: string;
      parentId: string | null;
      breadcrumbs: { id: string; name: string }[];
    } | null = null;

    if (parentId !== null) {
      const folder = await this.folderRepository.findByIdAndUserId(
        parentId,
        userId,
      );
      if (!folder) {
        throw new AppError("Folder not found", 404);
      }
      const breadcrumbs = !cursor
        ? await this.folderRepository.findAncestors(userId, parentId)
        : [];
      parentFolder = {
        id: folder._id,
        name: folder.name,
        parentId: folder.parentId,
        breadcrumbs,
      };
    }

    const items: ExplorerNodeDTO[] = [];

   
    if (!cursor) {
      const folders = await this.folderRepository.findByParentPaged(
        userId,
        parentId,
        MAX_FOLDERS_PER_PARENT,
      );
      for (const folder of folders) {
        items.push({
          id: folder._id,
          name: folder.name,
          type: "folder",
          parentId: folder.parentId,
          children: [],
          isExpanded: folder.isExpanded,
          isSystemFolder: folder.isSystemFolder,
          color: folder.color,
        });
      }
    }

    let nextCursor: string | null = null;
    if (!foldersOnly) {
      const chatPage = await this.chatRepository.findByFolderPaginated(
        userId,
        parentId,
        { cursor, limit, sort },
      );

      for (const chat of chatPage.chats) {
        items.push({
          id: chat._id,
          name: chat.title,
          type: "chat",
          chatType: chat.type,
          parentId: chat.folderId,
          children: [],
          isExpanded: false,
          contextParents: [],
        });
      }
      nextCursor = chatPage.nextCursor;
    }

    return {
      items,
      nextCursor,
      ...(parentFolder ? { parentFolder } : {}),
    };
  }
}
