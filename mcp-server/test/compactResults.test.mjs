import assert from 'node:assert/strict';
import test from 'node:test';

import { compactToolResult } from '../src/compactResults.js';

test('compact find results retain action evidence while removing repeated metadata', () => {
  const element = {
    id: 'opaque-1', label: 'Pricing', context: 'Pro Plan row', matchScore: 100, tag: 'a', type: null,
    role: null, href: 'https://example.com/plans', value: null, checked: false,
    disabled: false, contentEditable: false, region: 'navigation', visible: true,
    inViewport: true, geometry: { x: 1, y: 2, width: 100, height: 20 },
    labelSources: { ariaLabel: 'Pricing' },
    exactIdAction: {
      tool: 'click_element', arguments: { id: 'opaque-1' },
      useWhen: 'repeated prose', note: 'more repeated prose',
    },
  };
  const payload = compactToolResult('find_elements', { success: true, elements: [element] }, true);
  assert.equal(payload.elements[0].id, 'opaque-1');
  assert.equal(payload.elements[0].context, 'Pro Plan row');
  assert.equal(payload.elements[0].actionTool, 'click_element');
  assert.equal(payload.elements[0].href, 'https://example.com/plans');
  assert.equal(payload.elements[0].geometry, undefined);
  assert.equal(payload.elements[0].labelSources, undefined);
  assert.equal(payload.elements[0].exactIdAction, undefined);
  assert.match(payload.candidateIdRule, /exact candidate id/);
});

test('compact scans retain actionable fields and discard geometry diagnostics', () => {
  const payload = compactToolResult('get_page_elements', {
    success: true,
    elements: [{ id: 'h1', label: 'Monthly', role: 'button', checked: true, inViewport: true, rect: { x: 1, y: 2 } }],
  }, true);
  assert.deepEqual(payload.elements[0], {
    id: 'h1', label: 'Monthly', role: 'button', checked: true, inViewport: true,
  });
  assert.match(payload.elementIdRule, /exact element id/);
});

test('compaction is opt-in and does not affect unrelated tools', () => {
  const payload = { elements: [{ geometry: { x: 1 } }] };
  assert.equal(compactToolResult('find_elements', payload, false), payload);
  assert.equal(compactToolResult('scan_products', payload, true), payload);
});
