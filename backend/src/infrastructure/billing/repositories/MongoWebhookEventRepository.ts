import { injectable } from "tsyringe";
import { IWebhookEventRepository } from "../../../domain/billing/repositories/IWebhookEventRepository";
import { MongoProcessedWebhookEvent } from "../models/MongoProcessedWebhookEventModel";

@injectable()
export class MongoWebhookEventRepository implements IWebhookEventRepository {
  async claimEvent(
    eventId: string,
    eventType: string,
    occurredAt: Date
  ): Promise<boolean> {
    try {
      await MongoProcessedWebhookEvent.create({
        eventId,
        eventType,
        occurredAt,
        processedAt: new Date(),
      });
      return true;
    } catch (err: unknown) {
      const code = (err as { code?: number })?.code;
      if (code === 11000) {
        return false;
      }
      throw err;
    }
  }

  async releaseEvent(eventId: string): Promise<void> {
    await MongoProcessedWebhookEvent.deleteOne({ eventId });
  }
}
