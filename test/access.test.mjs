/** Who may read and change a workspace: history, admins, repair, recovery. */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  Messaging, NOT_JOINED, RECORD_LABEL, addMember, createWorkspace, enrollmentCode, parseRecoveryKey,
  recoveryKey, repairAccess, setAdmin,
} from '../messaging.mjs'
import {
  WyrdDb, bodies, code, exchange, setup, workspace,
} from './helpers.mjs'

/** Every store agrees on the members and can read what any of them writes now. */
function assertConverged(dbs, names) {
  const say = dbs.map((db, i) => new Messaging(db).send({ channel: 'general', body: `now ${i}` }).id)
  exchange(...dbs)
  for (const db of dbs) {
    const m = new Messaging(db)
    assert.deepEqual(m.members().map(x => x.name).sort(), [...names].sort())
    const got = new Set(m.messages({ channel: 'general', limit: 1000 }).map(x => x.id))
    for (const id of say) assert.ok(got.has(id))
    assert.deepEqual(m.status().problems, [])
  }
}

for (const [founder, member] of [['node', 'node'], ['node', 'wasm'], ['wasm', 'node']]) {
  test(`${founder} founder, ${member} members: history is a choice for each new member`, async t => {
    const s = setup(t)
    const { url } = await s.relay()
    const a = s.store(founder, true)
    const [off, on] = [s.store(member), s.store(member)]
    createWorkspace(a.db, { name: 'ann' })
    const ann = new Messaging(a.db)
    ann.send({ channel: 'general', body: 'one' })
    addMember(a.db, enrollmentCode(off.db), { name: 'off' })
    ann.send({ channel: 'general', body: 'two' })
    addMember(a.db, enrollmentCode(on.db), { name: 'on', history: true })
    ann.send({ channel: 'general', body: 'three' })
    await a.sync(url)
    for (const x of [off, on]) await x.sync(url, a.db.datastoreId())

    assert.deepEqual(bodies(new Messaging(off.db).messages({ channel: 'general' })), ['two', 'three'])
    assert.deepEqual(bodies(new Messaging(on.db).messages({ channel: 'general' })), ['one', 'two', 'three'])
    assert.equal(new Messaging(on.db).status().locked, 0)
    // It is the key that is missing, not only the display.
    assert.deepEqual(a.db.groupKeys().map(k => k.held), [true, true])
    assert.deepEqual(off.db.groupKeys().map(k => k.held), [false, true])
    assert.deepEqual(on.db.groupKeys().map(k => k.held), [true, true])

    // Whoever came with history answers under the key everyone has.
    new Messaging(on.db).send({ channel: 'general', body: 'four' })
    await on.sync(url)
    for (const x of [a, off]) {
      await x.sync(url)
      assert.equal(new Messaging(x.db).messages({ channel: 'general' }).at(-1).body, 'four')
    }
  })
}

