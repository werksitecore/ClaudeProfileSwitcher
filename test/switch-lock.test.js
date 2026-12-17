const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const storage = require('../src/storage');
const { transferSession, transferEach, transferWorkspace } = require('../src/history');

// The per-profile switch lock (.profile-switch-lock): owner record, status,
// confirmed release of a stale lock, recovery locks, and the UI around it.
// Everything runs under .test-tmp.
const ID = '12345678-1234-1234-1234-123456789abc';
const PROJECT = 'proj';
const line = text => JSON.stringify({ type: 'user', sessionId: ID, cwd: process.cwd(), message: { role: 'user', content: text } }) + '\n';
const REL = path.join('projects', PROJECT, `${ID}.jsonl`);
const DEAD = () => false, ALIVE = () => true;
const OTHER_PID = 999999;
const MINUTE = 60 * 1000;
async function write(file, data) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, data); }
async function exists(file) { return !!(await fs.lstat(file).catch(() => null)); }
// Every file and folder under dir, with file contents.
async function tree(dir) {
  const out = {};
  async function visit(d, base) {
    for (const name of (await fs.readdir(d)).sort()) {
      const p = path.join(d, name), rel = base ? `${base}/${name}` : name, s = await fs.lstat(p);
      if (s.isDirectory()) { out[rel + '/'] = ''; await visit(p, rel); } else out[rel] = await fs.readFile(p, 'utf8');
    }
  }
  await visit(dir, '');
  return out;
}
async function env(t, { deep = false } = {}) {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const top = await fs.mkdtemp(path.join(base, 'switch-lock-'));
  t.after(() => fs.rm(top, { recursive: true, force: true }));
  let root = top;
  while (deep && root.length < 200) root = path.join(root, 'deep-folder-segment-0123456789');
  await fs.mkdir(root, { recursive: true });
  const store = path.join(root, 'switcher');
  const a = { id: 'a', name: 'Alpha', directory: path.join(store, 'profiles', 'aaaaaaaa-0000-0000-0000-00000000000a') };
  const b = { id: 'b', name: 'Menon', directory: path.join(store, 'profiles', 'bbbbbbbb-0000-0000-0000-00000000000b') };
  await write(path.join(a.directory, REL), line('from alpha'));
  await write(path.join(b.directory, REL), line('older in menon'));
  await write(path.join(b.directory, '.credentials.json'), 'secret');
  const lock = path.join(b.directory, '.profile-switch-lock');
  return { root, store, a, b, lock, session: { id: ID, project: PROJECT, cwd: process.cwd() } };
}
async function plantLock(e, owner, { age = 0 } = {}) {
  await fs.mkdir(e.lock);
  if (owner) await fs.writeFile(path.join(e.lock, 'owner.json'), JSON.stringify(owner));
  if (age) { const when = new Date(Date.now() - age); await fs.utimes(e.lock, when, when); }
}
const owner = extra => ({ pid: OTHER_PID, started: '2026-12-10T09:30:00.000Z', purpose: 'transfer', token: crypto.randomUUID(), sessionId: ID, ...extra });

test('a lock whose owner is alive is live and is never released', async t => {
  const e = await env(t);
  await plantLock(e, owner());
  const state = await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store, alive: ALIVE });
  assert.equal(state.status, 'live');
  await assert.rejects(storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store, alive: ALIVE }), /may still be running/);
  assert.equal(await exists(path.join(e.lock, 'owner.json')), true);
});

test('a lock whose owner stopped is stale, and release removes only owner.json and the lock folder', async t => {
  const e = await env(t);
  await plantLock(e, owner());
  const before = await tree(e.store);
  const state = await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store, alive: DEAD });
  assert.equal(state.status, 'stale');
  assert.equal(state.since, '2026-12-10T09:30:00.000Z');
  assert.equal(await storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store, alive: DEAD }), true);
  const after = await tree(e.store);
  const removed = Object.keys(before).filter(k => !(k in after));
  const lockRel = path.relative(e.store, e.lock).split(path.sep).join('/');
  assert.deepEqual(removed.sort(), [`${lockRel}/`, `${lockRel}/owner.json`].sort());
  for (const k of Object.keys(after)) if (!k.startsWith('.storage-lock') && !k.startsWith('backups')) assert.equal(after[k], before[k], k);
  assert.equal((await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store })).status, 'free');
  // Released twice: nothing to do.
  assert.equal(await storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store, alive: DEAD }), false);
  // The store lock taken for the release is gone again.
  assert.equal(await storage.readStoreLock(e.store), null);
});

