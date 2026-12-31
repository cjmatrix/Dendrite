export interface IWebhookEventRepository {
  claimEvent(eventId: string, eventType: string, occurredAt: Date): Promise<boolean>;
  releaseEvent(eventId: string): Promise<void>;
}