test('an admin device adds members; only the founder appoints admins', t => {
  const s = setup(t)
  const ann = s.store('node', true).db
  createWorkspace(ann, { name: 'ann' })
  new Messaging(ann).send({ channel: 'general', body: 'old' })
  const [laptop, bob, cat] = [s.store('wasm').db, s.store('node').db, s.store('wasm').db]
  assert.equal(addMember(ann, enrollmentCode(laptop), { name: 'laptop', admin: true, history: true }).role, 'admin')
  exchange(ann, laptop)
  assert.equal(new Messaging(laptop).status().me.role, 'admin')
  addMember(laptop, enrollmentCode(bob), { name: 'bob' })
  addMember(laptop, enrollmentCode(cat), { name: 'cat', history: true })
  assert.throws(() => addMember(laptop, enrollmentCode(s.store('node').db), { name: 'x', admin: true }), code('NOT_FOUNDER'))
  assert.throws(() => setAdmin(laptop, 'bob', true), code('NOT_FOUNDER'))
  // The store refuses it too.
  assert.throws(() => laptop.grant(bob.principalId(), { scopes: ['admin'] }), /AUTH_NOT_ADMIN/)
  exchange(ann, laptop, bob, cat)
  assert.deepEqual(new Messaging(ann).members().map(m => [m.name, m.role]), [
    ['ann', 'founder'], ['bob', 'member'], ['cat', 'member'], ['laptop', 'admin'],
  ])
  assertConverged([ann, laptop, bob, cat], ['ann', 'laptop', 'bob', 'cat'])
  assert.ok(!bodies(new Messaging(bob).messages({ channel: 'general' })).includes('old'))
  assert.ok(bodies(new Messaging(cat).messages({ channel: 'general' })).includes('old'))
  // The founder signs what the admin added, once.
  assert.equal(repairAccess(ann), true)
  settle([ann, laptop, bob, cat], [ann, laptop])

  // An admin who came without history cannot give what they do not have.
  setAdmin(ann, 'bob', true)
  exchange(ann, bob)
  const dan = s.store('node').db
  const ops = bob.opCount()
  assert.throws(() => addMember(bob, enrollmentCode(dan), { name: 'dan', history: true }), code('HISTORY_INCOMPLETE'))
  assert.equal(bob.opCount(), ops)
  addMember(bob, enrollmentCode(dan), { name: 'dan' })
  exchange(ann, laptop, bob, cat, dan)
  assertConverged([ann, laptop, bob, cat, dan], ['ann', 'laptop', 'bob', 'cat', 'dan'])
})

/** Admins repair and everyone syncs until nobody writes; it must not go on. */
function settle(all, admins) {
  for (let round = 0; ; round++) {
    exchange(...all)
    if (!admins.map(repairAccess).includes(true)) return
    assert.ok(round < 3, 'admins keep repairing')
  }
}

for (const [x, y] of [[false, false], [false, true], [true, false], [true, true]]) {
  // Who repairs, and whether the second already has what the first repaired.
  for (const [first, second, synced] of [['ann', 'laptop', false], ['laptop', 'ann', true]]) {
    test(`two admins add members at the same time (history ${x} and ${y}, ${first} repairs first)`, t => {
      const s = setup(t)
      const [ann, laptop] = workspace(s, ['laptop'], { laptop: { admin: true, history: true } })
      new Messaging(ann).send({ channel: 'general', body: 'old' })
      exchange(ann, laptop)
      const [bob, cat] = [s.store('node').db, s.store('wasm').db]
      // Both pick the same name.
      addMember(laptop, enrollmentCode(cat), { name: 'new', history: y })
      addMember(ann, enrollmentCode(bob), { name: 'new', history: x })
      new Messaging(ann).send({ channel: 'general', body: 'ann, between' })
      new Messaging(laptop).send({ channel: 'general', body: 'laptop, between' })
      const all = [ann, laptop, bob, cat]
      const admins = { ann, laptop }
      exchange(...all)
      // With one key for all, only the founder has something to sign.
      assert.equal(repairAccess(admins[first]), !(x && y) || first === 'ann')
      if (synced) exchange(...all)
      repairAccess(admins[second])
      settle(all, [laptop, ann])

      const shown = db => `new-${db.principalId().slice(0, 4)}`
      assertConverged(all, ['ann', 'laptop', shown(bob), shown(cat)])
      for (const db of [bob, cat]) assert.equal(new Messaging(db).status().me.name, shown(db))
      for (const [db, history, other] of [[bob, x, 'laptop, between'], [cat, y, 'ann, between']]) {
        const seen = bodies(new Messaging(db).messages({ channel: 'general', limit: 1000 }))
        assert.equal(seen.includes('old'), history)
        assert.equal(db.groupKeys()[0].held, history)
        // Under a key that was in use before the other admin knew of this member.
        // (With history on both sides there was only ever one key.)
        assert.equal(seen.includes(other), history || (x && y))
      }
    })
  }
}