test('an empty lock from an older version is legacy-stale after 30 minutes, and not before', async t => {
  const e = await env(t);
  await plantLock(e, null);
  assert.equal((await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store })).status, 'live');
  await assert.rejects(storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store }), /not cleared/);
  assert.equal(await exists(e.lock), true);
  // 29 minutes is not enough.
  const recent = new Date(Date.now() - 29 * MINUTE);
  await fs.utimes(e.lock, recent, recent);
  assert.equal((await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store })).status, 'live');
  const when = new Date(Date.now() - 31 * MINUTE);
  await fs.utimes(e.lock, when, when);
  const state = await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store });
  assert.equal(state.status, 'legacy-stale');
  assert.equal(state.owner.unreadable, true);
  assert.equal(await storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store }), true);
  assert.equal(await exists(e.lock), false);
  // An unreadable owner.json is judged the same way, and is removed with the lock.
  await plantLock(e, null);
  await fs.writeFile(path.join(e.lock, 'owner.json'), '{"pid": 12');
  const old = new Date(Date.now() - 31 * MINUTE);
  await fs.utimes(e.lock, old, old);
  assert.equal((await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store })).status, 'legacy-stale');
  assert.equal(await storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store }), true);
  assert.equal(await exists(e.lock), false);
});

test('leftover transfer files block the release; a moved-aside version unlike its target needs recovery', async t => {
  const e = await env(t);
  await plantLock(e, owner());
  const aside = path.join(e.b.directory, 'projects', PROJECT, `${ID}.jsonl.old-${crypto.randomUUID()}`);
  const staged = path.join(e.b.directory, 'file-history', `${ID}.tmp-${crypto.randomUUID()}`, 'snap');
  await write(aside, line('the only copy of an older version'));
  await write(staged, 'checkpoint');
  // A name that only looks similar is not a leftover.
  await write(path.join(e.b.directory, 'projects', PROJECT, 'notes.old-backup'), 'mine');
  // The aside differs from the conversation next to it: it may be the only copy.
  const state = await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store, alive: DEAD });
  assert.equal(state.status, 'recovery');
  assert.equal(state.stale, 'stale');
  assert.deepEqual(state.asides, [aside]);
  assert.equal(state.leftovers.length, 2);
  assert.ok(storage.switchLockMessage(state, 'Menon').includes(aside));
  await assert.rejects(storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store, alive: DEAD }), err => /needs recovery first/.test(err.message) && err.message.includes(aside));
  assert.equal(await exists(path.join(e.lock, 'owner.json')), true);
  // Cleanup removes only the staged .tmp- entry (fresh: nothing can be writing there); the aside stays.
  const plan = await storage.cleanLeftovers({ switcherRoot: e.store, profiles: [e.a, e.b], dryRun: true, alive: DEAD });
  assert.deepEqual(plan.leftovers.map(x => x.path), [path.dirname(staged)]);
  assert.ok(plan.skipped.some(s => s.path === aside && /needs recovery/.test(s.reason)));
  const first = await storage.cleanLeftovers({ switcherRoot: e.store, profiles: [e.a, e.b], confirm: true, alive: DEAD });
  assert.equal(first.removed, 1);
  assert.equal(await exists(path.dirname(staged)), false);
  assert.equal(await fs.readFile(aside, 'utf8'), line('the only copy of an older version'));
  assert.equal((await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store, alive: DEAD })).status, 'recovery');
  // Once the conversation next to it is identical, the aside is only a duplicate and goes.
  await fs.writeFile(path.join(e.b.directory, REL), line('the only copy of an older version'));
  const blocked = await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store, alive: DEAD });
  assert.equal(blocked.status, 'blocked-by-leftovers');
  await assert.rejects(storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store, alive: DEAD }), err => /leftover transfer files remain/.test(err.message) && err.message.includes(aside) && /Remove Leftover Transfer Files/.test(err.message));
  const result = await storage.cleanLeftovers({ switcherRoot: e.store, profiles: [e.a, e.b], confirm: true, alive: DEAD });
  assert.equal(result.removed, 1);
  assert.equal(await exists(aside), false);
  assert.equal(await fs.readFile(path.join(e.b.directory, REL), 'utf8'), line('the only copy of an older version'));
  assert.equal(await exists(path.join(e.b.directory, 'projects', PROJECT, 'notes.old-backup')), true);
  assert.equal((await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store, alive: DEAD })).status, 'stale');
  assert.equal(await storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store, alive: DEAD }), true);
  // A live lock's profile is still skipped by leftover cleanup.
  await plantLock(e, owner());
  await write(aside, 'x');
  const skipped = await storage.cleanLeftovers({ switcherRoot: e.store, profiles: [e.b], dryRun: true, alive: ALIVE });
  assert.equal(skipped.leftovers.length, 0);
  assert.ok(skipped.skipped.some(s => s.path === e.b.directory));
});

