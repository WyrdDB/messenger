/** The web page's client, on IndexedDB and Web Locks doubles and a live loopback relay. */
import test from 'node:test'
import assert from 'node:assert/strict'

import { checkRelayUrl, relayAutoSync } from 'wyrddb-wasm/relay.mjs'
import { openDurable } from 'wyrddb-wasm/storage.mjs'
import { addMember, createWorkspace, enrollmentCode, recoveryKey, setAdmin } from '../messaging.mjs'
import { Client, FRESH, JOINING, OPENING, READY, RESTORING } from '../web/client.mjs'
import { WyrdDb, bodies, code, setup } from './helpers.mjs'
import { fakeIndexedDB, fakeLocks } from './wyrd-checkout.mjs'

/** A browser profile: what survives closing the page. */
function profile(t) {
  const items = new Map()
  const storage = { getItem: k => items.get(k) ?? null, setItem: (k, v) => void items.set(k, String(v)) }
  const durable = { adapter: 'indexeddb', indexedDB: fakeIndexedDB(), locks: fakeLocks() }
  const deps = { WyrdDb, openDurable, relayAutoSync, checkRelayUrl, storage, durable }
  const relay = { intervalMs: 100, minRetryMs: 50, maxRetryMs: 100, debounceMs: 10 }
  let client
  t.after(() => client?.close())
  return {
    items,
    durable,
    async open(changed) {
      const next = await Client.open({ ...deps, relay, ...changed })
      return (client = next)
    },
  }
}

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await new Promise(r => setTimeout(r, 50))
  }
  assert.fail('it did not happen within 10 seconds')
}

test('found, join, talk, close and open again', async t => {
  const s = setup(t)
  const { url } = await s.relay()
  const [pa, pb] = [profile(t), profile(t)]
  let [ann, bob] = [await pa.open(), await pb.open()]
  assert.equal(ann.state(), FRESH)
  await assert.rejects(ann.found({ name: 'ann', relay: 'ws://relay.example' }), /wss/)
  await assert.rejects(ann.found({ name: '', relay: url }))
  assert.equal(ann.state(), FRESH)
  await ann.found({ name: 'ann', relay: url })
  assert.equal(ann.state(), READY)
  await assert.rejects(ann.found({ name: 'ann', relay: url }), code('NOT_FRESH'))

  await assert.rejects(bob.join({ workspace: 'x', relay: url }), code('INVALID_WORKSPACE'))
  await until(() => ann.syncStatus().text === 'up to date')
  await bob.join({ workspace: ann.workspace(), relay: url })
  assert.equal(bob.state(), JOINING)
  await until(() => bob.syncStatus().text === 'waiting to be added')

  // It goes on waiting, with the same code, after a reload.
  const enrollment = bob.enrollmentCode()
  await bob.close()
  bob = await pb.open()
  assert.deepEqual([bob.state(), bob.enrollmentCode()], [JOINING, enrollment])
  addMember(ann.db, enrollment, { name: 'bob' })
  await until(() => bob.state() === READY)

  ann.messaging.send({ channel: 'general', body: 'hi @bob' })
  await until(() => bob.messaging.unread({ mentionsOnly: true }).length === 1)
  const [hi] = bob.messaging.unread()
  bob.messaging.ack(hi.id)
  await until(() => ann.messaging.messages({ channel: 'general' })[0].ackedBy.includes('bob'))
  bob.messaging.markRead([hi.id])

  await bob.saved()
  await bob.close()
  bob = await pb.open()
  assert.equal(bob.state(), READY)
  assert.deepEqual(bodies(bob.messaging.messages({ channel: 'general' })), ['hi @bob'])
  assert.deepEqual(bob.messaging.unread(), [])
})

test('a joining page can go back, and join or found after all', async t => {
  const s = setup(t)
  const { url } = await s.relay()
  const ann = await profile(t).open()
  await ann.found({ name: 'ann', relay: url })
  await until(() => ann.syncStatus().text === 'up to date')
  const bob = await profile(t).open()
  const enrollment = bob.enrollmentCode()
  await bob.join({ workspace: 'f'.repeat(64), relay: url })
  await until(() => /does not have this workspace/.test(bob.syncStatus().text))
  await bob.cancelJoin()
  assert.deepEqual([bob.state(), bob.enrollmentCode()], [FRESH, enrollment])
  await bob.join({ workspace: ann.workspace(), relay: url })
  addMember(ann.db, enrollment, { name: 'bob' })
  await until(() => bob.state() === READY)
})

test('a page that joins before the workspace is on the relay hears of it without a comparison', async t => {
  const s = setup(t)
  const { url } = await s.relay()
  const relay = { minRetryMs: 50, maxRetryMs: 100, debounceMs: 10, intervalMs: 0 }
  const [ann, bob] = [await profile(t).open({ relay }), await profile(t).open({ relay })]
  await ann.found({ name: 'ann', relay: 'ws://127.0.0.1:1' })
  await bob.join({ workspace: ann.workspace(), relay: url })
  await until(() => /does not have this workspace/.test(bob.syncStatus().text))
  await ann.connect(url)
  await until(() => bob.syncStatus().text === 'waiting to be added')
  addMember(ann.db, bob.enrollmentCode(), { name: 'bob' })
  await until(() => bob.state() === READY)
})

