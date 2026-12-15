import { createHmac } from 'node:crypto';

export function webhookHeaders(body: string, secret?: string, timestamp = String(Date.now())) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (secret) {
    headers['X-Moose-Timestamp'] = timestamp;
    headers['X-Moose-Signature'] = createHmac('sha256', secret).update(timestamp + '.' + body).digest('hex');
  }
  return headers;
}
