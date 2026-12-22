/** web-push 4 ships no types; these are the parts Proba uses. */
declare module "web-push" {
  export interface VapidKeys {
    publicKey: string;
    privateKey: string;
  }
  export function generateVAPIDKeys(): VapidKeys;
  export class WebPushError extends Error {
    readonly statusCode: number;
    readonly body: string;
  }
  export function sendNotification(
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
    payload: string,
    options: {
      vapidDetails: VapidKeys & { subject: string };
      TTL: number;
      urgency?: "very-low" | "low" | "normal" | "high";
      /** At most 32 URL-safe characters: a newer message takes the place of an undelivered one. */
      topic?: string;
      timeout?: number;
    },
  ): Promise<{ statusCode: number }>;
}