test('a recovery key replaces the founder; an admin page completes what two admins began', async t => {
  const s = setup(t)
  const { url } = await s.relay()
  const lost = await profile(t).open()
  await lost.found({ name: 'ann', relay: url })
  const [laptop, bob, cat] = [await profile(t).open(), await profile(t).open(), await profile(t).open()]
  const workspace = lost.workspace()
  addMember(lost.db, laptop.enrollmentCode(), { name: 'laptop', admin: true, history: true })
  lost.messaging.send({ channel: 'general', body: 'before' })
  await until(() => lost.syncStatus().text === 'up to date')
  const key = recoveryKey(lost.db)
  await lost.close()

  const p = profile(t)
  let ann = await p.open()
  await assert.rejects(ann.recover({ key: `${key}0`, relay: url }))
  assert.equal(ann.state(), FRESH)
  await ann.recover({ key, relay: url })
  await until(() => ann.state() === READY)
  assert.deepEqual(bodies(ann.messaging.messages({ channel: 'general' })), ['before'])
  assert.equal(ann.messaging.status().me.role, 'founder')
  assert.ok(![...p.items.values()].some(v => v.includes(key.split(':')[2])))

  await laptop.join({ workspace, relay: url })
  await until(() => laptop.state() === READY)
  // Neither knows of the other's new member yet.
  addMember(ann.db, bob.enrollmentCode(), { name: 'bob' })
  addMember(laptop.db, cat.enrollmentCode(), { name: 'cat' })
  await Promise.all([bob, cat].map(c => c.join({ workspace, relay: url })))
  const all = [ann, laptop, bob, cat]
  await until(() => all.every(c => c.state() === READY && c.messaging.members().length === 4))
})

test('a workspace that was half made when the page closed can be started again, or left for another', async t => {
  const s = setup(t)
  const { url } = await s.relay()
  const ann = await profile(t).open()
  await ann.found({ name: 'ann', relay: url })
  await until(() => ann.syncStatus().text === 'up to date')
  for (const go of ['found', 'join']) {
    const p = profile(t)
    // What is stored before `createWorkspace` has run.
    const { db, journal } = await openDurable(WyrdDb, { name: 'wyrd-messaging', auth: true, ...p.durable })
    const half = db.datastoreId()
    await journal.close()
    const client = await p.open()
    assert.equal(client.state(), FRESH)
    if (go === 'found') {
      await client.found({ name: 'bob', relay: url })
      assert.deepEqual([client.state(), client.workspace()], [READY, half])
    } else {
      await client.join({ workspace: ann.workspace(), relay: url })
      addMember(ann.db, client.enrollmentCode(), { name: 'bob' })
      await until(() => client.state() === READY)
      assert.equal(client.workspace(), ann.workspace())
    }
  }
})

test('going back from a recovery leaves nothing of the key, also after a reload', async t => {
  const other = WyrdDb.initAuth()
  createWorkspace(other, { name: 'ann' })
  const key = recoveryKey(other)
  const relay = 'ws://127.0.0.1:1'
  const p = profile(t)
  let client = await p.open()
  await client.recover({ key, relay })
  assert.equal(client.state(), RESTORING)
  await client.close()
  client = await p.open()
  assert.equal(client.state(), RESTORING)
  await Promise.all([client.cancelJoin(), client.cancelJoin()])
  assert.equal(client.state(), FRESH)
  assert.notEqual(client.db.principalId(), other.principalId())
  await client.found({ name: 'bob', relay })
  assert.deepEqual([client.state(), client.workspace() === other.datastoreId()], [READY, false])
})

test('while the store is replaced nothing uses the old one', async t => {
  const p = profile(t)
  let go
  const gate = new Promise(r => (go = r))
  let opened = 0
  const client = await p.open({
    openDurable: async (...args) => {
      if (opened++) await gate
      return openDurable(...args)
    },
  })
  const founding = client.found({ name: 'ann', relay: 'ws://127.0.0.1:1' })
  assert.equal(client.state(), OPENING)
  await assert.rejects(client.found({ name: 'ann', relay: 'ws://127.0.0.1:1' }), code('NOT_OPEN'))
  go()
  await founding
  assert.equal(client.state(), READY)
})

