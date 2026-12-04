import assert from 'node:assert/strict';

import { renderSummaryScope, summaryScope } from '../lib/progress-facts.js';
import { buildCheckpointBlocks } from '../lib/region.js';
import { buildSummaryRequest, canonicalMessageBytes } from '../lib/summary-budget.js';

const results = [];
async function test(name, fn) {
  const started = performance.now();
  try {
    await fn();
    results.push({ name, pass: true, ms: Math.round(performance.now() - started) });
  } catch (error) {
    results.push({
      name,
      pass: false,
      ms: Math.round(performance.now() - started),
      error: error?.message ?? String(error),
      stack: error?.stack,
    });
  }
}

const TAIL_FACT = 'Messages visible below this checkpoint do not necessarily contain the full session history.';

await test('renderSummaryScope-neutral-tail-slice-fact-integer-missing-and-nonmonotonic', () => {
  // 1) Null / falsy scope
  assert.equal(renderSummaryScope(null), '');
  assert.equal(renderSummaryScope(undefined), '');

  // 2) Standard integer scope preserves original prefix verbatim and ends with neutral tail-slice fact
  const standard = renderSummaryScope({ count: 11, start: 4, end: 34 });
  assert.equal(
    standard,
    'Scope: 11 selected surface messages (seq 4–34), including carried older sources. This is a local history summary. Other messages may remain outside this span. Newer original reports govern the SAME work item. Missing here does not mean globally unknown. ' +
      TAIL_FACT,
  );
  assert.equal(/seq\s*>|undefined/i.test(standard), false);
  // Zero mandatory retrieval imperatives or question-mark triggers
  assert.equal(/\?|history_search|history_read|history_list|\bmust\b|\balways\b/i.test(standard), false);

  // 3) Missing end / missing count / missing start never emits undefined or seq >
  for (const incomplete of [
    { count: 3, start: 1 },
    { count: 3 },
    { start: 0, end: 5 },
    {},
  ]) {
    const out = renderSummaryScope(incomplete);
    assert.ok(out.endsWith(TAIL_FACT));
    assert.equal(/seq\s*>|undefined/i.test(out), false, `unexpected undefined/seq> for ${JSON.stringify(incomplete)}: ${out}`);
  }

  // 4) Non-monotonic surface ([0, 100, 6, 7, 8] -> start=0, end=100, count=5) makes no false seq > 100 claim
  const nonMonoScope = summaryScope(null, [0, 100, 6, 7, 8]);
  assert.deepEqual(nonMonoScope, { start: 0, end: 100, count: 5 });
  const nonMonoOut = renderSummaryScope(nonMonoScope);
  assert.ok(nonMonoOut.endsWith(TAIL_FACT));
  assert.equal(/seq\s*>/i.test(nonMonoOut), false);
  assert.equal(/undefined/i.test(nonMonoOut), false);
});

await test('renderSummaryScope-byte-accounting-across-summary-request-and-checkpoint-blocks', () => {
  const scope = { count: 4, start: 1, end: 8 };
  const rendered = renderSummaryScope(scope);
  const oldWithoutTail =
    'Scope: 4 selected surface messages (seq 1–8), including carried older sources. This is a local history summary. Other messages may remain outside this span. Newer original reports govern the SAME work item. Missing here does not mean globally unknown.';
  const deltaBytes = Buffer.byteLength(rendered, 'utf8') - Buffer.byteLength(oldWithoutTail, 'utf8');
  assert.equal(deltaBytes, Buffer.byteLength(` ${TAIL_FACT}`, 'utf8'));

  const reqWithScope = buildSummaryRequest(
    {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'History item.' }] }],
      progress: { scope },
    },
    { language: 'en' },
  );
  const reqNoScope = buildSummaryRequest(
    {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'History item.' }] }],
    },
    { language: 'en' },
  );
  const reqDiffBytes = canonicalMessageBytes(reqWithScope.messages) - canonicalMessageBytes(reqNoScope.messages);
  assert.ok(reqDiffBytes >= deltaBytes);

  const blocksWithScope = buildCheckpointBlocks(
    [{ type: 'text', text: '## 1. Active Constraints and Parameters\nKeep safe.\n\n## 2. Verified State and Artifacts\nDone.\n\n## 3. Decisions, Open Issues and Next\nNext.\n\n## 4. Verbatim User Anchors\n[filled by engine]' }],
    [],
    '',
    { progress: { scope } },
  );
  const blocksNoScope = buildCheckpointBlocks(
    [{ type: 'text', text: '## 1. Active Constraints and Parameters\nKeep safe.\n\n## 2. Verified State and Artifacts\nDone.\n\n## 3. Decisions, Open Issues and Next\nNext.\n\n## 4. Verbatim User Anchors\n[filled by engine]' }],
    [],
    '',
  );
  const cpDiffBytes =
    canonicalMessageBytes([{ role: 'user', content: blocksWithScope }]) -
    canonicalMessageBytes([{ role: 'user', content: blocksNoScope }]);
  assert.ok(cpDiffBytes >= deltaBytes);
});

let passed = 0;
let failed = 0;
for (const r of results) {
  if (r.pass) {
    passed += 1;
  } else {
    failed += 1;
    console.error(`  FAIL ${r.name}: ${r.error}`);
    if (r.stack) console.error(r.stack);
  }
}

console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
