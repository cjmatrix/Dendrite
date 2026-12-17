import mongoose from "mongoose";
import { Chat } from "../models/MongoChatModel";
import { IChat } from "../../../domain/chat/entities/Chat";
import { IChatRepository } from "../../../domain/chat/repositories/IChatRepository";
import { MongooseBaseRepository } from "../../shared/BaseRepository";
import { AppError } from "../../../utils/AppError";

function encodeChatCursor(createdAt: Date | string | undefined, id: string): string {
  const date = createdAt ? new Date(createdAt) : new mongoose.Types.ObjectId(id).getTimestamp();
  return Buffer.from(JSON.stringify({ createdAt: date.toISOString(), id })).toString("base64url");
}

function decodeChatCursor(cursor: string): { createdAt: Date; id: mongoose.Types.ObjectId } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      createdAt?: string;
      id?: string;
    };
    if (!parsed.createdAt || !parsed.id || !mongoose.Types.ObjectId.isValid(parsed.id)) {
      throw new Error("Invalid cursor fields");
    }
    const date = new Date(parsed.createdAt);
    if (Number.isNaN(date.getTime())) {
      throw new Error("Invalid cursor date");
    }
    return { createdAt: date, id: new mongoose.Types.ObjectId(parsed.id) };
  } catch {
    throw new AppError("Invalid pagination cursor", 400);
  }
}

