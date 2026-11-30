import test from 'node:test';
import assert from 'node:assert/strict';
import { formatGeminiError } from './geminiSearch.ts';

test('formatGeminiError turns raw 429 JSON error into readable Russian message', () => {
  const raw = new Error(
    '{"error":{"code":429,"message":"You exceeded your current quota","status":"RESOURCE_EXHAUSTED"}}',
  );
  const formatted = formatGeminiError(raw);
  assert.ok(formatted.includes('429'));
  assert.ok(formatted.includes('Settings'));
  assert.ok(!formatted.includes('{"error"'));
});

test('formatGeminiError handles API_KEY_INVALID gracefully', () => {
  const formatted = formatGeminiError(new Error('API_KEY_INVALID: bad key'));
  assert.ok(formatted.includes('Settings'));
});
