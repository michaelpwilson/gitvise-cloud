/** Raised when a Stripe event references state we do not have yet. Stripe retries on a non-2xx response. */
export class RetryableWebhookError extends Error {
  override readonly name = 'RetryableWebhookError';
}
