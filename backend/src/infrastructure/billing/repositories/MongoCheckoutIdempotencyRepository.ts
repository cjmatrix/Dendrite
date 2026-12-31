import { injectable } from "tsyringe";
import mongoose from "mongoose";
import {
  ClaimCheckoutResult,
  ICheckoutIdempotencyRecord,
  ICheckoutIdempotencyRepository,
} from "../../../domain/billing/repositories/ICheckoutIdempotencyRepository";
import { MongoCheckoutIdempotency } from "../models/MongoCheckoutIdempotencyModel";

function toRecord(doc: {
  key: string;
  userId: mongoose.Types.ObjectId;
  claimId: string;
  status: "in_progress" | "completed";
  action?: "checkout" | "updated" | null;
  url?: string | null;
  transactionId?: string | null;
  message?: string | null;
  expiresAt: Date;
}): ICheckoutIdempotencyRecord {
  return {
    key: doc.key,
    userId: doc.userId.toString(),
    claimId: doc.claimId,
    status: doc.status,
    action: doc.action ?? null,
    url: doc.url ?? null,
    transactionId: doc.transactionId ?? null,
    message: doc.message ?? null,
    expiresAt: doc.expiresAt,
  };
}

@injectable()
export class MongoCheckoutIdempotencyRepository
  implements ICheckoutIdempotencyRepository
{
  async claim(
    key: string,
    userId: string,
    claimId: string,
    ttlMs: number
  ): Promise<ClaimCheckoutResult> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);

    
    await MongoCheckoutIdempotency.deleteOne({
      key,
      expiresAt: { $lte: now },
    });

    try {
      const existing = await MongoCheckoutIdempotency.findOneAndUpdate(
        { key },
        {
          $setOnInsert: {
            key,
            userId: new mongoose.Types.ObjectId(userId),
            claimId,
            status: "in_progress",
            expiresAt,
          },
        },
        { upsert: true, new: false }
      ).lean();

      if (!existing) {
        return { acquired: true };
      }

      return { acquired: false, record: toRecord(existing) };
    } catch (err: unknown) {
      const code = (err as { code?: number })?.code;
      if (code === 11000) {
        const existing = await MongoCheckoutIdempotency.findOne({ key }).lean();
        if (existing) {
          return { acquired: false, record: toRecord(existing) };
        }
      }
      throw err;
    }
  }

  async markCompleted(
    key: string,
    claimId: string,
    data: {
      action: "checkout" | "updated";
      url?: string | null;
      transactionId?: string | null;
      message?: string | null;
    },
    ttlMs: number
  ): Promise<void> {
    await MongoCheckoutIdempotency.updateOne(
      { key, claimId },
      {
        $set: {
          status: "completed",
          action: data.action,
          url: data.url ?? null,
          transactionId: data.transactionId ?? null,
          message: data.message ?? null,
          expiresAt: new Date(Date.now() + ttlMs),
        },
      }
    );
  }

  async release(key: string, claimId: string): Promise<void> {
    await MongoCheckoutIdempotency.deleteOne({ key, claimId });
  }

  async deleteByUserId(userId: string): Promise<void> {
    await MongoCheckoutIdempotency.deleteMany({
      userId: new mongoose.Types.ObjectId(userId),
    });
  }
}
