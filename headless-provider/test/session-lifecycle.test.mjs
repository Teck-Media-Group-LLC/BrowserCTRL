import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { SessionContextManager } from '../src/contextManager.js';
import { HeadlessExecutor } from '../src/executor.js';

class Context extends EventEmitter {
  closed = false;
  async close() { this.closed = true; this.emit('close'); }
}
const command = (action, executionContextId, sessionId = 'owner') => ({ action, args: {}, brokerSession: { sessionId, executionContextId } });

test('tracked open/close is idempotent, enforces ownership and never recreates a lost explicit context', async () => {
  const contexts = [];
  const lost = [];
  const manager = new SessionContextManager({ async newContext() { const context = new Context(); contexts.push(context); return context; } },
    { explicitLifecycle: true, capabilities: { supportedTools: ['list_tabs'] }, onContextLost: id => lost.push(id) });
  const executor = new HeadlessExecutor(manager);
  const first = await executor.execute(command('SESSION_OPEN', 'ctx-a'));
  assert.equal(first.executionContextId, 'ctx-a');
  assert.deepEqual(first.capabilities.supportedTools, ['list_tabs']);
  await executor.execute(command('SESSION_OPEN', 'ctx-a'));
  assert.equal(contexts.length, 1);
  assert.equal((await executor.execute(command('LIST_TABS', 'ctx-a', 'foreign'))).code, 'CONTEXT_LOST');
  assert.equal((await executor.execute(command('SESSION_CLOSE', 'ctx-a', 'foreign'))).code, 'CONTEXT_LOST');
  await executor.execute(command('SESSION_OPEN', 'ctx-b'));
  await executor.execute(command('SESSION_CLOSE', 'ctx-a'));
  await executor.execute(command('SESSION_CLOSE', 'ctx-a'));
  assert.equal(contexts[0].closed, true);
  assert.equal(contexts[1].closed, false);
  assert.deepEqual(lost, []);
  await contexts[1].close();
  assert.deepEqual(lost, ['ctx-b']);
  assert.equal((await executor.execute(command('LIST_TABS', 'ctx-b'))).code, 'CONTEXT_LOST');
  assert.equal(contexts.length, 2);
  await manager.close();
});

test('reconciliation and creation serialize; precommit STATUS cannot close a just-opened context', async () => {
  let finish;
  const context = new Context();
  const manager = new SessionContextManager({ newContext: () => new Promise(resolve => { finish = () => resolve(context); }) }, { explicitLifecycle: true });
  const opening = manager.openSession('owner', 'ctx-new');
  await Promise.resolve();
  const stale = manager.reconcileSessions([]);
  finish();
  await opening;
  await stale;
  assert.equal(context.closed, false);
  await manager.reconcileSessions([{ sessionId: 'owner', executionContextId: 'ctx-old' }]);
  assert.equal(context.closed, false);
  await manager.reconcileSessions([{ sessionId: 'owner', executionContextId: 'ctx-new' }]);
  await manager.reconcileSessions([]);
  assert.equal(context.closed, true);
  await manager.close();
});

test('failed close remains tracked so reconciliation can retry teardown', async () => {
  const context = new Context();
  const manager = new SessionContextManager({ newContext: async () => context }, { explicitLifecycle: true });
  await manager.openSession('owner', 'ctx-retry');
  await manager.reconcileSessions([{ sessionId: 'owner', executionContextId: 'ctx-retry' }]);
  const close = context.close.bind(context);
  context.close = async () => { throw new Error('temporary failure'); };
  await assert.rejects(manager.closeContext('owner', 'ctx-retry'));
  assert.equal(manager.sessions.has('ctx-retry'), true);
  context.close = close;
  await manager.reconcileSessions([]);
  assert.equal(context.closed, true);
  assert.equal(manager.sessions.has('ctx-retry'), false);
});
