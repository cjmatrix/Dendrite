export type CheckoutOrSwitchResult =
  | { action: "checkout"; url: string }
  | { action: "updated"; tier: string; billingCycle: "monthly" | "yearly"; message: string };

export interface IBillingProvider {
  createCheckoutSession(
    userId: string,
    email: string,
    tier: string,
    billingCycle: "monthly" | "yearly"
  ): Promise<CheckoutOrSwitchResult>;
  createPortalSession(customerId: string): Promise<string>;
  handleWebhookEvent(body: Buffer | string, signature: string): Promise<void>;
}
