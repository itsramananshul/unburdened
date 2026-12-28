// Offline action queue for the inbox. While the browser is offline, safe changes (archive,
// labels, read state, star) are kept here and replayed when the connection is back. Sending
// is never queued: a message written offline stays in the compose window, marked as not sent,
// until the owner presses Send again while online. Pure module (no DOM), tested directly.

/** Actions that may wait for the connection and replay by themselves. */
export const SAFE_ACTIONS = Object.freeze(['archive', 'inbox', 'label_add', 'label_remove', 'read', 'unread', 'star', 'unstar']);

/** Most queued changes kept; older ones are dropped first. */
export const MAX_QUEUE = 200;

export function canQueue(item) {
  return Boolean(item) && item.kind === 'action' && SAFE_ACTIONS.includes(item.action);
}

/**
 * Add an item to the queue. Returns { queue, queued, reason }. Anything that is not a safe
 * action (a send above all) is refused with a reason to show the owner.
 */
export function enqueue(queue, item) {
  const list = Array.isArray(queue) ? queue.slice() : [];
  if (!item || typeof item !== 'object') return { queue: list, queued: false, reason: 'Nothing to queue.' };
  if (item.kind === 'send') {
    return { queue: list, queued: false, reason: 'You are offline, so this message was not sent. It stays here; press Send again when you are back online.' };
  }
  if (!canQueue(item)) return { queue: list, queued: false, reason: 'This needs a connection. Try again when you are back online.' };
  const clean = {
    kind: 'action',
    action: item.action,
    ...(Array.isArray(item.threadIds) ? { threadIds: item.threadIds.slice(0, 200).map(String) } : {}),
    ...(Array.isArray(item.emailIds) ? { emailIds: item.emailIds.slice(0, 500).map(String) } : {}),
    ...(typeof item.label === 'string' ? { label: item.label } : {}),
    at: typeof item.at === 'number' ? item.at : Date.now(),
  };
  list.push(clean);
  while (list.length > MAX_QUEUE) list.shift();
  return { queue: list, queued: true, reason: null };
}

/** The items to replay, in order. Anything unsafe that got into storage is left out. */
export function replayPlan(queue) {
  return (Array.isArray(queue) ? queue : []).filter((item) => canQueue(item));
}

/** Request body for one queued item (POST /api/mail/action). */
export function requestFor(item) {
  if (!canQueue(item)) throw new Error('not a replayable item');
  const body = { action: item.action };
  if (item.threadIds) body.threadIds = item.threadIds;
  if (item.emailIds) body.emailIds = item.emailIds;
  if (item.label) body.label = item.label;
  return { method: 'POST', path: '/api/mail/action', body };
}
