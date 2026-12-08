import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatAgentUsageMeta,
  isOpaqueSessionId,
  resolveDisplayLabel,
} from '../src/agentCompanionLabel.ts';

// Same key derivation as AgentCompanionController.handleEvent().
const labelFor = (session, source) =>
  resolveDisplayLabel(session, source, (session || source || 'AI').trim() || 'AI');

test('agent companion label: hyphenated machine ids fall back to the client name', () => {
  // ZCode hooks (`KuroCat --hook --source ZCode`) forward `session_id` as "sess_<uuid>".
  assert.equal(isOpaqueSessionId('sess_814b715b-056c-4548-95b8-7a8442952a48'), true);
  assert.equal(labelFor('sess_814b715b-056c-4548-95b8-7a8442952a48', 'ZCode'), 'ZCode');
  assert.equal(labelFor('turn_33270549-0fbd-4bbb-8e68-aee790c4b03d', 'ZCode'), 'ZCode');
  assert.equal(labelFor('thread-1A2B3C4D-5E6F-7089-90AB-CDEF01234567', 'Claude'), 'Claude');
  assert.equal(labelFor('sess_1a2b3c4d_5e6f', 'Codex'), 'Codex');
});

test('agent companion label: ids that were already opaque stay opaque', () => {
  for (const id of [
    '',
    'dsh:abc123',
    '8f4c2d1e-7b3a-4c5d-9e6f-1a2b3c4d5e6f',
    'sess_abc123',
    'task-1234',
    't-1234',
    'thread123456',
    'conv-1a2b3c',
    'deadbeefcafef00d',
  ]) {
    assert.equal(isOpaqueSessionId(id), true, id);
    assert.equal(labelFor(id, 'Cursor'), 'Cursor', id);
  }
});

test('agent companion label: custom session names are still shown verbatim', () => {
  for (const name of [
    'frontend',
    'worker-1',
    'task-worker-1',
    'turn-table',
    'thread-pool',
    't-1',
    'task-1',
    'sess',
  ]) {
    assert.equal(isOpaqueSessionId(name), false, name);
    assert.equal(labelFor(name, 'ZCode'), name, name);
  }
  assert.equal(labelFor(undefined, 'ZCode'), 'ZCode');
  assert.equal(labelFor('', 'ZCode'), 'ZCode');
  assert.equal(labelFor('frontend', ''), 'frontend');
  assert.equal(labelFor('', ''), 'AI');
});

test('agent usage meta: formats currency, cost precision, cache hit %, and token counts', () => {
  // Full 3-segment example (default CNY -> ¥)
  assert.equal(
    formatAgentUsageMeta({
      cost: 0.0012,
      inputTokens: 10_000,
      outputTokens: 800,
      cacheReadTokens: 50_000,
      cacheWriteTokens: 10_000,
    }),
    '¥0.0012 · 缓存 83% · 70.8k tok',
  );

  // Custom localized cache label & USD currency
  assert.equal(
    formatAgentUsageMeta(
      {
        cost: 0.045,
        currency: 'USD',
        inputTokens: 200,
        outputTokens: 642,
      },
      'cache',
    ),
    '$0.045 · 842 tok',
  );

  // Cost precision tiers: 0, <0.01 (4dp), <10 (2..3dp trimming 3rd trailing zero), >=10 (2dp)
  assert.equal(formatAgentUsageMeta({ cost: 0 }), '¥0');
  assert.equal(formatAgentUsageMeta({ cost: 0, currency: 'USD' }), '$0');
  assert.equal(formatAgentUsageMeta({ cost: 0.0005, currency: 'EUR' }), '€0.0005');
  assert.equal(formatAgentUsageMeta({ cost: 0.04, currency: 'GBP' }), '£0.04');
  assert.equal(formatAgentUsageMeta({ cost: 1.25, currency: 'RMB' }), '¥1.25');
  assert.equal(formatAgentUsageMeta({ cost: 1.254, currency: 'JPY' }), '¥1.254');
  assert.equal(formatAgentUsageMeta({ cost: 12.5, currency: 'CNY' }), '¥12.50');
  assert.equal(formatAgentUsageMeta({ cost: 12.5, currency: 'HKD' }), 'HKD 12.50');

  // Token scaling tiers: raw / k / M
  assert.equal(formatAgentUsageMeta({ inputTokens: 842 }), '842 tok');
  assert.equal(formatAgentUsageMeta({ inputTokens: 70_800 }), '70.8k tok');
  assert.equal(formatAgentUsageMeta({ inputTokens: 1_000_000, outputTokens: 200_000 }), '1.2M tok');
  assert.equal(formatAgentUsageMeta({ inputTokens: 999_999 }), '1M tok');

  // Cache hit rate requires cacheReadTokens > 0; 100% when inputTokens omitted
  assert.equal(
    formatAgentUsageMeta({ cacheReadTokens: 5_000, outputTokens: 500 }, '缓存'),
    '缓存 100% · 5.5k tok',
  );
  assert.equal(
    formatAgentUsageMeta({ inputTokens: 5_000, cacheReadTokens: 0, outputTokens: 500 }),
    '5.5k tok',
  );

  // Empty / invalid inputs return ''
  assert.equal(formatAgentUsageMeta(null), '');
  assert.equal(formatAgentUsageMeta(undefined), '');
  assert.equal(formatAgentUsageMeta({}), '');
  assert.equal(formatAgentUsageMeta({ currency: 'USD' }), '');
  assert.equal(formatAgentUsageMeta({ cost: -1, inputTokens: 0, outputTokens: 0 }), '');
  assert.equal(formatAgentUsageMeta({ cost: Number.NaN }), '');
  assert.equal(formatAgentUsageMeta({ cost: Number.POSITIVE_INFINITY }), '');
});
