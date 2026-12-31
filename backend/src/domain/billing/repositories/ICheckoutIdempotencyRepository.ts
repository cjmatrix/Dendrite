export interface ICheckoutIdempotencyRecord {
  key: string;
  userId: string;
  claimId: string;
  status: "in_progress" | "completed";
  action?: "checkout" | "updated" | null;
  url?: string | null;
  transactionId?: string | null;
  message?: string | null;
  expiresAt: Date;
}

export type ClaimCheckoutResult =
  | { acquired: true }
  | { acquired: false; record: ICheckoutIdempotencyRecord };

export interface ICheckoutIdempotencyRepository {
  claim(
    key: string,
    userId: string,
    claimId: string,
    ttlMs: number
  ): Promise<ClaimCheckoutResult>;
  markCompleted(
    key: string,
    claimId: string,
    data: {
      action: "checkout" | "updated";
      url?: string | null;
      transactionId?: string | null;
      message?: string | null;
    },
    ttlMs: number
  ): Promise<void>;
  release(key: string, claimId: string): Promise<void>;
  deleteByUserId(userId: string): Promise<void>;
}