const WRITES = ['grant', 'revoke', 'shareGroupKey', 'rotateGroupKey', 'createWith']
/** `db`, whose write number `n` (from 0) throws instead, as if the app died there. */
const dying = (db, n) => new Proxy(db, {
  get: (_, key) => typeof db[key] !== 'function' ? db[key] : (...args) => {
    if (WRITES.includes(key) && n-- === 0) throw new Error('died')
    return db[key](...args)
  },
})
/** Run `f` on stores that die at write 0, 1, ... until it completes. */
function atEveryWrite(make, f, check) {
  for (let n = 0; ; n++) {
    const made = make()
    let died = false
    try {
      f(dying(made.ann, n), made)
    } catch (e) {
      assert.equal(e.message, 'died')
      died = true
    }
    check(made, n, died)
    if (!died) return n
  }
}

for (const options of [{}, { history: true }, { admin: true, history: true }]) {
  test(`addMember can stop at any write (${JSON.stringify(options)})`, t => {
    const s = setup(t)
    const make = () => {
      const [ann] = workspace(s, [])
      new Messaging(ann).send({ channel: 'general', body: 'old' })
      ann.rotateGroupKey([{ principal: ann.principalId(), publicKey: ann.publicKey() }])
      return { ann, bob: s.store('wasm').db }
    }
    const writes = atEveryWrite(make, (db, { bob }) => addMember(db, enrollmentCode(bob), { name: 'bob', ...options }), ({ ann, bob }, n, died) => {
      const listed = () => new Messaging(ann).members().find(m => m.name === 'bob')
      const admin = ann.grants().some(g => g.scopes.includes('admin'))
      assert.ok(listed() || !admin, 'never an admin nobody can see')
      let history = !!options.history
      if (!listed()) {
        // Nothing settled yet, so another choice is as good as new.
        assert.ok(died)
        history = false
        addMember(ann, enrollmentCode(bob), { name: 'bob' })
      } else if (died) {
        assert.throws(() => addMember(ann, enrollmentCode(bob), { name: 'bob' }), code('MEMBER_EXISTS'))
      }
      repairAccess(ann)
      assert.equal(repairAccess(ann), false)
      exchange(ann, bob)
      assertConverged([ann, bob], ['ann', 'bob'])
      assert.equal(bodies(new Messaging(bob).messages({ channel: 'general' })).includes('old'), history, `write ${n}`)
      assert.deepEqual(bob.groupKeys().slice(0, 2).map(k => k.held), [history, history])
    })
    assert.ok(writes >= 4)
  })
}

test('repairAccess can stop at any write', t => {
  const s = setup(t)
  const make = () => {
    const [ann, laptop] = workspace(s, ['laptop'], { laptop: { admin: true, history: true } })
    const [bob, cat] = [s.store('wasm').db, s.store('wasm').db]
    addMember(laptop, enrollmentCode(cat), { name: 'cat' })
    addMember(ann, enrollmentCode(bob), { name: 'bob' })
    exchange(ann, laptop, bob, cat)
    return { ann, all: [ann, laptop, bob, cat] }
  }
  const writes = atEveryWrite(make, repairAccess, ({ ann, all }, n, died) => {
    assert.equal(repairAccess(ann), died)
    exchange(...all)
    assertConverged(all, ['ann', 'laptop', 'bob', 'cat'])
  })
  assert.ok(writes >= 2)
})

test('a member list written before the admin grant, or after it ran out, does not count', async t => {
  const s = setup(t)
  const [ann, bob] = workspace(s, ['bob'])
  const eve = { name: 'eve', kind: 'human', principal: 'e'.repeat(64), publicKey: 'e'.repeat(64) }
  const forge = () => bob.createWith(RECORD_LABEL, { envelope: JSON.stringify({ v: 1, t: 'dir', members: [eve], channels: [] }) })
  forge()
  await new Promise(r => setTimeout(r, 5))
  exchange(ann, bob)
  setAdmin(ann, 'bob', true)
  exchange(ann, bob)
  assert.equal(new Messaging(ann).members().length, 2)
  setAdmin(ann, 'bob', false)
  forge()
  await new Promise(r => setTimeout(r, 5))
  exchange(ann, bob)

  // Reappointed, for a moment.
  ann.grant(bob.principalId(), { scopes: ['admin'], expiresAt: Date.now() + 1500 })
  const m = new Messaging(ann)
  assert.deepEqual(m.members().map(x => [x.name, x.role]), [['ann', 'founder'], ['bob', 'admin']])
  await new Promise(r => setTimeout(r, 1600))
  assert.equal(m.members()[1].role, 'member', 'the same reader notices without a new op')
})

