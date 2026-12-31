import mongoose, { Document, Model, Schema } from "mongoose";

export type CheckoutIdempotencyStatus = "in_progress" | "completed";
export type CheckoutIdempotencyAction = "checkout" | "updated";

export interface ICheckoutIdempotency {
  key: string;
  userId: mongoose.Types.ObjectId;
  claimId: string;
  status: CheckoutIdempotencyStatus;
  action?: CheckoutIdempotencyAction | null;
  url?: string | null;
  transactionId?: string | null;
  message?: string | null;
  expiresAt: Date;
}

export interface ICheckoutIdempotencyDocument
  extends ICheckoutIdempotency,
    Document {}

const CheckoutIdempotencySchema = new Schema<ICheckoutIdempotencyDocument>(
  {
    key: { type: String, required: true, unique: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    claimId: { type: String, required: true },
    status: {
      type: String,
      enum: ["in_progress", "completed"],
      required: true,
    },
    action: {
      type: String,
      enum: ["checkout", "updated"],
      default: null,
    },
    url: { type: String, default: null },
    transactionId: { type: String, default: null },
    message: { type: String, default: null },
    expiresAt: { type: Date, required: true },
  },
  {
    timestamps: true,
  }
);

CheckoutIdempotencySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const MongoCheckoutIdempotency: Model<ICheckoutIdempotencyDocument> =
  mongoose.model<ICheckoutIdempotencyDocument>(
    "CheckoutIdempotency",
    CheckoutIdempotencySchema
  );
