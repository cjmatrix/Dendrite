import { IFolderRepository } from '../../../domain/folder/repositories/IFolderRepository';
import { IFolder } from '../../../domain/folder/entities/Folder';
import { Folder } from '../models/MongoFolderModel';
import { MongooseBaseRepository } from '../../shared/BaseRepository';
import { injectable } from 'tsyringe';
import mongoose from 'mongoose';

@injectable()
export class MongoFolderRepository
  extends MongooseBaseRepository<IFolder>
  implements IFolderRepository
{
  constructor() {
    super(Folder);
  }

  protected override mapToDomain(doc: Record<string, unknown>): IFolder {
    return {
      ...doc,
      _id: (doc._id as { toString(): string }).toString(),
      userId: (doc.userId as { toString(): string }).toString(),
      parentId: doc.parentId ? (doc.parentId as { toString(): string }).toString() : null,
    } as IFolder;
  }

  async findByIdAndUserId(id: string, userId: string): Promise<IFolder | null> {
    const doc = await this.model.findOne({ _id: id, userId }).session(this.getSession()).lean();
    return doc ? this.mapToDomain(doc) : null;
  }

  async findByUserIdAndNameAndParent(userId: string, name: string, parentId: string | null): Promise<IFolder | null> {
    const doc = await this.model.findOne({ userId, name, parentId }).session(this.getSession()).lean();
    return doc ? this.mapToDomain(doc) : null;
  }

  async findAllByUserId(userId: string): Promise<IFolder[]> {
    const docs = await this.model
      .find({ userId })
      .select("-behavior")
      .session(this.getSession())
      .sort({ createdAt: 1, _id: 1 })
      .lean();
    return docs.map(doc => this.mapToDomain(doc));
  }

  async findByParentPaged(userId: string, parentId: string | null, limit: number): Promise<IFolder[]> {
    const docs = await this.model
      .find({ userId, parentId })
      .select("_id userId name parentId isSystemFolder color isExpanded ownerId createdAt updatedAt")
      .session(this.getSession())
      .sort({ createdAt: 1, _id: 1 })
      .limit(limit)
      .lean();
    return docs.map(doc => this.mapToDomain(doc));
  }

  async findAncestors(userId: string, folderId: string): Promise<{ id: string; name: string }[]> {
    if (!mongoose.Types.ObjectId.isValid(folderId) || !mongoose.Types.ObjectId.isValid(userId)) {
      return [];
    }

    const [result] = await this.model.aggregate([
      {
        $match: {
          _id: new mongoose.Types.ObjectId(folderId),
          userId: new mongoose.Types.ObjectId(userId),
        },
      },
      { $project: { _id: 1, name: 1, parentId: 1 } },
      {
        $graphLookup: {
          from: "folders",
          startWith: "$parentId",
          connectFromField: "parentId",
          connectToField: "_id",
          as: "ancestors",
          maxDepth: 20,
          depthField: "depth",
          restrictSearchWithMatch: {
            userId: new mongoose.Types.ObjectId(userId),
          },
        },
      },
    ]);

    if (!result) return [];

    const ancestors = Array.isArray(result.ancestors)
      ? [...result.ancestors]
          .sort((a, b) => (b.depth ?? 0) - (a.depth ?? 0))
          .map((a) => ({ id: String(a._id), name: String(a.name) }))
      : [];

    ancestors.push({ id: String(result._id), name: String(result.name) });
    return ancestors;
  }

  async findEffectiveBehavior(folderId: string, userId: string): Promise<string | null> {
    if (!mongoose.Types.ObjectId.isValid(folderId) || !mongoose.Types.ObjectId.isValid(userId)) {
      return null;
    }

    const folderObjId = new mongoose.Types.ObjectId(folderId);
    const userObjId = new mongoose.Types.ObjectId(userId);

    const [result] = await this.model.aggregate([
      { $match: { _id: folderObjId, userId: userObjId } },
      { $project: { _id: 1, parentId: 1, "behavior.current.content": 1 } },
      {
        $graphLookup: {
          from: this.model.collection.collectionName,
          startWith: "$parentId",
          connectFromField: "parentId",
          connectToField: "_id",
          as: "ancestors",
          maxDepth: 20,
          restrictSearchWithMatch: { userId: userObjId },
        },
      },
    ]);

    if (!result) return null;

    type BehaviorNode = {
      _id: unknown;
      parentId?: unknown;
      behavior?: { current?: { content?: string } };
    };

    const byId = new Map<string, BehaviorNode>();
    byId.set(String(result._id), result as BehaviorNode);
    if (Array.isArray(result.ancestors)) {
      for (const anc of result.ancestors) {
        byId.set(String(anc._id), anc as BehaviorNode);
      }
    }

    const visited = new Set<string>();
    let currentId: string | null = folderId;
    while (currentId && !visited.has(currentId)) {
      visited.add(currentId);
      const node = byId.get(currentId);
      if (!node) break;
      const content = node.behavior?.current?.content;
      if (content && content.trim() !== "") {
        return content;
      }
      currentId = node.parentId ? String(node.parentId) : null;
    }

    return null;
  }

  async searchByUserId(
    userId: string,
    options: { regex: RegExp; allowedFolderIds?: string[] | null; limit: number }
  ): Promise<IFolder[]> {
    const filter: Record<string, unknown> = {
      userId,
      name: { $regex: options.regex },
    };
    if (options.allowedFolderIds) {
      filter._id = { $in: options.allowedFolderIds };
    }

    const docs = await this.model
      .find(filter)
      .select("_id userId name parentId color isSystemFolder createdAt")
      .session(this.getSession())
      .sort({ name: 1 })
      .limit(options.limit)
      .lean();
    return docs.map(doc => this.mapToDomain(doc));
  }

  async findFolderSubtree(folderId: string) {
  const result = await this.model.aggregate([
    {
      $match: {
        _id: new mongoose.Types.ObjectId(folderId),
      },
    },
    {
      $graphLookup: {
        from: "folders",
        startWith: "$_id",
        connectFromField: "_id",
        connectToField: "parentId",
        as: "descendants",
      },
    },
  ]);

  return result[0] || null;
}

  async findChildren(parentId: string): Promise<{ _id: string }[]> {
    const docs = await this.model.find({ parentId }).session(this.getSession()).select("_id").lean();
    return docs.map(doc => ({ _id: doc._id.toString() }));
  }

  async update(id: string, userId: string, updates: Partial<IFolder>): Promise<IFolder | null> {
    const doc = await this.model.findOneAndUpdate(
      { _id: id, userId },
      { $set: updates },
      { new: true, session: this.getSession() }
    );
    return doc ? this.mapToDomain(doc.toObject ? doc.toObject() : doc) : null;
  }

  async insertMany(foldersData: Partial<IFolder>[]): Promise<IFolder[]> {
    const docs = await this.model.insertMany(foldersData, { session: this.getSession() || undefined });
    return docs.map(doc => this.mapToDomain(doc.toObject ? doc.toObject() : doc));
  }

  async deleteMany(ids: string[], userId: string): Promise<void> {
    await this.model.deleteMany({ _id: { $in: ids }, userId }, { session: this.getSession() || undefined });
  }

  async findByParentId(parentId: string): Promise<IFolder[]> {
    const docs = await this.model.find({ parentId }).session(this.getSession()).lean();
    return docs.map(doc => this.mapToDomain(doc));
  }

  async findByPrefix(userId: string, parentId: string | null, prefix: string): Promise<IFolder[]> {
    const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regexPattern = `^${escapedPrefix}( \\d+)?$`;
    const docs = await this.model.find({
      userId,
      parentId,
      name: { $regex: regexPattern }
    }).session(this.getSession()).lean();
    return docs.map(doc => this.mapToDomain(doc));
  }
}
