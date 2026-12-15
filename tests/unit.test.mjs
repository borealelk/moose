import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { webhookHeaders } from '../src/core/webhook.ts';

test('signs exact timestamp and UTF-8 body', () => {
  const headers = webhookHeaders('{"name":"Björk"}', 'key', '123');
  assert.equal(headers['X-Moose-Timestamp'], '123');
  assert.equal(headers['X-Moose-Signature'],
    createHmac('sha256', 'key').update('123.{"name":"Björk"}').digest('hex'));
});

test('standalone callbacks do not advertise a signature without a key', () => {
  assert.deepEqual(webhookHeaders('{}'), { 'Content-Type': 'application/json' });
});
