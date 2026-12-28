// "undo that" through the agent, and the intent rules for moving into a named folder.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isUserDirected } from '../src/agent/intent.ts';
import { setupAgentEnv, fencedJson } from './helpers/agent-fakes.ts';

const said = (text: string) => ({ userMessages: [text] });

test('intent: moving into a named folder counts as asking to create it and to move', () => {
  const q = "Move the email '[Test] The Weekly Byte #47' to a folder called Newsletters.";
  assert.equal(isUserDirected('create_folder', said(q)), true);
  assert.equal(isUserDirected('bulk_apply', said(q)), true);
  assert.equal(isUserDirected('create_folder', said('Move all newsletters from last month to a folder called Newsletters')), true);
  assert.equal(isUserDirected('create_folder', said('file these in a new folder named Receipts')), true);
  assert.equal(isUserDirected('bulk_apply', said('put the receipt into Archive')), true);
  // Not asked for:
  assert.equal(isUserDirected('create_folder', said('Summarize my latest email')), false);
  assert.equal(isUserDirected('bulk_apply', said('What is in my inbox?')), false);
  assert.equal(isUserDirected('create_folder', said('Which folder has the most mail?')), false);
});

test('intent: undo and label requests', () => {
  for (const q of ['undo that', 'Undo the last change', 'revert it', 'put them back', 'take that back', 'roll back the move']) {
    assert.equal(isUserDirected('undo', said(q)), true, q);
  }
  for (const q of ['summarize this thread', 'what did I do yesterday?', 'move these to Archive']) {
    assert.equal(isUserDirected('undo', said(q)), false, q);
  }
  assert.equal(isUserDirected('add_label', said('label these as receipts')), true);
  assert.equal(isUserDirected('add_label', said("Tag the two '[Unburdened test]' receipt emails as Receipts.")), true);
  assert.equal(isUserDirected('add_label', said('tag these Receipts')), true);
  assert.equal(isUserDirected('add_label', said('what tags does this email have?')), false);
  assert.equal(isUserDirected('remove_label', said('remove the label from it')), true);
});

test('undo tool: "undo that" reverses the most recent change; asking for nothing else does not run it', async () => {
  const env = await setupAgentEnv();
  try {
    const s = env.server;
    const ids = [0, 1, 2].map((i) => s.addEmail({ from: 'digest@example.test', subject: `Digest ${i}`, text: 'news' }));
    const moved = await env.runtime.callTool(
      'bulk_apply',
      { search: { from: 'digest@example.test' }, action: { type: 'move', folder: 'Archive' } },
      { approved: false, conversationId: null, userContext: said('move all the digests to Archive') },
    );
    assert.equal(moved.isError, false, moved.content);
    assert.equal(moved.pendingAction, undefined);
    for (const id of ids) assert.deepEqual(s.snapshot(id).mailboxIds, [s.archiveId]);

    // Not asked for: the undo becomes a pending action and nothing changes.
    const unasked = await env.runtime.callTool('undo', {}, { approved: false, conversationId: null, userContext: said('summarize my inbox') });
    assert.ok(unasked.pendingAction, 'undo without a user request must wait for approval');
    for (const id of ids) assert.deepEqual(s.snapshot(id).mailboxIds, [s.archiveId]);

    // Asked for: the batch goes back to the Inbox in one step.
    const undone = await env.runtime.callTool('undo', {}, { approved: false, conversationId: null, userContext: said('undo that') });
    assert.equal(undone.isError, false, undone.content);
    const data = fencedJson(undone.content)!.result as Record<string, any>;
    assert.equal(data.undone, true);
    assert.equal(data.tool, 'bulk_apply');
    assert.equal(data.details.restored, 3);
    for (const id of ids) assert.deepEqual(s.snapshot(id).mailboxIds, [s.inboxId]);

    // Nothing left to undo.
    const again = await env.runtime.callTool('undo', {}, { approved: false, conversationId: null, userContext: said('undo that') });
    assert.equal(again.isError, true);
    assert.match(again.errorMessage ?? '', /no recent change/i);
  } finally {
    await env.dispose();
  }
});