test('a recovery lock is never released, whatever its owner', async t => {
  const e = await env(t);
  await plantLock(e, owner({ recovery: true, asides: ['C:\\kept.old-x'], manifest: 'C:\\m.json' }));
  const state = await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store, alive: DEAD });
  assert.equal(state.status, 'recovery');
  await assert.rejects(storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store, alive: DEAD }), /needs recovery first/);
  assert.equal(await exists(path.join(e.lock, 'owner.json')), true);
  const message = storage.switchLockMessage(state, 'Menon');
  assert.match(message, /^Transfer recovery required in Menon\./);
  assert.ok(message.includes('C:\\kept.old-x') && message.includes('C:\\m.json'));
});

test('release requires confirmation', async t => {
  const e = await env(t);
  await plantLock(e, owner());
  await assert.rejects(storage.releaseStaleSwitchLock(e.b.directory, { switcherRoot: e.store, alive: DEAD }), /requires confirmation/);
  await assert.rejects(storage.releaseStaleSwitchLock(e.b.directory, { confirm: 'yes', switcherRoot: e.store, alive: DEAD }), /requires confirmation/);
  assert.equal(await exists(path.join(e.lock, 'owner.json')), true);
});

test('a lock replaced or taken over between the check and the release is refused', async t => {
  const e = await env(t);
  await plantLock(e, owner());
  const replacement = owner({ token: crypto.randomUUID(), pid: OTHER_PID + 1 });
  // The owner is read, then judged dead; meanwhile another owner writes its record.
  const swap = () => { fsSync.writeFileSync(path.join(e.lock, 'owner.json'), JSON.stringify(replacement)); return false; };
  await assert.rejects(storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store, alive: swap }), /changed while it was being checked/);
  assert.equal(JSON.parse(await fs.readFile(path.join(e.lock, 'owner.json'), 'utf8')).token, replacement.token);
  // A lock folder holding anything besides owner.json counts as a recovery lock and is left alone.
  await fs.writeFile(path.join(e.lock, 'notes.txt'), 'mine');
  assert.equal((await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store, alive: DEAD })).status, 'recovery');
  await assert.rejects(storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store, alive: DEAD }), /needs recovery first/);
  assert.deepEqual((await fs.readdir(e.lock)).sort(), ['notes.txt', 'owner.json']);
  // A transfer releases only its own lock: a different token stays.
  await fs.rm(e.lock, { recursive: true });
  const held = await storage.acquireSwitchLock(e.b.directory, { sessionId: ID, switcherRoot: e.store });
  const theirs = owner();
  await fs.writeFile(path.join(e.lock, 'owner.json'), JSON.stringify(theirs));
  await held.release();
  assert.equal(JSON.parse(await fs.readFile(path.join(e.lock, 'owner.json'), 'utf8')).token, theirs.token);
});

test('acquire records the owner; this process\'s own lock is live, an earlier run\'s with the same PID is stale', async t => {
  const e = await env(t);
  const held = await storage.acquireSwitchLock(e.b.directory, { sessionId: ID, source: e.a.directory, switcherRoot: e.store });
  const record = JSON.parse(await fs.readFile(path.join(e.lock, 'owner.json'), 'utf8'));
  assert.equal(record.pid, process.pid);
  assert.equal(record.purpose, 'transfer');
  assert.equal(record.token, held.token);
  assert.equal(record.sessionId, ID);
  assert.equal(record.destination, path.resolve(e.b.directory));
  assert.equal(record.source, path.resolve(e.a.directory));
  assert.ok(!Number.isNaN(new Date(record.started).getTime()));
  // The process start time, to tell a reused PID apart.
  assert.ok(Math.abs(record.processStarted - (Date.now() - process.uptime() * 1000)) < 5000);
  assert.deepEqual(await fs.readdir(e.lock), ['owner.json']);
  assert.equal((await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store })).status, 'live');
  await assert.rejects(storage.acquireSwitchLock(e.b.directory, { switcherRoot: e.store }), err => err.code === 'ESWITCHLOCKED' && err.switchLock.status === 'live');
  await held.release();
  assert.equal(await exists(e.lock), false);
  // The same PID with a token this process does not hold: left by an earlier run.
  await plantLock(e, owner({ pid: process.pid }));
  assert.equal((await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store })).status, 'stale');
});

