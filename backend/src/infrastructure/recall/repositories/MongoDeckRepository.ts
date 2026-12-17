import mongoose from 'mongoose';
import { IDeckRepository, IDeck } from '../../../domain/recall/repositories/IDeckRepository';
import Deck from '../models/MongoDeckModel';
import { AppError } from '../../../utils/AppError';

function encodeDeckCursor(createdAt: Date | string | undefined, id: string): string {
  const date = createdAt ? new Date(createdAt) : new mongoose.Types.ObjectId(id).getTimestamp();
  return Buffer.from(JSON.stringify({ createdAt: date.toISOString(), id })).toString('base64url');
}

function decodeDeckCursor(cursor: string): { createdAt: Date; id: mongoose.Types.ObjectId } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      createdAt?: string;
      id?: string;
    };
    if (!parsed.createdAt || !parsed.id || !mongoose.Types.ObjectId.isValid(parsed.id)) {
      throw new Error('Invalid cursor fields');
    }
    const createdAt = new Date(parsed.createdAt);
    if (Number.isNaN(createdAt.getTime())) {
      throw new Error('Invalid cursor date');
    }
    return { createdAt, id: new mongoose.Types.ObjectId(parsed.id) };
  } catch {
    throw new AppError('Invalid pagination cursor', 400);
  }
}

export class MongoDeckRepository implements IDeckRepository {
  async create(deckData: Partial<IDeck>): Promise<IDeck> {
    const deck = new Deck(deckData);
    await deck.save();
    return deck as unknown as IDeck;
  }

  async findAllByUserId(userId: string): Promise<IDeck[]> {
    return Deck.find({ userId }).sort({ createdAt: -1 }) as unknown as IDeck[];
  }

  async findPaginatedByUserId(
    userId: string,
    options: { query?: string; cursor?: string | null; limit: number },
  ): Promise<{ decks: IDeck[]; nextCursor: string | null }> {
    const { query, cursor, limit } = options;
    const filter: Record<string, unknown> = { userId };

    if (query && query.trim()) {
      const escaped = query.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.name = { $regex: new RegExp(escaped, 'i') };
    }

    if (cursor) {
      const decoded = decodeDeckCursor(cursor);
      filter.$or = [
        { createdAt: { $lt: decoded.createdAt } },
        { createdAt: decoded.createdAt, _id: { $lt: decoded.id } },
      ];
    }

    const docs = await Deck.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .lean();

    const hasMore = docs.length > limit;
    const pageDocs = hasMore ? docs.slice(0, limit) : docs;
    const decks = pageDocs.map((doc) => ({
      ...doc,
      _id: String(doc._id),
      userId: String(doc.userId),
    })) as unknown as IDeck[];

    let nextCursor: string | null = null;
    if (hasMore && decks.length > 0) {
      const last = decks[decks.length - 1];
      nextCursor = encodeDeckCursor(last.createdAt, last._id);
    }

    return { decks, nextCursor };
  }

  async findByIdAndUserId(deckId: string, userId: string): Promise<IDeck | null> {
    return Deck.findOne({ _id: deckId, userId }) as unknown as IDeck | null;
  }

  async findByNameAndUserId(name: string, userId: string): Promise<IDeck | null> {
    return Deck.findOne({ name, userId }) as unknown as IDeck | null;
  }

  async update(deckId: string, userId: string, updates: Partial<Pick<IDeck, 'name' | 'color'>>): Promise<IDeck | null> {
    return Deck.findOneAndUpdate(
      { _id: deckId, userId },
      { $set: updates },
      { new: true }
    ) as unknown as IDeck | null;
  }

  async delete(deckId: string, userId: string): Promise<IDeck | null> {
    return Deck.findOneAndDelete({ _id: deckId, userId }) as unknown as IDeck | null;
  }
}
