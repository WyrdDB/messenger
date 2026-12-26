/** The web page's client, on IndexedDB and Web Locks doubles and a live loopback relay. */
import test from 'node:test'
import assert from 'node:assert/strict'

import { checkRelayUrl, relayAutoSync } from 'wyrddb-wasm/relay.mjs'
import { openDurable } from 'wyrddb-wasm/storage.mjs'
import { addMember, createWorkspace, enrollmentCode, recoveryKey, removeMember, setAdmin } from '../messaging.mjs'
import { Client, FRESH, JOINING, OPENING, READY, RESTORING } from '../web/client.mjs'
import { WyrdDb, bodies, code, setup } from './helpers.mjs'
import { fakeIndexedDB, fakeLocks } from './wyrd-checkout.mjs'

/** A browser profile: what survives closing the page. */
function profile(t) {
  const items = new Map()
  const storage = { getItem: k => items.get(k) ?? null, setItem: (k, v) => void items.set(k, String(v)), removeItem: k => void items.delete(k) }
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

test('a member is removed, and their page hears it from the relay', async t => {
  const s = setup(t)
  const { url } = await s.relay()
  const [pa, pb] = [profile(t), profile(t)]
  let ann = await pa.open()
  const bob = await pb.open()
  await ann.found({ name: 'ann', relay: url })
  await until(() => ann.syncStatus().text === 'up to date')
  await bob.join({ workspace: ann.workspace(), relay: url })
  addMember(ann.db, bob.enrollmentCode(), { name: 'bob' })
  await until(() => bob.state() === READY)
  bob.messaging.send({ channel: 'general', body: 'before' })
  await until(() => bodies(ann.messaging.messages({ channel: 'general' })).length === 1)
  assert.equal(bob.denied, false)
  const { principal } = ann.messaging.members().find(m => m.name === 'bob')

  await ann.connect('ws://127.0.0.1:1')
  await assert.rejects(ann.remove(principal), code('NOT_SYNCED'))
  assert.deepEqual([ann.messaging.members().length, ann.removing], [2, []])
  await ann.connect(url)
  assert.equal(await ann.remove(principal), 'bob')
  await until(() => !ann.removing.length)
  await until(() => bob.denied)
  assert.match(bob.syncStatus().text, /may have been removed/)
  assert.deepEqual(bodies(bob.messaging.messages({ channel: 'general' })), ['before'])
  assert.deepEqual(ann.messaging.members().map(m => m.name), ['ann'])
  await assert.rejects(ann.remove(principal), code('UNKNOWN_MEMBER'))
})

test('that the relay does not know of a removal yet is known after a reload', async t => {
  const p = profile(t)
  let status
  const relayAutoSync = (db, journal, url, { onStatus }) => {
    status = onStatus
    return { syncNow: async () => {}, stop: async () => {} }
  }
  const session = refused => ['syncing', 'synced'].forEach(state => status({ state, refused }))
  let client = await p.open({ relayAutoSync })
  await client.found({ name: 'ann', relay: 'ws://127.0.0.1:1' })
  addMember(client.db, enrollmentCode(new WyrdDb()), { name: 'bob' })
  session(0)
  const { principal } = client.messaging.members().find(m => m.name === 'bob')
  status({ state: 'syncing' })
  status({ state: 'synced', refused: 0 })
  const removing = client.remove(principal)
  status({ state: 'syncing' }) // began before it
  await removing
  status({ state: 'synced', refused: 0 })
  assert.deepEqual(client.removing, ['bob'])
  await client.saved()
  await client.close()
  client = await p.open({ relayAutoSync })
  assert.deepEqual(client.removing, ['bob'])
  session(1)
  assert.deepEqual(client.removing, ['bob'])
  session(0)
  assert.deepEqual(client.removing, [])
})

test('nobody is removed while the relay does not answer, and a removal that fails half way is known', async t => {
  const p = profile(t)
  let status
  let hang = false
  const client = await p.open({
    syncFirstMs: 20,
    relayAutoSync: (db, journal, url, { onStatus }) => {
      status = onStatus
      return { syncNow: () => (hang ? new Promise(() => {}) : Promise.resolve()), stop: async () => {} }
    },
  })
  await client.found({ name: 'ann', relay: 'ws://127.0.0.1:1' })
  addMember(client.db, enrollmentCode(new WyrdDb()), { name: 'bob' })
  const { principal } = client.messaging.members().find(m => m.name === 'bob')
  for (const state of ['syncing', 'synced']) status({ state, refused: 0 })
  hang = true
  status({ state: 'syncing' })
  assert.equal(client.syncStatus().text, 'up to date')
  await assert.rejects(client.remove(principal), code('NOT_SYNCED'))
  assert.equal(client.messaging.members().length, 2)

  hang = false
  client.db.removeMember = () => { throw new Error('died') }
  await assert.rejects(client.remove(principal), /died/)
  assert.deepEqual(client.removing, ['bob'])
  const session = () => ['syncing', 'synced'].forEach(state => status({ state, refused: 0 }))
  session()
  assert.deepEqual(client.removing, ['bob'], 'the repair failed as well')
  delete client.db.removeMember
  session()
  assert.ok(client.db.grants().every(g => g.revoked))
  assert.deepEqual(client.removing, ['bob'], 'the relay does not have the repair yet')
  session()
  assert.deepEqual(client.removing, [])

  // Being offline afterwards does not make a refused device a member again.
  status({ state: 'error', code: 'MEMBERSHIP_DENIED' })
  status({ state: 'error', code: 'X', error: 'no connection' })
  assert.equal(client.denied, true)
  await client.connect('ws://127.0.0.1:2')
  assert.equal(client.denied, true)
  status({ state: 'synced', refused: 0 })
  assert.equal(client.denied, false)
})

test('who is an admin no more is still told that their removal was not finished', async t => {
  let status
  const client = await profile(t).open({
    relayAutoSync: (db, journal, url, { onStatus }) => {
      status = onStatus
      return { syncNow: async () => {}, stop: async () => {} }
    },
  })
  const session = () => ['syncing', 'synced'].forEach(state => status({ state, refused: 0 }))
  const founder = WyrdDb.initAuth()
  createWorkspace(founder, { name: 'ann' })
  await client.join({ workspace: founder.datastoreId(), relay: 'ws://127.0.0.1:1' })
  addMember(founder, client.enrollmentCode(), { name: 'laptop', admin: true })
  const phone = WyrdDb.fromSeed(new WyrdDb().seedHex(), founder.datastoreId())
  addMember(founder, enrollmentCode(phone), { name: 'phone', admin: true })
  phone.importJson(founder.exportJson())
  addMember(founder, enrollmentCode(new WyrdDb()), { name: 'bob' })
  client.db.importJson(founder.exportJson())
  session()
  const { principal } = client.messaging.members().find(m => m.name === 'bob')
  client.db.removeMember = () => { throw new Error('died') }
  await assert.rejects(client.remove(principal), /died/)
  delete client.db.removeMember

  // Another admin has added another bob, so both get a longer name.
  addMember(phone, enrollmentCode(new WyrdDb()), { name: 'bob' })
  founder.importJson(phone.exportJson())
  setAdmin(founder, 'laptop', false)
  client.db.importJson(founder.exportJson())
  session()
  session()
  assert.deepEqual(client.removing, ['bob'])
  const bobs = client.messaging.members().filter(m => m.name.startsWith('bob'))
  assert.ok(bobs.length === 2 && bobs.every(m => m.name !== 'bob'), 'shown under other names by now')

  founder.importJson(client.db.exportJson())
  removeMember(founder, principal)
  client.db.importJson(founder.exportJson())
  session()
  assert.deepEqual(client.removing, [])
})

test('leave a workspace: nothing of it stays, and the founder comes back with the recovery key', async t => {
  const s = setup(t)
  const { url } = await s.relay()
  const [pa, pb] = [profile(t), profile(t)]
  const pageHost = '127.0.0.1:8788'
  let [ann, bob] = [await pa.open({ pageHost }), await pb.open()]
  for (const relay of ['ws://127.0.0.1:8788', ' ws://127.0.0.1:8788/ ']) {
    await assert.rejects(ann.found({ name: 'ann', relay }), code('NOT_A_RELAY'))
  }
  assert.equal(ann.state(), FRESH)
  await ann.leave() // there is nothing to leave
  await ann.found({ name: 'ann', relay: url })
  await assert.rejects(ann.connect('ws://127.0.0.1:8788'), code('NOT_A_RELAY'))
  assert.equal(ann.relay, url)
  const workspace = ann.workspace()
  await until(() => ann.syncStatus().text === 'up to date')
  await bob.join({ workspace, relay: url })
  addMember(ann.db, bob.enrollmentCode(), { name: 'bob' })
  await until(() => bob.state() === READY)
  bob.messaging.send({ channel: 'general', body: 'hi' })
  await until(() => ann.messaging.unread().length === 1)
  ann.messaging.markRead(ann.messaging.unread().map(m => m.id))
  await until(() => ann.syncStatus().text === 'up to date')

  const key = recoveryKey(ann.db)
  const old = [ann.db.principalId(), bob.db.principalId()]
  await Promise.all([ann, bob].map(c => c.leave()))
  for (const [client, p] of [[ann, pa], [bob, pb]]) {
    assert.deepEqual([client.state(), client.workspace(), client.relay], [FRESH, null, url])
    assert.ok(!old.includes(client.db.principalId()))
    assert.ok(![...p.items].flat().some(text => old.concat(workspace).some(id => text.includes(id))))
    assert.equal(client.syncStatus().text, 'not connected')
  }
  await ann.close()
  ann = await pa.open()
  assert.equal(ann.state(), FRESH)
  await ann.recover({ key, relay: url })
  await until(() => ann.state() === READY)
  assert.deepEqual(bodies(ann.messaging.messages({ channel: 'general' })), ['hi'])

  await bob.found({ name: 'bob', relay: url })
  assert.equal(bob.state(), READY)
  assert.notEqual(bob.workspace(), workspace)
})

test('leaving goes on at the next start if it was interrupted, and stops what is under way', async t => {
  const wrong = { relay: 'ws://127.0.0.1:1' }
  for (const [when, fail] of [
    ['before anything is deleted', open => (journal => ({ ...journal, reset: () => Promise.reject(new Error('died')) }))],
    ['after that', () => null],
  ]) {
    const p = profile(t)
    let armed = false
    const client = await p.open({
      openDurable: async (...args) => {
        if (armed && !fail()) throw new Error('died')
        const store = await openDurable(...args)
        const { journal } = store
        return Object.assign(store, {
          journal: new Proxy(journal, {
            get: (_, key) => key === 'reset' && armed && fail() ? fail()(journal).reset
              : typeof journal[key] === 'function' ? journal[key].bind(journal) : journal[key],
          }),
        })
      },
    })
    await client.found({ name: 'ann', ...wrong })
    client.messaging.send({ channel: 'general', body: 'x' })
    await client.saved()
    client.messaging.markRead([client.messaging.messages({ channel: 'general' })[0].id])
    const [old, workspace] = [client.db.principalId(), client.workspace()]
    armed = true
    const left = client.leave()
    assert.equal(client.state(), OPENING, when)
    await assert.rejects(client.connect('ws://127.0.0.1:2').then(() => left), /died/, when)
    await assert.rejects(left, /died/, when)
    await client.close().catch(() => {})

    // The start after that always deletes, as it cannot see what is left.
    p.durable.locks = fakeLocks() // as after a reload
    let resets = 0
    const again = await p.open({
      openDurable: async (...args) => {
        const store = await openDurable(...args)
        const { journal } = store
        const reset = journal.reset.bind(journal)
        journal.reset = () => (resets++, reset())
        return store
      },
    })
    assert.deepEqual([again.state(), resets], [FRESH, 1], when)
    assert.notEqual(again.db.principalId(), old, when)
    assert.ok(![...p.items].flat().some(text => text.includes(old) || text.includes(workspace)), when)
  }

  // It cannot even be marked: then nothing is deleted.
  const p = profile(t)
  const ann = await p.open()
  await ann.found({ name: 'ann', ...wrong })
  const { set } = p.items
  p.items.set = () => { throw new Error('full') }
  await assert.rejects(ann.leave(), /full/)
  assert.equal(ann.state(), READY)
  p.items.set = set

  let synced
  const client = await profile(t).open({
    relayAutoSync: (db, journal, url, { onStatus }) => {
      onStatus({ state: 'syncing' })
      onStatus({ state: 'synced', refused: 0 })
      return { syncNow: () => new Promise(r => (synced = r)), stop: async () => onStatus({ state: 'synced', refused: 0 }) }
    },
  })
  await client.found({ name: 'ann', ...wrong })
  addMember(client.db, enrollmentCode(new WyrdDb()), { name: 'bob' })
  const removal = client.remove(client.messaging.members().find(m => m.name === 'bob').principal)
  const left = client.leave()
  synced()
  await assert.rejects(removal, code('NOT_READY'))
  await left
  assert.deepEqual([client.state(), client.syncStatus().text, client.removing], [FRESH, 'not connected', []])
})

test('a tab that waited for the store does not go by settings from before', async t => {
  const p = profile(t)
  const first = await p.open()
  await first.found({ name: 'ann', relay: 'ws://127.0.0.1:1' })
  const old = first.db.principalId()
  const second = await p.open({
    openDurable: async (...args) => {
      const key = [...p.items.keys()].find(k => k.endsWith(':settings'))
      if (first.state() === READY) {
        await first.close()
        p.items.set(key, JSON.stringify({ ...JSON.parse(p.items.get(key)), leaving: old, workspace: undefined }))
      }
      return openDurable(...args)
    },
  })
  assert.equal(second.state(), FRESH)
  assert.notEqual(second.db.principalId(), old)
})

test('a start that fails lets go of the store', async t => {
  const p = profile(t)
  await (await p.open()).close()
  p.items.set('wyrd-messaging:settings', '{')
  await assert.rejects(p.open(), SyntaxError)
  p.items.set('wyrd-messaging:settings', '{"leaving":"x"}')
  const { delete: remove } = p.items
  p.items.delete = () => { throw new Error('blocked') }
  await assert.rejects(p.open(), /blocked/)
  p.items.delete = remove
  assert.equal((await p.open()).state(), FRESH)
})