test('a normal transfer removes its own lock; a failed rollback keeps it marked for recovery', async t => {
  const e = await env(t);
  const options = { switcherRoot: e.store, link: false };
  await transferSession(e.a.directory, e.b.directory, e.session, options);
  assert.equal(await exists(e.lock), false);
  assert.equal(await fs.readFile(path.join(e.b.directory, REL), 'utf8'), line('from alpha'));
  // Next transfer: installing fails, and so does putting the old version back.
  await fs.writeFile(path.join(e.a.directory, REL), line('from alpha') + line('more'));
  await fs.writeFile(path.join(e.b.directory, REL), line('menon branch'));
  const originalRename = fs.rename;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (path.basename(from).startsWith(`${ID}.jsonl.tmp-`)) throw new Error('Simulated disk failure');
    if (path.basename(from).includes('.old-')) throw new Error('Simulated restore failure');
    return originalRename(from, to);
  });
  await assert.rejects(transferSession(e.a.directory, e.b.directory, e.session, options), /Transfer recovery required/);
  t.mock.restoreAll();
  const record = JSON.parse(await fs.readFile(path.join(e.lock, 'owner.json'), 'utf8'));
  assert.equal(record.recovery, true);
  assert.equal(record.asides.length, 1);
  assert.match(path.basename(record.asides[0]), /\.old-/);
  assert.equal(await fs.readFile(record.asides[0], 'utf8'), line('menon branch'));
  assert.ok(record.manifest && await exists(record.manifest));
  assert.match(record.recoveryError, /restore failure/);
  // The durable marker was written first; the token is gone from owner.json.
  assert.equal(record.token, undefined);
  assert.deepEqual((await fs.readdir(e.lock)).sort(), ['owner.json', 'recovery']);
  assert.equal(JSON.parse(await fs.readFile(path.join(e.lock, 'recovery'), 'utf8')).asides[0], record.asides[0]);
  // It keeps blocking, with the recovery wording and the backup location.
  const state = await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store });
  assert.equal(state.status, 'recovery');
  await assert.rejects(transferSession(e.a.directory, e.b.directory, e.session, options), err => err.code === 'ESWITCHLOCKED' && /recovery required/.test(err.message) && err.message.includes(record.asides[0]));
  await assert.rejects(storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store }), /needs recovery first/);
  assert.equal(await exists(e.lock), true);
});

test('the recovery marker comes first: a failed mark never makes the lock releasable', async t => {
  const e = await env(t);
  const target = path.join(e.b.directory, REL);
  const aside = `${target}.old-${crypto.randomUUID()}`;
  const other = { alive: DEAD, self: -1 }; // As seen after this window has stopped.
  // (a) The marker is created, then rewriting owner.json fails.
  let held = await storage.acquireSwitchLock(e.b.directory, { sessionId: ID, switcherRoot: e.store });
  const originalWrite = fs.writeFile;
  t.mock.method(fs, 'writeFile', async (file, ...rest) => {
    if (path.basename(String(file)).startsWith('owner.json.tmp-')) throw new Error('Simulated owner write failure');
    return originalWrite(file, ...rest);
  });
  await assert.rejects(held.markRecovery({ sessionId: ID, asides: [aside], error: 'install failed', recoveryError: 'restore failed' }), /Simulated owner write failure/);
  t.mock.restoreAll();
  assert.deepEqual((await fs.readdir(e.lock)).sort(), ['owner.json', 'recovery']);
  assert.equal(JSON.parse(await fs.readFile(path.join(e.lock, 'owner.json'), 'utf8')).token, held.token);
  for (const view of [{}, other]) {
    const state = await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store, ...view });
    assert.equal(state.status, 'recovery');
    assert.ok(storage.switchLockMessage(state, 'Menon').includes(aside));
    await assert.rejects(storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store, ...view }), /needs recovery first/);
  }
  await held.release();
  assert.deepEqual((await fs.readdir(e.lock)).sort(), ['owner.json', 'recovery']);
  await fs.rm(e.lock, { recursive: true });
  // (b) Creating the marker fails, after the transfer moved the destination aside.
  held = await storage.acquireSwitchLock(e.b.directory, { sessionId: ID, switcherRoot: e.store });
  await fs.rename(target, aside);
  const originalOpen = fs.open;
  t.mock.method(fs, 'open', async (file, ...rest) => {
    if (path.basename(String(file)) === 'recovery') throw new Error('Simulated marker failure');
    return originalOpen(file, ...rest);
  });
  await assert.rejects(held.markRecovery({ sessionId: ID, asides: [aside] }), /Simulated marker failure/);
  t.mock.restoreAll();
  assert.deepEqual(await fs.readdir(e.lock), ['owner.json']);
  // While this window runs, its token is still held: live.
  assert.equal((await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store })).status, 'live');
  await assert.rejects(storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store }), /may still be running/);
  // Once it has stopped, the aside without its target makes it a recovery lock.
  const later = await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store, ...other });
  assert.equal(later.status, 'recovery');
  assert.deepEqual(later.asides, [aside]);
  await assert.rejects(storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store, ...other }), /needs recovery first/);
  await held.release();
  assert.equal(await exists(path.join(e.lock, 'owner.json')), true);
  assert.equal(await fs.readFile(aside, 'utf8'), line('older in menon'));
});

