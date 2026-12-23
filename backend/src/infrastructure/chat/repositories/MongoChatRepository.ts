import mongoose, { ClientSession } from "mongoose";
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
    const rawParent = doc.contextParent;
    let contextParent: { _id: string; title: string | null } | null = null;
    if (rawParent) {
      if (typeof rawParent === "object" && "_id" in (rawParent as Record<string, unknown>)) {
        const populated = rawParent as { _id: unknown; title?: unknown };
        contextParent = {
          _id: String(populated._id),
          title: typeof populated.title === "string" ? populated.title : null,
        };
      } else {
        contextParent = { _id: String(rawParent), title: null };
      }
    }

    return {
      ...doc,
      _id: (doc._id as { toString(): string }).toString(),
      userId: (doc.userId as { toString(): string }).toString(),
      folderId: doc.folderId ? (doc.folderId as { toString(): string }).toString() : null,
      contextParent,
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

  async findAncestorLineage(
    startParentId: string,
    userId: string,
    maxDepth: number = 20,
  ): Promise<IChat[]> {
    const startIdStr = String(startParentId);
    const userIdStr = String(userId);
    if (
      !mongoose.Types.ObjectId.isValid(startIdStr) ||
      !mongoose.Types.ObjectId.isValid(userIdStr) ||
      maxDepth <= 0
    ) {
      return [];
    }

    const startObjId = new mongoose.Types.ObjectId(startIdStr);
    const userObjId = new mongoose.Types.ObjectId(userIdStr);

    const [result] = await this.model.aggregate([
      { $match: { _id: startObjId, userId: userObjId } },
      {
        $project: {
          _id: 1,
          userId: 1,
          folderId: 1,
          title: 1,
          summary: 1,
          unsummarizedCount: 1,
          contextParent: 1,
        },
      },
      {
        $graphLookup: {
          from: this.model.collection.collectionName,
          startWith: "$contextParent",
          connectFromField: "contextParent",
          connectToField: "_id",
          as: "ancestors",
          maxDepth: Math.max(0, maxDepth - 1),
          restrictSearchWithMatch: { userId: userObjId },
        },
      },
    ]);

    if (!result) return [];

    const byId = new Map<string, IChat>();
    const mapNode = (raw: Record<string, unknown>) => {
      const mapped = this.mapToDomain(raw);
      byId.set(mapped._id, mapped);
    };

    mapNode(result as Record<string, unknown>);
    if (Array.isArray(result.ancestors)) {
      for (const anc of result.ancestors) {
        mapNode(anc as Record<string, unknown>);
      }
    }

   
    const ordered: IChat[] = [];
    const visited = new Set<string>();
    let currentId: string | null = startIdStr;

    while (currentId && ordered.length < maxDepth && !visited.has(currentId)) {
      visited.add(currentId);
      const node = byId.get(currentId);
      if (!node) break;
      ordered.push(node);
      currentId = node.contextParent?._id ?? null;
    }

    return ordered;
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

  private resolveSession(options?: { session?: unknown }): ClientSession | undefined {
    return (options?.session as ClientSession | undefined) || this.getSession() || undefined;
  }

  async findByIdAndUserId(
    chatId: string,
    userId: string,
    options?: { session?: unknown },
  ): Promise<IChat | null> {
    const activeSession = this.resolveSession(options);
    const query = this.model.findOne({ _id: chatId, userId }, null);
    if (activeSession) {
      query.session(activeSession);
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
    const activeSession = this.resolveSession(options);
    const query = this.model.findOneAndUpdate({ _id: chatId, userId }, updates, {
      new: true,
    });
    if (activeSession) {
      query.session(activeSession);
    }
    const doc = await query.lean();
    return doc ? this.mapToDomain(doc) : null;
  }

  async bulkResetUnsummarizedCount(
    chatIds: string[],
    userId: string,
    options?: { session?: unknown },
  ): Promise<{ modifiedCount: number }> {
    if (!chatIds.length) {
      return { modifiedCount: 0 };
    }

    const activeSession = this.resolveSession(options);
    const result = await this.model.updateMany(
      { _id: { $in: chatIds }, userId },
      { $set: { unsummarizedCount: 0 } },
      activeSession ? { session: activeSession } : undefined,
    );

    return { modifiedCount: result.modifiedCount };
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
      .session(this.getSession())
      .lean();
    return docs.map((doc) => this.mapToDomain(doc));
  }

  async deleteManyByFolderIds(
    userId: string,
    folderIds: string[],
  ): Promise<unknown> {
    return this.model
      .deleteMany({ folderId: { $in: folderIds }, userId })
      .session(this.getSession());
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
      .session(this.getSession())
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
    const activeSession = this.resolveSession(options);
    const docs = (await this.model.insertMany(
      chatsData,
      activeSession ? { session: activeSession } : {},
    )) as unknown as { toObject?: () => Record<string, unknown> }[];
    return docs.map((doc) =>
      this.mapToDomain(doc.toObject ? doc.toObject() : doc),
    );
  }
}
