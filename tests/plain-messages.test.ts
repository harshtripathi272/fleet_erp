import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import '../src/core/errors/zodMessages.js';
import { applyRate } from '../src/modules/finance/finance.service.js';

const messages = (schema: z.ZodType, input: unknown) => {
  const r = schema.safeParse(input);
  return r.success ? [] : r.error.issues.map((i) => i.message);
};

test('missing fields read as plain words, not Zod internals', () => {
  const schema = z.object({ name: z.string(), count: z.number(), kind: z.enum(['a', 'b']) });
  assert.deepEqual(messages(schema, {}), ['Required', 'Required', 'Choose one']);
  assert.deepEqual(messages(schema, { name: 'x', count: 'abc', kind: 'a' }), ['Enter a number']);
});

test('custom messages are kept', () => {
  assert.deepEqual(messages(z.string().min(3, 'Too short'), 'ab'), ['Too short']);
});

test('applyRate rounds halves away from zero, so a reversal mirrors the original', () => {
  assert.equal(applyRate(250, 0.01, 2, 2), 3);
  assert.equal(applyRate(-250, 0.01, 2, 2), -3);
  assert.equal(applyRate(0, 1, 2, 2), 0);
});