test('a switch that stopped after moving the destination aside, before installing, needs recovery and nothing is deleted', async t => {
  const e = await env(t);
  await plantLock(e, owner());
  const target = path.join(e.b.directory, REL);
  const aside = `${target}.old-${crypto.randomUUID()}`;
  await fs.rename(target, aside);
  const before = await tree(e.b.directory);
  const state = await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store, alive: DEAD });
  assert.equal(state.status, 'recovery');
  assert.equal(state.stale, 'stale');
  assert.deepEqual(state.asides, [aside]);
  const plan = await storage.cleanLeftovers({ switcherRoot: e.store, profiles: [e.a, e.b], dryRun: true, alive: DEAD });
  assert.deepEqual(plan.leftovers, []);
  assert.ok(plan.skipped.some(s => s.path === aside));
  const result = await storage.cleanLeftovers({ switcherRoot: e.store, profiles: [e.a, e.b], confirm: true, alive: DEAD });
  assert.equal(result.removed, 0);
  assert.equal(result.deleted, 0);
  await assert.rejects(storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store, alive: DEAD }), /needs recovery first/);
  assert.deepEqual(await tree(e.b.directory), before);
});

test('an empty lock from an older version with a moved-aside version left behind needs recovery', async t => {
  const e = await env(t);
  await plantLock(e, null);
  const target = path.join(e.b.directory, REL);
  const aside = `${target}.old-${crypto.randomUUID()}`;
  await fs.rename(target, aside);
  const old = new Date(Date.now() - 31 * MINUTE);
  await fs.utimes(e.lock, old, old);
  const before = await tree(e.b.directory);
  const state = await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store });
  assert.equal(state.status, 'recovery');
  assert.equal(state.stale, 'legacy-stale');
  await assert.rejects(storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store }), /needs recovery first/);
  const result = await storage.cleanLeftovers({ switcherRoot: e.store, profiles: [e.b], confirm: true });
  assert.equal(result.deleted, 0);
  assert.deepEqual(await tree(e.b.directory), before);
});

test('a live PID that now belongs to another process is stale; an unreadable start time keeps the lock live', async t => {
  const e = await env(t);
  const started = Date.now() - 60 * MINUTE;
  await plantLock(e, owner({ processStarted: started }));
  const status = startTime => storage.switchLockStatus(e.b.directory, { switcherRoot: e.store, alive: ALIVE, startTime });
  for (const same of [() => started + 1000, async () => started - 1000]) assert.equal((await status(same)).status, 'live');
  for (const unknown of [() => null, async () => null, async () => { throw new Error('access denied'); }]) assert.equal((await status(unknown)).status, 'live');
  const live = await status(() => null);
  assert.equal(storage.switchLockMessage(live, 'Menon'), 'Another window (PID 999999) is switching into Menon right now. Wait for it to finish, then switch again.');
  await assert.rejects(storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store, alive: ALIVE, startTime: () => null }), /may still be running/);
  for (const reused of [() => started + 10 * MINUTE, async () => started - 10 * MINUTE]) {
    const state = await status(reused);
    assert.equal(state.status, 'stale');
    assert.equal(state.reused, true);
  }
  assert.equal(await storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store, alive: ALIVE, startTime: () => started + 10 * MINUTE }), true);
  assert.equal(await exists(e.lock), false);
});

test('the real start time of this process is read from the process list', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const real = await storage.processStartTime(process.pid);
  assert.ok(Number.isFinite(real), 'start time readable');
  assert.ok(Math.abs(real - (Date.now() - process.uptime() * 1000)) < 5000, `${real} vs ${Date.now() - process.uptime() * 1000}`);
  assert.equal(await storage.processStartTime(-1), null);
});

test('a conversation skipped by a switch lock names the destination profile', async t => {
  const e = await env(t);
  // Left by an earlier run with this PID: stale.
  await plantLock(e, owner({ pid: process.pid }));
  const result = await transferEach(e.a.directory, e.b.directory, [e.session], { switcherRoot: e.store, link: false, destinationName: 'Menon' });
  assert.equal(result.copied.length, 0);
  assert.equal(result.skipped.length, 1);
  assert.match(result.skipped[0].reason, /^A switch into Menon was interrupted on .*Clear Stale Switch Lock, then switch again\.$/);
});