test('one sync at a time, and only what the relay confirmed is up to date', async t => {
  const p = profile(t)
  const running = new Set()
  let status
  const client = await p.open({
    relayAutoSync: (db, journal, url, { onStatus }) => {
      running.add(url)
      status = onStatus
      return { stop: () => new Promise(r => setTimeout(r, 10)).then(() => running.delete(url)) }
    },
  })
  await client.found({ name: 'ann', relay: 'ws://127.0.0.1:1' })
  await Promise.all([client.connect('ws://127.0.0.1:2'), client.connect('ws://127.0.0.1:3')])
  assert.deepEqual([...running], ['ws://127.0.0.1:3'])

  client.messaging.send({ channel: 'general', body: 'hi' })
  const session = (refused, ...states) => {
    for (const state of states) status({ state, refused })
    return client.syncStatus()
  }
  // Something arrived, before what was written here is sent.
  assert.deepEqual(session(0, 'synced'), { text: 'sending', ok: true })
  assert.deepEqual(session(1, 'syncing', 'synced'), { text: 'the relay did not take 1 changes', ok: false })
  assert.deepEqual(session(0, 'syncing', 'synced'), { text: 'up to date', ok: true })
  await client.close()
  assert.equal(running.size, 0)
})

test('it is known what is not stored yet, and storing is tried again without a relay', async t => {
  const p = profile(t)
  let full = false
  const client = await p.open({
    openDurable: async (...args) => {
      const store = await openDurable(...args)
      const persist = store.journal.persist.bind(store.journal)
      store.journal.persist = async db => {
        if (full) throw new Error('quota')
        return persist(db)
      }
      return store
    },
    storeAgainMs: 20,
  })
  const failures = []
  client.addEventListener('failed', e => failures.push(e.error.message))
  await client.found({ name: 'ann', relay: 'ws://127.0.0.1:1' })
  assert.equal(client.unsaved, false)
  client.messaging.send({ channel: 'general', body: 'one' })
  assert.equal(client.unsaved, true)
  await client.saved()
  assert.equal(client.unsaved, false)
  full = true
  client.messaging.send({ channel: 'general', body: 'two' })
  await assert.rejects(client.saved(), /quota/)
  assert.deepEqual([client.unsaved, failures.includes('quota')], [true, true])
  full = false
  await until(() => !client.unsaved)
})

test('there is a way back when the relay sends only a part of the workspace', async t => {
  const founder = WyrdDb.initAuth()
  const relay = 'ws://127.0.0.1:1'
  createWorkspace(founder, { name: 'ann' })
  const ops = JSON.parse(founder.exportJson())
  for (const go of ['join', 'recover']) {
    const p = profile(t)
    let client = await p.open()
    const first = client.db.principalId()
    if (go === 'join') await client.join({ workspace: founder.datastoreId(), relay })
    else await client.recover({ key: recoveryKey(founder), relay })
    const waiting = go === 'join' ? JOINING : RESTORING
    client.db.importJson(JSON.stringify({ ...ops, ops: ops.ops.slice(0, 1) }))
    assert.deepEqual([client.db.authEnabled(), client.state()], [true, waiting])
    await client.saved()
    await client.close()
    client = await p.open()
    assert.equal(client.state(), waiting)
    await client.cancelJoin()
    assert.deepEqual([client.state(), client.db.authEnabled(), client.workspace()], [FRESH, false, null])
    assert.ok(![first, founder.principalId()].includes(client.db.principalId()))
  }
})

test('going back says so if the browser keeps the key', async t => {
  const founder = WyrdDb.initAuth()
  createWorkspace(founder, { name: 'ann' })
  const p = profile(t)
  let keep = false
  const client = await p.open({
    openDurable: async (...args) => {
      const store = await openDurable(...args)
      const reset = store.journal.reset.bind(store.journal)
      store.journal.reset = async () => keep || reset()
      return store
    },
  })
  await client.recover({ key: recoveryKey(founder), relay: 'ws://127.0.0.1:1' })
  keep = true
  await assert.rejects(client.cancelJoin(), code('NOT_REMOVED'))
  assert.equal(client.state(), RESTORING)
  keep = false
  await client.cancelJoin()
  assert.equal(client.state(), FRESH)
})

test('a workspace that was in use is not taken for one still being joined', async t => {
  const founder = WyrdDb.initAuth()
  createWorkspace(founder, { name: 'ann' })
  const admin = WyrdDb.fromSeed(new WyrdDb().seedHex(), founder.datastoreId())
  const p = profile(t)
  // The relay is never reached: what arrives is imported.
  const client = await p.open()
  await client.join({ workspace: founder.datastoreId(), relay: 'ws://127.0.0.1:1' })
  addMember(founder, enrollmentCode(admin), { name: 'laptop', admin: true })
  admin.importJson(founder.exportJson())
  addMember(admin, client.enrollmentCode(), { name: 'bob' })
  client.db.importJson(admin.exportJson())
  await client.saved()
  assert.equal(client.state(), READY)
  client.messaging.send({ channel: 'general', body: 'mine' })
  // The founder did not know of bob, so bob's entry stops counting.
  setAdmin(founder, 'laptop', false)
  client.db.importJson(founder.exportJson())
  await client.saved()
  assert.notEqual(client.state(), READY)
  assert.ok(![JOINING, FRESH].includes(client.state()))
  const before = client.db.opCount()
  await client.cancelJoin()
  assert.equal(client.db.opCount(), before)
})
