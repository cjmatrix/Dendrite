import mongoose, { Document, Model, Schema } from "mongoose";

export interface IProcessedWebhookEvent {
  eventId: string;
  eventType: string;
  occurredAt: Date;
  processedAt: Date;
}

export interface IProcessedWebhookEventDocument
  extends IProcessedWebhookEvent,
    Document {}

const ProcessedWebhookEventSchema = new Schema<IProcessedWebhookEventDocument>(
  {
    eventId: { type: String, required: true, unique: true, index: true },
    eventType: { type: String, required: true },
    occurredAt: { type: Date, required: true },
    processedAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 90 },
  },
  {
    timestamps: false,
  }
);

export const MongoProcessedWebhookEvent: Model<IProcessedWebhookEventDocument> =
  mongoose.model<IProcessedWebhookEventDocument>(
    "ProcessedWebhookEvent",
    ProcessedWebhookEventSchema
  );