test('the switch error explains each lock state', async t => {
  const e = await env(t);
  const at = '2026-12-10T09:30:00.000Z', when = storage.localTime(at);
  const state = status => ({ status, directory: e.b.directory, lock: e.lock, since: at, owner: { pid: OTHER_PID, started: at } });
  assert.equal(storage.switchLockMessage(state('live'), 'Menon'), 'Another window (PID 999999) is switching into Menon right now. Wait for it to finish, then switch again.');
  assert.equal(storage.switchLockMessage({ ...state('live'), owner: { unreadable: true } }, 'Menon'), 'Another window is switching into Menon right now. Wait for it to finish, then switch again.');
  assert.equal(storage.switchLockMessage(state('stale'), 'Menon'), `A switch into Menon was interrupted on ${when}. Run Claude Profiles: Manage Storage → Clear Stale Switch Lock, then switch again.`);
  assert.equal(storage.switchLockMessage(state('legacy-stale'), 'Menon'), storage.switchLockMessage(state('stale'), 'Menon'));
  assert.match(storage.switchLockMessage(state('blocked-by-leftovers'), 'Menon'), /^A switch into Menon was interrupted on .* Remove Leftover Transfer Files first, then Clear Stale Switch Lock/);
  // A real refusal from a transfer, before any change.
  await plantLock(e, owner());
  const err = await transferSession(e.a.directory, e.b.directory, e.session, { switcherRoot: e.store, link: false }).catch(x => x);
  assert.equal(err.code, 'ESWITCHLOCKED');
  assert.equal(err.switchLock.status, 'stale');
  assert.equal(err.switchLock.directory, path.resolve(e.b.directory));
  assert.equal(await fs.readFile(path.join(e.b.directory, REL), 'utf8'), line('older in menon'));
  // The workspace switch (quick switch) keeps the code and state for the UI.
  const wrapped = await transferWorkspace(e.a.directory, e.b.directory, [e.session], { switcherRoot: e.store, link: false }).catch(x => x);
  assert.equal(wrapped.code, 'ESWITCHLOCKED');
  assert.equal(wrapped.switchLock.status, 'stale');
});

test('Verify Storage Integrity reports each profile\'s switch lock', async t => {
  const e = await env(t);
  await plantLock(e, owner());
  const result = await storage.verify({ switcherRoot: e.store, profiles: [e.a, e.b], alive: DEAD });
  assert.ok(result.problems.some(p => p.startsWith('Menon: switch lock stale') && /Clear Stale Switch Lock/.test(p)), result.problems.join('\n'));
  assert.ok(!result.problems.some(p => p.startsWith('Alpha:')));
  const live = await storage.verify({ switcherRoot: e.store, profiles: [e.a, e.b], alive: ALIVE });
  assert.ok(live.notes.some(n => /^Menon: switch lock held by a switch in progress/.test(n)));
});

test('locks under paths longer than 260 characters work', async t => {
  const e = await env(t, { deep: true });
  assert.ok(path.join(e.lock, 'owner.json').length > 260);
  const held = await storage.acquireSwitchLock(e.b.directory, { sessionId: ID, switcherRoot: e.store });
  assert.equal((await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store })).status, 'live');
  await held.release();
  assert.equal(await exists(e.lock), false);
  await plantLock(e, owner());
  await write(path.join(e.b.directory, 'image-cache', `${ID}.tmp-${crypto.randomUUID()}`, 'img.png'), 'png');
  assert.equal((await storage.switchLockStatus(e.b.directory, { switcherRoot: e.store, alive: DEAD })).status, 'blocked-by-leftovers');
  await storage.cleanLeftovers({ switcherRoot: e.store, profiles: [e.b], confirm: true, alive: DEAD });
  assert.equal(await storage.releaseStaleSwitchLock(e.b.directory, { confirm: true, switcherRoot: e.store, alive: DEAD }), true);
  assert.equal(await exists(e.lock), false);
  // A normal transfer under the long path takes and removes its lock.
  await transferSession(e.a.directory, e.b.directory, e.session, { switcherRoot: e.store, link: false });
  assert.equal(await exists(e.lock), false);
});

// ---- Extension UI --------------------------------------------------------------

