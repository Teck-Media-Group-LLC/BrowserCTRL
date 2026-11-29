import assert from 'node:assert/strict';
import test from 'node:test';

import { aggregateResults, parseRepeatArgs } from '../repeat.mjs';

test('repeat arguments separate trial count from runner arguments', () => {
  assert.deepEqual(parseRepeatArgs(['--runs', '4', '--task-id', '151']), {
    runs: 4,
    runnerArgs: ['--task-id', '151'],
  });
  assert.throws(() => parseRepeatArgs(['--runs', '1']), /2 to 50/);
});

test('repeat aggregation reports cross-run and per-task variance', () => {
  const makeResult = (taskId, ms, tokens) => ({
    task_id: taskId,
    env_status: 'success',
    metrics: {
      end_to_end_ms: ms,
      steps: 3,
      usage: { total_tokens: tokens },
      browserctrl: { tool_response_bytes: 5000, failed_tool_calls: 0 },
    },
  });
  const aggregate = aggregateResults([
    makeResult('151', 100, 1000),
    makeResult('151', 300, 3000),
  ], ['/run/one', '/run/two']);
  assert.equal(aggregate.run_count, 2);
  assert.equal(aggregate.per_task['151'].end_to_end_ms.mean, 200);
  assert.equal(aggregate.per_task['151'].end_to_end_ms.standard_deviation, 100);
  assert.equal(aggregate.per_task['151'].end_to_end_ms.p95, 300);
});