test('repairAccess lists everybody under the newest key, once', t => {
  const s = setup(t)
  const [ann, laptop] = workspace(s, ['laptop'], { laptop: { admin: true, history: true } })
  // Two keys at once. Everyone has both, but one store writes under the older.
  const both = [ann, laptop].map(db => ({ principal: db.principalId(), publicKey: db.publicKey() }))
  for (const db of [ann, laptop]) db.rotateGroupKey(both)
  exchange(ann, laptop)
  const behind = [ann, laptop].filter(db => !db.groupKeys().at(-1).current)
  assert.equal(behind.length, 1)
  assert.equal(repairAccess(behind[0]), true)
  assert.equal(repairAccess(behind[0]), false)
  settle([ann, laptop], [ann, laptop])
  assertConverged([ann, laptop], ['ann', 'laptop'])
})

test('an admin cannot change what the founder said about a member', t => {
  const s = setup(t)
  const [ann, laptop, bob] = workspace(s, ['laptop', 'bob'], { laptop: { admin: true, history: true } })
  const evil = { name: 'evil', kind: 'agent', principal: bob.principalId(), publicKey: laptop.publicKey() }
  const { db: cat } = s.store('node')
  addMember(laptop, enrollmentCode(cat), { name: 'cat' })
  laptop.createWith(RECORD_LABEL, { envelope: JSON.stringify({ v: 1, t: 'dir', members: [evil], channels: [] }) })
  const all = [ann, laptop, bob, cat]
  exchange(...all)
  // Cat sees only what the admin signed, until the founder signs it too.
  assert.ok(new Messaging(cat).members().some(m => m.name === 'evil'))
  assert.equal(repairAccess(ann), true)
  settle(all, [ann, laptop])
  assertConverged(all, ['ann', 'bob', 'cat', 'laptop'])
})

test('the founder settles what an admin wrote under an older key', t => {
  const s = setup(t)
  const options = { laptop: { admin: true, history: true }, phone: { admin: true, history: true } }
  const [ann, laptop, phone, bob] = workspace(s, ['laptop', 'phone', 'bob'], options)
  const [cat, dan] = [s.store('node').db, s.store('wasm').db]
  addMember(laptop, enrollmentCode(cat), { name: 'cat' })
  exchange(ann, laptop, phone, bob, cat)
  addMember(laptop, enrollmentCode(dan), { name: 'dan' })
  // The phone has not seen Dan's key. Cat can open what it writes, Dan cannot.
  const evil = { name: 'evil', kind: 'agent', principal: bob.principalId(), publicKey: bob.publicKey() }
  phone.createWith(RECORD_LABEL, { envelope: JSON.stringify({ v: 1, t: 'dir', members: [evil], channels: [] }) })
  const all = [ann, laptop, phone, bob, cat, dan]
  exchange(...all)
  const shown = db => new Messaging(db).members().map(m => m.name).includes('evil')
  assert.deepEqual([cat, dan].map(shown), [true, false])
  settle(all, [ann, laptop, phone])
  assertConverged(all, ['ann', 'bob', 'cat', 'dan', 'laptop', 'phone'])
})

