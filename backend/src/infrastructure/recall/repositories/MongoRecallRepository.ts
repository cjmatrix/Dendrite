import mongoose from 'mongoose';
import { IRecallRepository, IRecallCard, IRecallDeckStats, IDeckCardStats } from '../../../domain/recall/repositories/IRecallRepository';
import Recall from '../models/MongoRecallModel';
import { AppError } from '../../../utils/AppError';

function encodeRecallCursor(nextReview: Date | string, id: string): string {
  return Buffer.from(
    JSON.stringify({ nextReview: new Date(nextReview).toISOString(), id }),
  ).toString('base64url');
}

function decodeRecallCursor(cursor: string): { nextReview: Date; id: mongoose.Types.ObjectId } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      nextReview?: string;
      id?: string;
    };
    if (!parsed.nextReview || !parsed.id || !mongoose.Types.ObjectId.isValid(parsed.id)) {
      throw new Error('Invalid cursor fields');
    }
    const nextReview = new Date(parsed.nextReview);
    if (Number.isNaN(nextReview.getTime())) {
      throw new Error('Invalid cursor date');
    }
    return { nextReview, id: new mongoose.Types.ObjectId(parsed.id) };
  } catch {
    throw new AppError('Invalid pagination cursor', 400);
  }
}

export class MongoRecallRepository implements IRecallRepository {
  async create(recallData: Partial<IRecallCard>): Promise<IRecallCard> {
    const recall = new Recall(recallData);
    await recall.save();
    return recall as unknown as IRecallCard;
  }

  async findByIdAndUserId(cardId: string, userId: string): Promise<IRecallCard | null> {
    return Recall.findOne({ _id: cardId, userId }) as unknown as IRecallCard | null;
  }

  async findDueCardsByUserId(userId: string, date: Date): Promise<IRecallCard[]> {
    return Recall.find({
      userId,
      nextReview: { $lte: date },
    }).sort({ nextReview: -1 }) as unknown as IRecallCard[];
  }

  async findDueCardsPaginated(
    userId: string,
    date: Date,
    options: { deckId?: string | null; cursor?: string | null; limit: number },
  ): Promise<{ cards: IRecallCard[]; nextCursor: string | null }> {
    const { deckId, cursor, limit } = options;
    const filter: Record<string, unknown> = { userId };

    if (deckId !== undefined) {
      filter.deckId = deckId;
    }

    if (cursor) {
      const decoded = decodeRecallCursor(cursor);
      filter.$and = [
        { nextReview: { $lte: date } },
        {
          $or: [
            { nextReview: { $lt: decoded.nextReview } },
            { nextReview: decoded.nextReview, _id: { $lt: decoded.id } },
          ],
        },
      ];
    } else {
      filter.nextReview = { $lte: date };
    }

    const docs = await Recall.find(filter)
      .sort({ nextReview: -1, _id: -1 })
      .limit(limit + 1)
      .lean();

    const hasMore = docs.length > limit;
    const pageDocs = hasMore ? docs.slice(0, limit) : docs;
    const cards = pageDocs as unknown as IRecallCard[];

    let nextCursor: string | null = null;
    if (hasMore && cards.length > 0) {
      const last = cards[cards.length - 1];
      nextCursor = encodeRecallCursor(last.nextReview, String(last._id));
    }

    return { cards, nextCursor };
  }

  async findAllByUserId(userId: string): Promise<IRecallCard[]> {
    return Recall.find({ userId }) as unknown as IRecallCard[];
  }

  async countDueCardsByUserId(userId: string, date: Date): Promise<number> {
    return Recall.countDocuments({
      userId,
      nextReview: { $lte: date },
    });
  }

  async save(card: IRecallCard): Promise<IRecallCard> {
    return (card as unknown as { save(): Promise<IRecallCard> }).save();
  }

  async deleteByCardIdAndUserId(cardId: string, userId: string): Promise<IRecallCard | null> {
    return Recall.deleteOne({ _id: cardId, userId }) as unknown as IRecallCard | null;
  }

  async deleteAllByUserId(userId: string): Promise<{ deletedCount?: number }> {
    return Recall.deleteMany({ userId });
  }

  async findDueCardsByUserIdAndDeck(userId: string, date: Date, deckId: string | null): Promise<IRecallCard[]> {
    return Recall.find({
      userId,
      deckId: deckId,
      nextReview: { $lte: date },
    }).sort({ nextReview: -1 }) as unknown as IRecallCard[];
  }

  async moveCardToDeck(userId: string, cardId: string, deckId: string | null): Promise<IRecallCard | null> {
    return Recall.findOneAndUpdate(
      { _id: cardId, userId },
      { $set: { deckId } },
      { new: true }
    ) as unknown as IRecallCard | null;
  }

  async moveCardsToDeck(userId: string, fromDeckId: string | null, toDeckId: string | null): Promise<{ modifiedCount?: number }> {
    return Recall.updateMany(
      { userId, deckId: fromDeckId },
      { $set: { deckId: toDeckId } }
    );
  }

  async clearDeckReference(userId: string, deckId: string): Promise<{ modifiedCount?: number }> {
    return Recall.updateMany(
      { userId, deckId },
      { $set: { deckId: null } }
    );
  }

  async getDeckStatsByUserId(userId: string): Promise<IRecallDeckStats> {
    const stats = await Recall.aggregate([
      {
        $match: {
          userId: new mongoose.Types.ObjectId(userId),
        },
      },
      {
        $group: {
          _id: "$deckId",
          cardCount: { $sum: 1 },
          dueCardCount: {
            $sum: {
              $cond: [{ $lte: ["$nextReview", new Date()] }, 1, 0],
            },
          },
          latestCardTime: {
            $max: {
              $cond: [
                { $lte: ["$nextReview", new Date()] },
                "$nextReview",
                { $ifNull: ["$lastReviewed", "$createdAt"] },
              ],
            },
          },
        },
      },
    ]);

    const byDeck: Record<string, IDeckCardStats> = {};
    const undecked: IDeckCardStats = { cardCount: 0, dueCardCount: 0 };
    const total: IDeckCardStats = { cardCount: 0, dueCardCount: 0 };

    for (const s of stats) {
      const cardCount = s.cardCount || 0;
      const dueCardCount = s.dueCardCount || 0;
      const latestCardTime = s.latestCardTime ? new Date(s.latestCardTime) : undefined;

      total.cardCount += cardCount;
      total.dueCardCount += dueCardCount;

      if (s._id) {
        byDeck[s._id.toString()] = { cardCount, dueCardCount, latestCardTime };
      } else {
        undecked.cardCount = cardCount;
        undecked.dueCardCount = dueCardCount;
        undecked.latestCardTime = latestCardTime;
      }
    }

    return { byDeck, undecked, total };
  }
}