// extension.js against stubbed VS Code, history and storage; the lock
// functions under test are the real ones, the rest are stubs.
function load({ storageStub = {}, history = {}, warn = async (message, options, ...actions) => actions[0] }) {
  const commands = new Map(), warnings = [], notices = [];
  const base = path.resolve('.test-tmp', 'switch-lock-profiles');
  const work = { id: 'work', name: 'Work', directory: path.join(base, 'work') };
  const menon = { id: 'menon', name: 'Menon', directory: path.join(base, 'menon') };
  let environment = [{ name: 'CLAUDE_CONFIG_DIR', value: work.directory }];
  let pick = () => undefined;
  const state = values => ({ get: (key, fallback) => key in values ? values[key] : fallback, update: async (key, value) => { values[key] = value; } });
  const context = { environmentVariableCollection: { replace() {}, delete() {}, clear() {} }, subscriptions: [], globalState: state({ profiles: [work, menon] }), workspaceState: state({}), extensionMode: 3, switcherRootOverride: path.resolve('.test-tmp', 'switch-lock-root') };
  const terminal = { processId: Promise.resolve(4321), show() {}, dispose() {} };
  const vscode = {
    ExtensionMode: { Production: 1, Development: 2, Test: 3 }, StatusBarAlignment: { Right: 1 }, ProgressLocation: { Notification: 1 }, ConfigurationTarget: { Global: 1 }, TabInputWebview: class {},
    env: {}, extensions: { getExtension: () => ({ isActive: true, activate: async () => {} }) },
    workspace: { isTrusted: true, workspaceFolders: [{ uri: { fsPath: process.cwd() } }], onDidChangeConfiguration: () => ({}), openTextDocument: async ({ content }) => ({ content }),
      getConfiguration: () => ({ get: (key, fallback) => key === 'environmentVariables' ? environment : fallback, update: async (key, value) => { environment = value; } }) },
    window: {
      tabGroups: { activeTabGroup: { activeTab: undefined } }, createStatusBarItem: () => ({ show() {} }), createTerminal: () => terminal, activeTerminal: undefined,
      showQuickPick: async items => pick(items), showTextDocument: async () => {},
      showWarningMessage: async (message, options, ...actions) => { warnings.push({ message, modal: !!options?.modal }); return warn(message, options, ...actions); },
      showInformationMessage: async message => { notices.push(message); },
      showErrorMessage: message => { throw new Error(message); },
      withProgress: async (options, run) => run()
    },
    commands: { getCommands: async () => ['workbench.action.restartExtensionHost'], registerCommand: (id, run) => { commands.set(id, run); return {}; }, executeCommand: async () => {} }
  };
  class CliContinuation {
    constructor() { this.records = new Map(); }
    track(t, profile) { this.records.set(t, { terminal: t, profile }); }
    forget(t) { this.records.delete(t); }
    async plan(records) { return records.map(record => ({ record, state: { pid: 4321 }, session: { id: 'cli-session', cwd: process.cwd() }, stopped: false })); }
    async stop(item) { item.stopped = true; }
  }
  const stubs = {
    vscode,
    './storage': { switchLockMessage: storage.switchLockMessage, localTime: storage.localTime, gc: async () => ({}), capture: async () => ({}), ...storageStub },
    './history': { listSessions: async () => [], pendingSessions: async () => [], transferEach: async () => ({ copied: [], skipped: [] }), transferSession: async (a, b, s) => s, transferWorkspace: async (a, b, s) => s, ...history },
    './cli-continuation': { CliContinuation, assertDestinationAvailable: async () => {}, assertDestinationReady: async () => {} },
    './linking': { readLinkJournal: async () => null }
  };
  const local = name => stubs[name] || require(name.startsWith('./') ? path.join(__dirname, '..', 'src', name) : name);
  const module = { exports: {} };
  vm.runInNewContext(fsSync.readFileSync(path.join(__dirname, '../src/extension.js'), 'utf8'), { module, setTimeout, AbortController, process: { env: {} }, require: local });
  return { module, context, commands, warnings, notices, vscode, work, menon, terminal, setPick: f => { pick = f; } };
}
const menuStorage = extra => ({
  measure: async () => ({ total: 0 }), metricValue: () => '0 B', METRICS: [{ key: 'total', label: 'Total', description: 'All' }],
  readStoreLock: async () => null, readJournal: async () => null, readRecovery: async () => null, migrationMarker: async () => null, ...extra
});

