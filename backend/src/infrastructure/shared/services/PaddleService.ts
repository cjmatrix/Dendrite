import crypto from "crypto";
import { Environment, Paddle } from "@paddle/paddle-node-sdk";
import {
  CheckoutOrSwitchResult,
  IBillingProvider,
} from "../../../application/common/ports/IBillingProvider";
import { inject, injectable } from "tsyringe";
import { IUserRepository } from "../../../domain/auth/repositories/IUserRepository";
import { ITransactionRepository } from "../../../domain/billing/repositories/ITransactionRepository";
import { IWebhookEventRepository } from "../../../domain/billing/repositories/IWebhookEventRepository";
import { ICheckoutIdempotencyRepository } from "../../../domain/billing/repositories/ICheckoutIdempotencyRepository";
import { IUser } from "../../../domain/auth/entities/User";
import { AppError } from "../../../utils/AppError";

const CHECKOUT_CLAIM_TTL_MS = 2 * 60 * 1000; // 2 minutes for in-progress lock
const CHECKOUT_URL_TTL_MS = 15 * 60 * 1000; // 15 minutes to reuse draft checkout URL
const PLAN_SWITCH_TTL_MS = 60 * 1000; // 1 minute to block duplicate plan-switch clicks

type PaidTier = "pro" | "byok" | "enterprise";

const PLAN_RANK: Record<string, number> = {
  free: 0,
  byok: 1,
  pro: 2,
  enterprise: 3,
};

const VALID_PAID_TIERS = new Set<string>(["pro", "byok", "enterprise"]);

@injectable()
export class PaddleService implements IBillingProvider {
  private paddle: Paddle;
  private endpointSecret: string;
  private clientUrl: string;

  constructor(
    @inject("IUserRepository") private userRepository: IUserRepository,
    @inject("ITransactionRepository")
    private transactionRepository: ITransactionRepository,
    @inject("IWebhookEventRepository")
    private webhookEventRepository: IWebhookEventRepository,
    @inject("ICheckoutIdempotencyRepository")
    private checkoutIdempotencyRepository: ICheckoutIdempotencyRepository
  ) {
    const paddleEnv =
      process.env.PADDLE_ENV?.trim().toLowerCase() === "sandbox"
        ? Environment.sandbox
        : Environment.production;

    this.paddle = new Paddle(process.env.PADDLE_API_KEY || "mock_api_key", {
      environment: paddleEnv,
    });
    this.endpointSecret =
      process.env.PADDLE_WEBHOOK_SECRET || "mock_webhook_secret";
    this.clientUrl = process.env.CLIENT_URL || "http://localhost:5173";
  }

  private getPriceMap(): Record<PaidTier, Record<"monthly" | "yearly", string>> {
    return {
      pro: {
        monthly: process.env.PADDLE_PRICE_PRO_MONTHLY || "pri_mock_pro_monthly",
        yearly: process.env.PADDLE_PRICE_PRO_YEARLY || "pri_mock_pro_yearly",
      },
      byok: {
        monthly:
          process.env.PADDLE_PRICE_BYOK_MONTHLY || "pri_mock_byok_monthly",
        yearly: process.env.PADDLE_PRICE_BYOK_YEARLY || "pri_mock_byok_yearly",
      },
      enterprise: {
        monthly:
          process.env.PADDLE_PRICE_ENTERPRISE_MONTHLY || "pri_mock_ent_monthly",
        yearly:
          process.env.PADDLE_PRICE_ENTERPRISE_YEARLY || "pri_mock_ent_yearly",
      },
    };
  }

  private getPriceId(tier: string, billingCycle: "monthly" | "yearly"): string {
    const normalizedTier = tier.toLowerCase();
    if (!VALID_PAID_TIERS.has(normalizedTier)) {
      return "";
    }
    return this.getPriceMap()[normalizedTier as PaidTier]?.[billingCycle] || "";
  }

  private getTierFromPriceId(priceId?: string | null): PaidTier | null {
    if (!priceId) return null;
    const priceMap = this.getPriceMap();
    for (const tier of Object.keys(priceMap) as PaidTier[]) {
      if (
        priceMap[tier].monthly === priceId ||
        priceMap[tier].yearly === priceId
      ) {
        return tier;
      }
    }
    return null;
  }

  private isEventStale(user: IUser | null, occurredAt: Date): boolean {
    if (!user?.lastBillingEventAt) return false;
    return occurredAt.getTime() < new Date(user.lastBillingEventAt).getTime();
  }