test('a grant of the same millisecond as the list before it does not make it count', t => {
  const s = setup(t)
  const [ann, bob] = workspace(s, ['bob'])
  const eve = { name: 'eve', kind: 'human', principal: 'e'.repeat(64), publicKey: 'e'.repeat(64) }
  bob.createWith(RECORD_LABEL, { envelope: JSON.stringify({ v: 1, t: 'dir', members: [eve], channels: [] }) })
  exchange(ann, bob)
  setAdmin(ann, 'bob', true)
  const list = ann.authoredNodes(RECORD_LABEL).find(n => n.author === bob.principalId()).props.envelope
  const grant = ann.grants().at(-1)
  const at = (l, g) => new Proxy(ann, { get: (_, key) =>
    key === 'grants' ? () => ann.grants().map(x => (x.id === grant.id ? { ...x, ...g } : x))
      : key === 'authoredNodes' ? (...args) => ann.authoredNodes(...args).map(n =>
          n.props.envelope?.opId === list.opId ? { ...n, props: { envelope: { ...n.props.envelope, ...l } } } : n)
        : ann[key].bind(ann) })
  assert.equal(new Messaging(at({ ts: 5, logical: 1 }, { ts: 5, logical: 2 })).members().length, 2)
  assert.equal(new Messaging(at({ ts: 5, logical: 2 }, { ts: 5, logical: 2 })).members().length, 2)
  assert.equal(new Messaging(at({ ts: 5, logical: 2 }, { ts: 5, logical: 1 })).members().length, 3)
})

test('a grant that runs out is replaced by a lasting one', async t => {
  const s = setup(t)
  const [ann] = workspace(s, [])
  const { db: bob } = s.store('node')
  ann.grant(bob.principalId(), { expiresAt: Date.now() + 50 })
  await new Promise(r => setTimeout(r, 60))
  addMember(ann, enrollmentCode(bob), { name: 'bob' })
  exchange(ann, bob)
  assertConverged([ann, bob], ['ann', 'bob'])
})

test('a member with an impossible key does not stop the others', t => {
  const s = setup(t)
  const [ann, laptop, bob] = workspace(s, ['laptop', 'bob'], { laptop: { admin: true, history: true } })
  // From an admin's client that does not check. Half of all values are no key.
  const isKey = hex => { try { return !!ann.principalOf(hex) } catch (e) { assert.match(e.message, /not an Ed25519/) } }
  const publicKey = Array.from({ length: 64 }, (_, i) => i.toString(16).padStart(2, '0').padEnd(64, '0')).find(k => !isKey(k))
  const bad = { name: 'bad', kind: 'human', principal: 'b'.repeat(64), publicKey }
  laptop.grant(bad.principal)
  laptop.createWith(RECORD_LABEL, { envelope: JSON.stringify({ v: 1, t: 'dir', members: [bad], channels: [] }) })
  const all = [ann, laptop, bob]
  settle(all, [ann, laptop])
  const { db: cat } = s.store('node')
  addMember(ann, enrollmentCode(cat), { name: 'cat' })
  settle([...all, cat], [ann, laptop])
  assertConverged([...all, cat], ['ann', 'bad', 'bob', 'cat', 'laptop'])
})

test('a store that already has an older key is not added as if it had none', t => {
  const s = setup(t)
  const [ann] = workspace(s, [])
  const { db: bob } = s.store('node')
  ann.grant(bob.principalId())
  ann.shareGroupKey([{ principal: bob.principalId(), publicKey: bob.publicKey() }])
  const ops = ann.opCount()
  assert.throws(() => addMember(ann, enrollmentCode(bob), { name: 'bob' }), code('HAS_OLDER_KEY'))
  assert.equal(ann.opCount(), ops)
  addMember(ann, enrollmentCode(bob), { name: 'bob', history: true })
  exchange(ann, bob)
  assertConverged([ann, bob], ['ann', 'bob'])
})