export class MongoChatRepository
  extends MongooseBaseRepository<IChat>
  implements IChatRepository
{
  constructor() {
    super(Chat);
  }

  protected override mapToDomain(doc: Record<string, unknown>): IChat {
    return {
      ...doc,
      _id: (doc._id as { toString(): string }).toString(),
      userId: (doc.userId as { toString(): string }).toString(),
      folderId: doc.folderId ? (doc.folderId as { toString(): string }).toString() : null,
      documents: Array.isArray(doc.documents)
        ? doc.documents.map((d) => String(d))
        : [],
    } as IChat;
  }

  async findByUserId(userId: string): Promise<IChat[]> {
    const docs = await this.model
      .find({ userId })
      .sort({ createdAt: 1 })
      .lean();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return docs.map((doc: any) => this.mapToDomain(doc));
  }

  async findAllByUserId(userId: string): Promise<IChat[]> {
    return this.findByUserId(userId);
  }

  async findByFolderPaginated(
    userId: string,
    folderId: string | null,
    options: { cursor?: string | null; limit: number; sort: "asc" | "desc" },
  ): Promise<{ chats: IChat[]; nextCursor: string | null }> {
    const { cursor, limit, sort } = options;
    const filter: Record<string, unknown> = { userId, folderId };

    if (cursor) {
      const decoded = decodeChatCursor(cursor);
      const op = sort === "desc" ? "$lt" : "$gt";
      filter.$or = [
        { createdAt: { [op]: decoded.createdAt } },
        { createdAt: decoded.createdAt, _id: { [op]: decoded.id } },
      ];
    }

    const sortDir = sort === "desc" ? -1 : 1;
    const docs = await this.model
      .find(filter)
      .select("_id userId folderId title type createdAt updatedAt")
      .sort({ createdAt: sortDir, _id: sortDir })
      .limit(limit + 1)
      .lean();

    const hasMore = docs.length > limit;
    const pageDocs = hasMore ? docs.slice(0, limit) : docs;
    const chats = pageDocs.map((doc) => this.mapToDomain(doc));

    let nextCursor: string | null = null;
    if (hasMore && chats.length > 0) {
      const last = chats[chats.length - 1];
      nextCursor = encodeChatCursor(last.createdAt, last._id);
    }

    return { chats, nextCursor };
  }

  async searchByUserId(
    userId: string,
    options: {
      regex: RegExp;
      allowedFolderIds?: string[] | null;
      type?: "normal" | "agent";
      limit: number;
    },
  ): Promise<IChat[]> {
    const filter: Record<string, unknown> = {
      userId,
      title: { $regex: options.regex },
    };
    if (options.allowedFolderIds) {
      filter.folderId = { $in: options.allowedFolderIds };
    }
    if (options.type) {
      filter.type = options.type;
    }

    const docs = await this.model
      .find(filter)
      .select("_id userId folderId title type createdAt")
      .sort({ createdAt: -1 })
      .limit(options.limit)
      .lean();
    return docs.map((doc) => this.mapToDomain(doc));
  }

  async findByUserIdAndTitleAndFolderId(
    userId: string,
    title: string,
    folderId: string | null,
  ): Promise<IChat | null> {
    const doc = await this.model
      .findOne({ userId, title, folderId })
      .lean();
    return doc ? this.mapToDomain(doc) : null;
  }

  async findByIdAndUserId(
    chatId: string,
    userId: string,
    options?: { session?: unknown },
  ): Promise<IChat | null> {
    const activeSession = (options && options.session) || this.getSession();
    const query = this.model.findOne({ _id: chatId, userId }, null);
    if (activeSession) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      query.session(activeSession as any);
    }
    const doc = await query.populate("contextParent", "title _id").lean();
    return doc ? this.mapToDomain(doc) : null;
  }

  async update(
    chatId: string,
    userId: string,
    updates: Partial<IChat>,
    options?: { session?: unknown },
  ): Promise<IChat | null> {
    const activeSession = (options && options.session) || this.getSession();
    const query = this.model.findOneAndUpdate({ _id: chatId, userId }, updates, {
      new: true,
    });
    if (activeSession) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      query.session(activeSession as any);
    }
    const doc = await query.lean();
    return doc ? this.mapToDomain(doc) : null;
  }

  async bulkResetUnsummarizedCount(
    chatIds: string[],
    userId: string,
    options?: { session?: unknown },
  ): Promise<unknown> {
    if (!chatIds.length) {
      return { modifiedCount: 0 };
    }

    const updates = chatIds.map((chatId) => ({
      updateOne: {
        filter: { _id: chatId, userId },
        update: { $set: { unsummarizedCount: 0 } },
      },
    }));

    const activeSession = (options && options.session) || this.getSession();
    const finalOptions = activeSession
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? { session: activeSession as any, ...options }
      : options;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return this.model.bulkWrite(updates, finalOptions as any);
  }

  async delete(chatId: string, userId: string): Promise<IChat | null> {
    const doc = await this.model
      .findOneAndDelete({ _id: chatId, userId })
      .session(this.getSession())
      .lean();
    return doc ? this.mapToDomain(doc) : null;
  }

  async findByFolderIds(userId: string, folderIds: string[]): Promise<IChat[]> {
    const docs = await this.model
      .find({ folderId: { $in: folderIds }, userId })
      .lean();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return docs.map((doc: any) => this.mapToDomain(doc));
  }

  async deleteManyByFolderIds(
    userId: string,
    folderIds: string[],
  ): Promise<unknown> {
    return this.model.deleteMany({ folderId: { $in: folderIds }, userId });
  }

  async addDocumentToChat(
    { chatId, userId }: { chatId: string; userId: string },
    documentId: string,
  ): Promise<IChat | null> {
    const doc = await this.model
      .findOneAndUpdate(
        { _id: chatId, userId },
        {
          $push: {
            documents: documentId,
          },
        },
        { new: true },
      )
      .lean();
    return doc ? this.mapToDomain(doc) : null;
  }

  async findByFolderIdsWithoutUserId(folderIds: string[]): Promise<IChat[]> {
    const docs = await this.model
      .find({ folderId: { $in: folderIds } })
      .lean();
    return docs.map((doc) => this.mapToDomain(doc));
  }

  async createMany(chatsData: Partial<IChat>[], options?: { session?: unknown }): Promise<IChat[]> {
    const activeSession = (options && options.session) || this.getSession();
    const finalOptions = activeSession
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? { session: activeSession as any, ...options }
      : options;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const docs = await this.model.insertMany(chatsData, finalOptions as any) as unknown as { toObject?: () => Record<string, unknown> }[];
    return docs.map((doc) =>
      this.mapToDomain(doc.toObject ? doc.toObject() : doc),
    );
  }
}