  async createCheckoutSession(
    userId: string,
    _email: string,
    tier: string,
    billingCycle: "monthly" | "yearly"
  ): Promise<CheckoutOrSwitchResult> {
    const normalizedTier = typeof tier === "string" ? tier.toLowerCase() : "";
    if (
      !VALID_PAID_TIERS.has(normalizedTier) ||
      (billingCycle !== "monthly" && billingCycle !== "yearly")
    ) {
      throw new AppError("Invalid plan or billing cycle selected.", 400);
    }

    const priceId = this.getPriceId(normalizedTier, billingCycle);
    if (!priceId) {
      throw new AppError(`Invalid plan selected: ${tier}`, 400);
    }

    const idempotencyKey = `checkout:${userId}:${normalizedTier}:${billingCycle}`;
    const claimId = crypto.randomUUID();
    const claim = await this.checkoutIdempotencyRepository.claim(
      idempotencyKey,
      userId,
      claimId,
      CHECKOUT_CLAIM_TTL_MS
    );

    if (!claim.acquired) {
      const { record } = claim;
      if (record.status === "in_progress") {
        throw new AppError(
          "A checkout request for this plan is already in progress. Please wait a moment and try again.",
          409
        );
      }
      if (record.action === "checkout" && record.url) {
        const latestUser = await this.userRepository.findById(userId);
        if (
          latestUser?.billingProvider === "paddle" &&
          latestUser.billingSubscriptionId &&
          latestUser.tier === normalizedTier
        ) {
          throw new AppError(
            "You are already subscribed to this plan.",
            400
          );
        }
        return { action: "checkout", url: record.url };
      }
      if (record.action === "updated") {
        return {
          action: "updated",
          tier: normalizedTier,
          billingCycle,
          message:
            record.message || "Your subscription plan has already been updated.",
        };
      }
      throw new AppError(
        "A checkout request for this plan is already being processed. Please wait a moment and try again.",
        409
      );
    }

    try {
      const user = await this.userRepository.findById(userId);

     
      if (user?.billingProvider === "paddle" && user.billingSubscriptionId) {
        let existingSubscription = null;
        try {
          existingSubscription = await this.paddle.subscriptions.get(
            user.billingSubscriptionId
          );
        } catch (err: unknown) {
          const status = (err as { status?: number })?.status;
          const code = (err as { code?: string })?.code;
          if (status !== 404 && code !== "not_found") {
            throw err;
          }
        }

        if (
          existingSubscription &&
          ["active", "trialing"].includes(existingSubscription.status)
        ) {
          const currentPriceId = existingSubscription.items?.[0]?.price?.id;
          if (currentPriceId === priceId) {
            throw new AppError(
              "You are already subscribed to this plan and billing cycle.",
              400
            );
          }

          const currentRank = PLAN_RANK[user.tier] ?? 0;
          const targetRank = PLAN_RANK[normalizedTier] ?? 0;
          const prorationBillingMode =
            targetRank >= currentRank
              ? "prorated_immediately"
              : "prorated_next_billing_period";

          const updatedSubscription = await this.paddle.subscriptions.update(
            user.billingSubscriptionId,
            {
              items: [{ priceId, quantity: 1 }],
              customData: {
                userId,
                tier: normalizedTier,
              },
              prorationBillingMode,
            }
          );

          await this.userRepository.findByIdAndUpdate(userId, {
            billingSubscriptionId: updatedSubscription.id,
            billingProvider: "paddle",
            tier: normalizedTier,
          });

          const message =
            targetRank > currentRank
              ? `Upgraded to ${normalizedTier.toUpperCase()}! Paddle prorated the unused time from your previous plan.`
              : targetRank < currentRank
                ? `Switched to ${normalizedTier.toUpperCase()}. Changes are prorated on your next billing cycle.`
                : `Updated your ${normalizedTier.toUpperCase()} billing cycle to ${billingCycle}.`;

          await this.checkoutIdempotencyRepository.markCompleted(
            idempotencyKey,
            claimId,
            { action: "updated", message },
            PLAN_SWITCH_TTL_MS
          );

          return {
            action: "updated",
            tier: normalizedTier,
            billingCycle,
            message,
          };
        }
      }

      const transaction = await this.paddle.transactions.create({
        items: [{ priceId, quantity: 1 }],
        customData: {
          userId,
          tier: normalizedTier,
        },
      });

      if (!transaction.checkout?.url) {
        throw new AppError("Failed to generate checkout url", 502);
      }

      await this.checkoutIdempotencyRepository.markCompleted(
        idempotencyKey,
        claimId,
        {
          action: "checkout",
          url: transaction.checkout.url,
          transactionId: transaction.id,
        },
        CHECKOUT_URL_TTL_MS
      );

      return {
        action: "checkout",
        url: transaction.checkout.url,
      };
    } catch (err) {
      await this.checkoutIdempotencyRepository.release(idempotencyKey, claimId);
      throw err;
    }
  }

  async createPortalSession(customerId: string): Promise<string> {
    try {
      const portalSession = await this.paddle.customerPortalSessions.create(
        customerId,
        []
      );

      return (
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (portalSession.urls as any).general?.overview ||
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (portalSession.urls as any).general?.subscriptions ||
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (portalSession.urls as any).generalSetting ||
        ""
      );
    } catch (err: unknown) {
      console.error("Error in createPortalSession SDK call:", err);
      throw err;
    }
  }

