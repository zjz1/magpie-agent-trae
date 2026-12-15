import { randomBytes } from 'node:crypto';

function prefixLength(left, right) {
  let count = 0;
  while (count < left.length && count < right.length && left[count] === right[count]) count++;
  return count;
}

function overlapCount(incoming, recent) {
  const available = [...recent];
  let count = 0;
  for (const value of incoming) {
    const index = available.indexOf(value);
    if (index < 0) continue;
    count++;
    available.splice(index, 1);
  }
  return count;
}

function score(signature, snapshot) {
  if (snapshot.first === signature.first) {
    const prefix = prefixLength(signature.recent, snapshot.recent);
    if (prefix >= 2 && signature.recent.length !== snapshot.recent.length) return 100 + prefix;
    if (signature.recent.length > snapshot.recent.length && prefix === snapshot.recent.length && signature.recent.length > 1) return 100 + prefix;
    return 0;
  }
  const prefix = prefixLength(signature.recent, snapshot.recent);
  if (prefix >= 2) return 50 + prefix;
  if (signature.recent.length === 1 && snapshot.recent.includes(signature.first)) return 30;
  const overlap = overlapCount(signature.recent, snapshot.recent);
  if (overlap >= 2) return 20 + overlap;
  return 0;
}

export function createAttribution(store, now = Date.now) {
  function match(signature) {
    store.prune();
    const candidates = store.candidates(signature).filter(record => store.ttlMs <= 0 || now() - record.seen <= store.ttlMs);
    let best = null, bestScore = 0, ties = 0;
    for (const record of candidates) {
      const recordScore = Math.max(...record.snapshots.map(snapshot => score(signature, snapshot)));
      if (recordScore > bestScore) { best = record; bestScore = recordScore; ties = 1; }
      else if (recordScore === bestScore && recordScore > 0) ties++;
    }
    return ties === 1 ? best : null;
  }

  function resolve(signature) {
    const existing = match(signature);
    if (existing) {
      store.remember(existing, signature);
      return { id: existing.id, header: null, source: 'continuation', trusted: !!existing.parentId || existing.source === 'trae',
        ...(existing.parentId ? { parentId: existing.parentId } : {}) };
    }
    const current = now();
    let id;
    do { id = `trae-${randomBytes(12).toString('hex')}`; } while (store.byId(id));
    store.add({ id, source: 'local', created: current, seen: current, calls: 1,
      snapshots: [{ first: signature.first, recent: signature.recent }] });
    return { id, header: null, source: 'first-user', trusted: false };
  }

  return { match, resolve };
}