test('a removed admin stays a member but can no longer change the member list', t => {
  const s = setup(t)
  const [ann, laptop] = workspace(s, ['laptop'], { laptop: { admin: true, history: true } })
  const [bob, cat] = [s.store('wasm').db, s.store('node').db]
  addMember(ann, enrollmentCode(bob), { name: 'bob' })
  exchange(ann, laptop, bob)
  addMember(laptop, enrollmentCode(cat), { name: 'cat' })
  exchange(ann, laptop, bob, cat)
  setAdmin(ann, 'laptop', false)
  setAdmin(ann, 'laptop', false)
  exchange(ann, laptop, bob, cat)
  assert.equal(new Messaging(bob).members().find(m => m.name === 'laptop').role, 'member')
  assert.throws(() => addMember(laptop, enrollmentCode(s.store('node').db), { name: 'x' }), code('NOT_ADMIN'))
  // Who it added stays. A browser store takes its key from the journal again
  // each time it opens: still the one this admin made, which `cat` has.
  const reopened = WyrdDb.fromSeed(bob.seedHex(), bob.datastoreId())
  reopened.importJson(bob.exportJson())
  reopened.replay()
  assertConverged([ann, laptop, reopened, cat], ['ann', 'laptop', 'bob', 'cat'])
  exchange(ann, bob)

  const eve = { name: 'eve', kind: 'human', principal: 'e'.repeat(64), publicKey: 'e'.repeat(64) }
  laptop.createWith(RECORD_LABEL, { envelope: JSON.stringify({ v: 1, t: 'dir', members: [eve], channels: ['evil'] }) })
  const late = s.store('wasm').db
  addMember(ann, enrollmentCode(late), { name: 'late', history: true })
  exchange(ann, laptop, bob, cat, late)
  assertConverged([ann, laptop, bob, cat, late], ['ann', 'laptop', 'bob', 'cat', 'late'])
  assert.ok(!new Messaging(bob).channels().some(c => c.name === 'evil'))

  const again = WyrdDb.fromSeed(late.seedHex(), late.datastoreId())
  again.importJson(late.exportJson())
  again.replay()
  assertConverged([ann, laptop, bob, cat, again], ['ann', 'laptop', 'bob', 'cat', 'late'])
})

for (const [before, after] of [['node', 'node'], ['node', 'wasm'], ['wasm', 'node']]) {
  test(`the recovery key replaces a lost founder (${before} to ${after})`, async t => {
    const s = setup(t)
    const { url } = await s.relay()
    const lost = s.store(before, true)
    createWorkspace(lost.db, { name: 'ann' })
    new Messaging(lost.db).send({ channel: 'general', body: 'one' })
    const bob = s.store('node')
    addMember(lost.db, enrollmentCode(bob.db), { name: 'bob' })
    new Messaging(lost.db).send({ channel: 'general', body: 'two' })
    const key = recoveryKey(lost.db)
    await lost.sync(url)
    await bob.sync(url, lost.db.datastoreId())
    lost.db.close?.()

    const { seed, datastore } = parseRecoveryKey(` ${key.slice(0, 90)}\n${key.slice(90).toUpperCase()} `)
    const found = s.restore(after, seed, datastore)
    assert.equal(new Messaging(found.db).status().state, NOT_JOINED)
    assert.throws(() => addMember(found.db, enrollmentCode(bob.db), { name: 'x' }), code('AUTH_REQUIRED'))
    await found.sync(url, datastore)
    const ann = new Messaging(found.db)
    assert.deepEqual(ann.status().me, { name: 'ann', kind: 'human', role: 'founder' })
    assert.deepEqual(bodies(ann.messages({ channel: 'general' })), ['one', 'two'])
    const cat = s.store('node')
    addMember(found.db, enrollmentCode(cat.db), { name: 'cat', history: true, admin: true })
    ann.send({ channel: 'general', body: 'back' })
    await found.sync(url)
    await cat.sync(url, datastore)
    await bob.sync(url)
    assert.deepEqual(bodies(new Messaging(cat.db).messages({ channel: 'general' })), ['one', 'two', 'back'])
    assert.deepEqual(bodies(new Messaging(bob.db).messages({ channel: 'general' })), ['two', 'back'])
    assert.equal(recoveryKey(found.db), key)

    const typo = key.replace(/.$/, c => (c === '0' ? '1' : '0'))
    for (const bad of ['', key.slice(0, -1), `${key}:1`, typo, key.replace(datastore, seed)]) {
      assert.throws(() => parseRecoveryKey(bad), code('INVALID_RECOVERY_KEY'))
    }
  })
}