  async handleWebhookEvent(
    body: Buffer | string,
    signature: string
  ): Promise<void> {
    const eventData = await this.paddle.webhooks.unmarshal(
      body.toString(),
      this.endpointSecret,
      signature
    );
    if (!eventData) return;

    const eventId = eventData.eventId;
    const eventType = eventData.eventType;
    const occurredAt = eventData.occurredAt
      ? new Date(eventData.occurredAt)
      : new Date();

    if (eventId) {
      const claimed = await this.webhookEventRepository.claimEvent(
        eventId,
        eventType,
        occurredAt
      );
      if (!claimed) {
        console.log(
          `[PaddleWebhook] Duplicate event ignored: ${eventId} (${eventType})`
        );
        return;
      }
    }

    try {
      switch (eventType) {
        case "transaction.completed": {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const transaction = eventData.data as any;
          const userId = transaction.customData?.userId as string | undefined;

          if (userId) {
            const user = await this.userRepository.findById(userId);
            const priceId = transaction.items?.[0]?.price?.id as
              | string
              | undefined;
            const customTier =
              typeof transaction.customData?.tier === "string"
                ? transaction.customData.tier.toLowerCase()
                : undefined;
            const resolvedTier =
              this.getTierFromPriceId(priceId) ||
              (customTier && VALID_PAID_TIERS.has(customTier)
                ? (customTier as PaidTier)
                : undefined);

            if (user && !this.isEventStale(user, occurredAt)) {
              const updatePayload: Record<string, unknown> = {
                billingCustomerId: transaction.customerId,
                billingProvider: "paddle",
                lastBillingEventAt: occurredAt,
              };
              if (transaction.subscriptionId) {
                updatePayload.billingSubscriptionId = transaction.subscriptionId;
              }
              if (resolvedTier) {
                updatePayload.tier = resolvedTier;
              }
              await this.userRepository.findByIdAndUpdate(userId, updatePayload);
            } else if (user) {
              console.log(
                `[PaddleWebhook] Stale transaction.completed ignored for user ${userId}: ${eventId}`
              );
            }

            try {
              await this.checkoutIdempotencyRepository.deleteByUserId(userId);
            } catch (cleanupErr) {
              console.error(
                "[PaddleWebhook] Failed to clear checkout idempotency keys:",
                cleanupErr
              );
            }

            try {
              const amount =
                parseFloat(transaction.details?.totals?.total || "0") / 100;
              const currency =
                transaction.details?.totals?.currencyCode || "USD";

              await this.transactionRepository.create({
                userId,
                transactionId: transaction.id,
                customerId: transaction.customerId,
                subscriptionId: transaction.subscriptionId || null,
                amount,
                currency,
                tier: resolvedTier || "pro",
                status: "completed",
              });
            } catch (ledgerErr: unknown) {
              const code = (ledgerErr as { code?: number })?.code;
              if (code === 11000) {
                console.log(
                  `[PaddleWebhook] Transaction already recorded in ledger: ${transaction.id}`
                );
              } else {
                console.error(
                  "[PaddleWebhook] Failed to log transaction to ledger:",
                  ledgerErr
                );
              }
            }
          }
          break;
        }
        case "subscription.updated":
        case "subscription.canceled": {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const subscription = eventData.data as any;
          const customerId = subscription.customerId as string | undefined;
          if (!customerId) break;

          const user =
            await this.userRepository.findByBillingCustomerId(customerId);
          if (!user) break;

          if (this.isEventStale(user, occurredAt)) {
            console.log(
              `[PaddleWebhook] Stale ${eventType} ignored for customer ${customerId}: ${eventId}`
            );
            break;
          }

          const isActive = ["active", "trialing"].includes(subscription.status);

          // Ignore events from an older/different subscription so canceling a
          // superseded subscription never downgrades the user's active plan.
          if (
            user.billingSubscriptionId &&
            subscription.id &&
            user.billingSubscriptionId !== subscription.id
          ) {
            console.log(
              `[PaddleWebhook] Ignoring ${eventType} for non-current subscription ${subscription.id} (current: ${user.billingSubscriptionId})`
            );
            break;
          }

          const updatePayload: Record<string, unknown> = {
            billingSubscriptionId: isActive ? subscription.id : null,
            billingProvider: "paddle",
            lastBillingEventAt: occurredAt,
          };

          if (isActive) {
            const priceId = subscription.items?.[0]?.price?.id as
              | string
              | undefined;
            const customTier =
              typeof subscription.customData?.tier === "string"
                ? subscription.customData.tier.toLowerCase()
                : undefined;
            const resolvedTier =
              this.getTierFromPriceId(priceId) ||
              (customTier && VALID_PAID_TIERS.has(customTier)
                ? (customTier as PaidTier)
                : undefined);

            if (resolvedTier) {
              updatePayload.tier = resolvedTier;
            }
          } else {
            updatePayload.tier = "free";
          }

          await this.userRepository.updateByBillingCustomerId(
            customerId,
            updatePayload
          );
          break;
        }
      }
    } catch (err: unknown) {
      if (eventId) {
        await this.webhookEventRepository.releaseEvent(eventId);
      }
      throw err;
    }
  }
}