test('a refused switch names the profile and says what to do, per lock state', async () => {
  const at = '2026-12-10T09:30:00.000Z';
  for (const [status, expected] of [
    ['live', /^Error: Claude Profiles: Another window \(PID 999999\) is switching into Menon right now\. Wait for it to finish, then switch again\.$/],
    ['stale', new RegExp(`^Error: Claude Profiles: A switch into Menon was interrupted on ${storage.localTime(at).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\\. Run Claude Profiles: Manage Storage → Clear Stale Switch Lock, then switch again\\.$`)],
    ['legacy-stale', /^Error: Claude Profiles: A switch into Menon was interrupted on .*Clear Stale Switch Lock/],
    ['blocked-by-leftovers', /^Error: Claude Profiles: A switch into Menon was interrupted on .*Remove Leftover Transfer Files first/],
    ['recovery', /^Error: Claude Profiles: Transfer recovery required in Menon\. The previous destination files are kept next to them \(C:\\kept\.old-1\) and listed in C:\\m\.json\./]
  ]) {
    let h;
    const refuse = async () => { throw Object.assign(new Error('raw library text'), { code: 'ESWITCHLOCKED', switchLock: { status, directory: h.menon.directory, lock: path.join(h.menon.directory, '.profile-switch-lock'), since: at, owner: { pid: OTHER_PID, started: at, asides: ['C:\\kept.old-1'], manifest: 'C:\\m.json' } } }); };
    h = load({ history: { transferSession: refuse } });
    await h.module.exports.activate(h.context);
    // A CLI opened with Work, then switched to Menon.
    h.setPick(items => items.find(i => i.label === 'Work'));
    await h.commands.get('claudeProfiles.terminal')();
    h.vscode.window.activeTerminal = h.terminal;
    h.setPick(items => items.find(i => i.label === 'Menon'));
    await assert.rejects(h.commands.get('claudeProfiles.switchCli')(), expected, status);
  }
  // Other errors are shown as they are.
  const h = load({ history: { transferSession: async () => { throw new Error('Something else'); } } });
  await h.module.exports.activate(h.context);
  h.setPick(items => items.find(i => i.label === 'Work'));
  await h.commands.get('claudeProfiles.terminal')();
  h.vscode.window.activeTerminal = h.terminal;
  h.setPick(items => items.find(i => i.label === 'Menon'));
  await assert.rejects(h.commands.get('claudeProfiles.switchCli')(), /^Error: Claude Profiles: Something else$/);
});

test('Manage Storage offers Clear Stale Switch Lock only for a stale lock, and clears it after a modal confirmation', async () => {
  const at = '2026-12-10T09:30:00.000Z';
  const labelsFor = async statuses => {
    const h = load({ storageStub: menuStorage({ switchLockStatus: async dir => ({ status: statuses[path.basename(dir)] || 'free', directory: dir, since: at, owner: { pid: OTHER_PID } }) }) });
    await h.module.exports.activate(h.context);
    let shown;
    h.setPick(items => { shown = items; return undefined; });
    await h.commands.get('claudeProfiles.storage')();
    return [...shown.filter(i => /Clear Stale Switch Lock/.test(i.label))];
  };
  assert.deepEqual(await labelsFor({}), []);
  for (const status of ['live', 'recovery', 'blocked-by-leftovers', 'invalid']) assert.deepEqual(await labelsFor({ menon: status }), [], status);
  const stale = await labelsFor({ menon: 'stale', work: 'legacy-stale' });
  assert.equal(stale.length, 2);
  assert.ok(stale.some(i => i.description === `Menon: switch interrupted on ${storage.localTime(at)}`));
  assert.ok(stale.some(i => i.description.startsWith('Work: ')));
  // Choosing it asks in a modal; declining changes nothing, confirming releases with confirm: true.
  const calls = [];
  let answer;
  const h = load({ warn: async () => answer, storageStub: menuStorage({ switchLockStatus: async dir => ({ status: path.basename(dir) === 'menon' ? 'stale' : 'free', directory: dir, since: at, owner: { pid: OTHER_PID } }), releaseStaleSwitchLock: async (dir, options) => { calls.push({ dir, options }); return true; } }) });
  await h.module.exports.activate(h.context);
  h.setPick(items => items.find(i => /Clear Stale Switch Lock/.test(i.label || '')));
  await h.commands.get('claudeProfiles.storage')();
  assert.equal(h.warnings.length, 1);
  assert.equal(h.warnings[0].modal, true);
  assert.match(h.warnings[0].message, /^Clear the switch lock in Menon, left by a switch that was interrupted on .* \(PID 999999\)\? First reload or close every other VS Code window, so none can still be switching into Menon\./);
  assert.deepEqual(calls, []);
  answer = 'Clear Lock';
  await h.commands.get('claudeProfiles.storage')();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].dir, h.menon.directory);
  assert.equal(calls[0].options.confirm, true);
  assert.equal(h.notices.at(-1), 'The switch lock in Menon was cleared. Switch again.');
});
