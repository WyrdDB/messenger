/** Removing members: what they lose, what stays of them, and what comes too late. */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  Messaging, READY, RECORD_LABEL, REMOVED, addMember, createWorkspace, enrollmentCode, removeMember,
  repairAccess, setAdmin,
} from '../messaging.mjs'
import {
  assertConverged, atEveryWrite, bodies, code, dying, exchange, settle, setup, workspace,
} from './helpers.mjs'

const say = (db, body) => new Messaging(db).send({ channel: 'general', body })
const seen = db => bodies(new Messaging(db).messages({ channel: 'general', limit: 1000 }))
const late = db => bodies(new Messaging(db).late())
const names = db => new Messaging(db).members().map(m => m.name)
const HISTORY = { history: true }
const ADMIN = { admin: true, history: true }

for (const [founder, member] of [['node', 'node'], ['node', 'wasm'], ['wasm', 'node']]) {
  test(`${founder} founder removes a ${member} member, through a relay and around it`, async t => {
    const s = setup(t)
    const { url } = await s.relay()
    const a = s.store(founder, true)
    const [bob, eve] = [s.store(member), s.store(member)]
    createWorkspace(a.db, { name: 'ann' })
    addMember(a.db, enrollmentCode(bob.db), { name: 'bob' })
    addMember(a.db, enrollmentCode(eve.db), { name: 'eve' })
    await a.sync(url)
    for (const x of [bob, eve]) await x.sync(url, a.db.datastoreId())
    const hi = say(eve.db, 'hi @ann')
    new Messaging(eve.db).createChannel('eves')
    await eve.sync(url)
    await a.sync(url)

    assert.deepEqual(removeMember(a.db, 'eve'), { name: 'eve', principal: eve.db.principalId() })
    say(a.db, 'without eve')
    await a.sync(url)
    // She has not heard of it, and the relay does not tell her why.
    say(eve.db, 'too late')
    new Messaging(eve.db).createChannel('late')
    await assert.rejects(eve.sync(url), /MEMBERSHIP_DENIED/)
    await bob.sync(url)
    exchange(a.db, bob.db, eve.db)

    for (const x of [a, bob]) {
      const m = new Messaging(x.db)
      assert.deepEqual(names(x.db), ['ann', 'bob'])
      assert.deepEqual(m.removedMembers(), [{ name: 'eve', kind: 'human', principal: eve.db.principalId() }])
      assert.deepEqual(seen(x.db), ['hi @ann', 'without eve'])
      assert.deepEqual(m.messages({ channel: 'general' })[0].from, { name: 'eve', kind: 'human', removed: true })
      assert.deepEqual(m.channels().map(c => c.name), ['eves', 'general'])
      assert.deepEqual(m.late().map(l => [l.channel, l.from.name, l.body]), [['general', 'eve', 'too late']])
      const { state, late: count, problems } = m.status()
      assert.deepEqual([state, count, problems], [READY, 1, []])
      assert.throws(() => m.ack(m.late()[0].id), code('UNKNOWN_MESSAGE'))
      m.ack(hi.id)
    }
    assert.equal(repairAccess(a.db), false)
    // The key is what she lacks, not only the display.
    const gone = new Messaging(eve.db)
    assert.deepEqual([gone.status().state, gone.status().me], [REMOVED, null])
    assert.ok(!seen(eve.db).includes('without eve'))
    assert.equal(eve.db.groupKeys().at(-1).held, false)
    assert.throws(() => say(eve.db, 'x'), code('NOT_READY'))
    exchange(a.db, bob.db)
    assertConverged([a.db, bob.db], ['ann', 'bob'])
  })
}

test('who may remove whom', t => {
  const s = setup(t)
  const [ann, laptop, phone, bob] = workspace(s, ['laptop', 'phone', 'bob'], { laptop: ADMIN, phone: ADMIN })
  const refused = (db, who, why) => {
    const ops = db.opCount()
    assert.throws(() => removeMember(db, who), code(why))
    assert.equal(db.opCount(), ops)
  }
  refused(bob, 'laptop', 'NOT_ADMIN')
  refused(laptop, 'ann', 'IS_FOUNDER')
  refused(ann, 'ann', 'IS_FOUNDER')
  refused(laptop, 'laptop', 'IS_SELF')
  refused(laptop, 'phone', 'NOT_FOUNDER')
  refused(ann, 'nobody', 'UNKNOWN_MEMBER')
  refused(ann, 'f'.repeat(64), 'UNKNOWN_MEMBER')
  say(bob, 'hello')
  exchange(ann, laptop, phone, bob)

  removeMember(laptop, bob.principalId())
  exchange(ann, laptop, phone, bob)
  assertConverged([ann, laptop, phone], ['ann', 'laptop', 'phone'])
  refused(ann, 'bob', 'UNKNOWN_MEMBER')
  for (const options of [{}, HISTORY]) {
    const ops = ann.opCount()
    assert.throws(() => addMember(ann, enrollmentCode(bob), { name: 'bob', ...options }), code('WAS_REMOVED'))
    assert.equal(ann.opCount(), ops)
  }

  // An admin goes, and with them what they signed: what it said must stay.
  removeMember(ann, 'laptop')
  exchange(ann, phone)
  assert.deepEqual([names(phone), seen(phone)[0], late(phone)], [['ann', 'phone'], 'hello', []], 'also before any repair')
  settle([ann, laptop, phone, bob], [ann, phone])
  assertConverged([ann, phone], ['ann', 'phone'])
  for (const db of [ann, phone]) {
    assert.ok(seen(db).includes('hello'))
    assert.deepEqual(new Messaging(db).removedMembers().map(m => m.name), ['bob', 'laptop'])
    assert.deepEqual(late(db), [])
  }
  assert.throws(() => addMember(laptop, enrollmentCode(s.store('node').db), { name: 'x' }), code('NOT_ADMIN'))
})

test('the name of a removed member is free, and only theirs changes', t => {
  const s = setup(t)
  const [ann, lost] = workspace(s, ['laptop'], { laptop: HISTORY })
  say(lost, 'from the old one')
  exchange(ann, lost)
  removeMember(ann, 'laptop')
  const { db: found } = s.store('wasm')
  addMember(ann, enrollmentCode(found), { name: 'laptop', history: true })
  exchange(ann, found)
  say(found, 'from the new one')
  exchange(ann, found)
  const old = `laptop-${lost.principalId().slice(0, 4)}`
  for (const db of [ann, found]) {
    assert.deepEqual(names(db), ['ann', 'laptop'])
    assert.deepEqual(new Messaging(db).messages({ channel: 'general' }).map(m => [m.from.name, m.body]), [
      [old, 'from the old one'], ['laptop', 'from the new one'],
    ])
  }
  assert.equal(new Messaging(found).status().me.name, 'laptop')
  assertConverged([ann, found], ['ann', 'laptop'])
})

test('removeMember can stop at any write', t => {
  const s = setup(t)
  for (const target of ['bob', 'laptop']) {
    const make = () => {
      const [ann, laptop, bob, cat] = workspace(s, ['laptop', 'bob', 'cat'], { laptop: ADMIN, bob: HISTORY, cat: {} })
      say(laptop, 'laptop, before')
      say(bob, 'bob, before')
      exchange(ann, laptop, bob, cat)
      // One more removal, which the laptop signed.
      removeMember(laptop, 'cat')
      settle([ann, laptop, bob], [ann, laptop])
      return { ann, laptop, bob, cat }
    }
    const writes = atEveryWrite(make, db => removeMember(db, target), (made, n, died) => {
      const { ann } = made
      const others = Object.entries(made).filter(([name]) => !['ann', 'cat', target].includes(name)).map(([, db]) => db)
      const member = () => names(ann).includes(target)
      const signed = ann.authoredNodes(RECORD_LABEL).map(r => JSON.parse(r.props.envelope.value))
        .some(e => e.t === 'gone' && e.principal === made[target].principalId())
      assert.equal(member(), !signed, 'from its first record on, it is remembered')
      if (member()) {
        assert.ok(died)
        assert.equal(repairAccess(ann), false)
        assert.ok(member(), 'a removal that had not begun does not happen')
        removeMember(ann, target)
      }
      repairAccess(ann)
      assert.equal(repairAccess(ann), false, `write ${n}`)
      // Everything the target signs from here on is late, on every store.
      say(made[target], 'late')
      exchange(ann, ...others, made[target])
      settle([ann, ...others], [ann, ...(target === 'bob' ? [made.laptop] : [])])
      const left = target === 'bob' ? ['ann', 'laptop'] : ['ann', 'bob']
      assertConverged([ann, ...others], left)
      for (const db of [ann, ...others]) {
        assert.ok(seen(db).includes(`${target}, before`), `write ${n}`)
        assert.deepEqual(late(db), ['late'])
        assert.deepEqual(new Messaging(db).removedMembers().map(m => m.name), ['cat', target].sort())
        assert.ok(ann.grants().filter(g => g.subject === made[target].principalId()).every(g => g.revoked))
        assert.ok(!db.groupKeys().at(-1).recipients.includes(made[target].principalId()))
      }
    })
    assert.ok(writes >= 3)
  }
})

test('admins remove and add at the same time', t => {
  const s = setup(t)
  for (const first of ['ann', 'laptop']) {
    const [ann, laptop, bob, cat, dan] = workspace(s, ['laptop', 'bob', 'cat', 'dan'], { laptop: ADMIN, bob: HISTORY })
    for (const [db, body] of [[bob, 'bob'], [cat, 'cat'], [dan, 'dan']]) say(db, `${body}, before`)
    exchange(ann, laptop, bob, cat, dan)
    say(dan, 'dan, seen by the laptop only')
    exchange(laptop, dan)
    const { db: eve } = s.store('wasm')
    // Each does not know what the other does. Both remove Dan.
    removeMember(ann, 'bob')
    removeMember(ann, 'dan')
    removeMember(laptop, 'cat')
    removeMember(laptop, 'dan')
    addMember(laptop, enrollmentCode(eve), { name: 'eve' })
    // Bob still gets this key from the laptop, and so writes something Eve can open.
    exchange(laptop, bob, eve)
    say(bob, 'bob, late')
    const all = [ann, laptop, bob, cat, dan, eve]
    exchange(...all)
    const admins = { ann, laptop }
    repairAccess(admins[first])
    settle([ann, laptop, eve], [ann, laptop])
    assertConverged([ann, laptop, eve], ['ann', 'eve', 'laptop'])
    for (const db of [ann, laptop]) {
      const list = seen(db)
      for (const body of ['bob, before', 'cat, before', 'dan, before', 'dan, seen by the laptop only']) {
        assert.ok(list.includes(body), body)
      }
      assert.deepEqual(late(db), ['bob, late'])
    }
    assert.deepEqual(late(eve), ['bob, late'], 'though the list was under a key that she never had')
    exchange(ann, bob, cat, dan)
    for (const db of [bob, cat, dan]) assert.equal(new Messaging(db).status().state, REMOVED)
  }
})

test('someone added later is not shown what is late', t => {
  const s = setup(t)
  const [ann, bob] = workspace(s, ['bob'], { bob: HISTORY })
  say(bob, 'before')
  const [early, open] = ['acked before', 'acked late'].map(body => say(ann, body).id)
  exchange(ann, bob)
  new Messaging(bob).ack(early)
  exchange(ann, bob)
  removeMember(ann, 'bob')
  say(bob, 'late')
  new Messaging(bob).ack(open)
  exchange(ann, bob)
  const acks = db => new Messaging(db).messages({ channel: 'general' }).slice(1).map(m => m.ackedBy)
  assert.deepEqual(acks(ann), [['bob'], []])
  assert.deepEqual(new Messaging(ann).status().problems, [])
  const [on, off] = [s.store('node').db, s.store('wasm').db]
  addMember(ann, enrollmentCode(on), { name: 'on', history: true })
  addMember(ann, enrollmentCode(off), { name: 'off' })
  assert.equal(repairAccess(ann), false)
  exchange(ann, on, off)
  assert.deepEqual([seen(on), late(on)], [['before', 'acked before', 'acked late'], ['late']])
  assert.deepEqual([seen(off), late(off)], [[], []])
  assertConverged([ann, on, off], ['ann', 'off', 'on'])
})

test('a member who lost their grants outside of this library', t => {
  const s = setup(t)
  const [ann, bob, cat] = workspace(s, ['bob', 'cat'])
  say(bob, 'before')
  exchange(ann, bob, cat)
  for (const g of ann.grants()) if (g.subject === bob.principalId()) ann.revoke(g.id)
  assert.throws(() => say(ann, 'x'), /KEY_STALE/)
  assert.deepEqual([seen(ann), late(ann)], [[], ['before']], 'nobody says yet what counts')
  settle([ann, cat], [ann])
  assertConverged([ann, cat], ['ann', 'cat'])
  assert.deepEqual(late(cat), ['before'], 'the list may still be on its way')
  assert.throws(() => removeMember(cat, 'bob'), code('NOT_ADMIN'))
  removeMember(ann, 'bob')
  assert.throws(() => removeMember(ann, 'bob'), code('UNKNOWN_MEMBER'))
  say(bob, 'late')
  exchange(ann, bob, cat)
  for (const db of [ann, cat]) {
    assert.ok(seen(db).includes('before'))
    assert.deepEqual(late(db), ['late'])
  }
})

test('only the founder and admins can sign a removal, and no admin one of another', async t => {
  const s = setup(t)
  const [ann, laptop, phone, bob, cat] = workspace(s, ['laptop', 'phone', 'bob', 'cat'], { laptop: ADMIN, phone: ADMIN })
  await new Promise(r => setTimeout(r, 5))
  const all = [ann, laptop, phone, bob, cat]
  const sign = (db, principal, had = [], more) =>
    db.createWith(RECORD_LABEL, { envelope: JSON.stringify({ v: 1, t: 'gone', principal, had, ...(more && { more }) }) })
  sign(bob, cat.principalId())
  sign(laptop, phone.principalId())
  sign(laptop, ann.principalId())
  sign(laptop, 'x')
  sign(laptop, bob.principalId(), ['zz'])
  sign(laptop, bob.principalId(), [], true) // one of several, and the last never came
  sign(laptop, 'f'.repeat(64)) // nobody
  exchange(...all)
  for (const db of all) {
    assert.deepEqual(names(db), ['ann', 'bob', 'cat', 'laptop', 'phone'])
    assert.equal(new Messaging(db).status().problems.length, 5)
  }
  assert.equal(repairAccess(ann), false)

  // Not even once Phone is no admin any more: the founder only wanted that.
  setAdmin(ann, 'phone', false)
  exchange(...all)
  assert.equal(repairAccess(laptop), false)
  assert.deepEqual(names(cat), ['ann', 'bob', 'cat', 'laptop', 'phone'])
  assert.throws(() => removeMember(laptop, 'phone'), code('NOT_FOUNDER'))
  const removable = db => all.map(x => new Messaging(db).canRemove(x.principalId()))
  assert.deepEqual(removable(ann), [false, true, true, true, true])
  assert.deepEqual(removable(laptop), [false, false, false, true, true])
  assert.deepEqual(removable(bob), [false, false, false, false, false])

  // A removed member adds their late message to the list, or removes in turn.
  removeMember(ann, 'bob')
  const id = say(bob, 'late').id
  sign(bob, bob.principalId(), [id.slice(0, 32)])
  sign(phone, bob.principalId(), [id.slice(0, 32)])
  sign(bob, cat.principalId())
  exchange(...all)
  for (const db of [ann, laptop, cat]) {
    assert.deepEqual(late(db), ['late'])
    assert.deepEqual(names(db), ['ann', 'cat', 'laptop', 'phone'])
  }
})

test('a list of any length is written in full', t => {
  const s = setup(t)
  const [ann, bob] = workspace(s, ['bob'])
  const real = say(bob, 'before')
  exchange(ann, bob)
  // Thousands of records take too long to write here.
  const more = Array.from({ length: 4000 }, (_, i) => i)
  const inflated = new Proxy(ann, { get: (_, key) => key !== 'authoredNodes' ? ann[key].bind?.(ann) ?? ann[key]
    : (...args) => {
        const nodes = ann.authoredNodes(...args)
        const one = nodes.find(n => n.author === bob.principalId())
        return [...nodes, ...more.map(i => ({
          ...one, opId: `${i}`, props: { envelope: { ...one.props.envelope, value: null, opId: i.toString(16).padStart(8, '0').repeat(8) } },
        }))]
      } })
  removeMember(inflated, 'bob')
  const lists = ann.authoredNodes(RECORD_LABEL).map(n => JSON.parse(n.props.envelope.value)).filter(e => e.t === 'gone')
  assert.deepEqual(lists.map(e => [e.had.length, !!e.more]), [[1800, true], [1800, true], [401, false]])
  assert.deepEqual([lists[0].had[0], lists[2].had.at(-1)], [real.id.slice(0, 32), '00000f9f'.repeat(4)])
  assert.deepEqual(seen(ann), ['before'])
})

test('an admin who cannot open the list of a removal does not write another', t => {
  const s = setup(t)
  const [ann, laptop, bob] = workspace(s, ['laptop', 'bob'], { laptop: ADMIN, bob: HISTORY })
  say(bob, 'before')
  exchange(ann, laptop, bob)
  // At the same time the founder adds an admin who gets only their own key.
  const { db: phone } = s.store('node')
  removeMember(laptop, 'bob')
  addMember(ann, enrollmentCode(phone), { name: 'phone', admin: true })
  exchange(ann, phone, bob)
  say(bob, 'late')
  exchange(ann, laptop, phone, bob)
  for (let i = 0; i < 3; i++) repairAccess(phone)
  settle([ann, laptop, phone], [phone, laptop, ann])
  for (const db of [ann, laptop, phone]) {
    assert.deepEqual(late(db), ['late'])
    assert.ok(!seen(db).includes('late'))
  }
  assertConverged([ann, laptop, phone], ['ann', 'laptop', 'phone'])
})

test('another admin does not try in vain to finish the removal of an admin', t => {
  const s = setup(t)
  const [ann, laptop, phone] = workspace(s, ['laptop', 'phone'], { laptop: ADMIN, phone: ADMIN })
  say(phone, 'before')
  exchange(ann, laptop, phone)
  const { db: cat } = s.store('node')
  addMember(laptop, enrollmentCode(cat), { name: 'cat' })
  exchange(laptop, phone, cat)
  say(phone, 'late')
  // The founder stops before the rights are gone.
  assert.throws(() => removeMember(new Proxy(ann, { get: (_, key) => (key === 'removeMember'
    ? () => { throw new Error('died') } : ann[key].bind?.(ann) ?? ann[key]) }), 'phone'), /died/)
  exchange(ann, laptop, phone, cat)
  for (let i = 0; i < 3; i++) repairAccess(laptop)
  assert.equal(repairAccess(laptop), false)
  settle([ann, laptop, cat], [laptop, ann])
  assertConverged([ann, laptop, cat], ['ann', 'cat', 'laptop'])
  for (const db of [ann, laptop, cat]) assert.deepEqual(late(db), ['late'])
})

test('a late message under a key that a new member has makes the list known to them', t => {
  const s = setup(t)
  const [ann, laptop, bob] = workspace(s, ['laptop', 'bob'], { laptop: ADMIN, bob: HISTORY })
  const { db: eve } = s.store('node')
  addMember(ann, enrollmentCode(eve), { name: 'eve' })
  exchange(ann, bob)
  say(bob, 'late')
  removeMember(laptop, 'bob') // its list goes under a key that Eve does not get
  settle([ann, laptop, eve], [ann, laptop])
  // Everything is in order, until this comes.
  exchange(ann, laptop, eve, bob)
  assert.equal(repairAccess(ann), true)
  assert.equal(repairAccess(ann), false)
  exchange(ann, laptop, eve)
  for (const db of [ann, laptop, eve]) assert.deepEqual(late(db), ['late'])
  assertConverged([ann, laptop, eve], ['ann', 'eve', 'laptop'])
})

test('a list is written under a key that everybody has, also if the store uses an older one', t => {
  const s = setup(t)
  const [ann, laptop, bob] = workspace(s, ['laptop', 'bob'], { laptop: ADMIN, bob: HISTORY })
  const ops = db => JSON.parse(db.exportJson())
  const known = new Set(ops(bob).ops.map(op => op.id))
  say(bob, 'seen by the laptop only')
  const missing = new Set(ops(bob).ops.map(op => op.id).filter(id => !known.has(id)))
  exchange(laptop, bob)
  const { db: eve } = s.store('node')
  addMember(ann, enrollmentCode(eve), { name: 'eve' })
  exchange(ann, eve)
  bob.importJson(ann.exportJson())
  say(bob, 'before')
  const all = ops(bob)
  ann.importJson(JSON.stringify({ ...all, ops: all.ops.filter(op => !missing.has(op.id)) }))
  assert.deepEqual(seen(ann), ['before'])
  removeMember(laptop, 'bob')
  removeMember(ann, 'bob')
  // The older key of the laptop comes last, and the store takes it into use.
  exchange(ann, laptop, eve)
  assert.equal(ann.groupKeys().at(-1).current, false)
  assert.equal(repairAccess(ann), true)
  assert.equal(repairAccess(ann), false)
  settle([ann, laptop, eve], [laptop, ann])
  assert.deepEqual([seen(eve), late(eve)], [['before'], []])
  assertConverged([ann, laptop, eve], ['ann', 'eve', 'laptop'])
})

test('a removal counts as it was signed, also if its admin is demoted or removed meanwhile', t => {
  const s = setup(t)
  for (const act of [db => setAdmin(db, 'laptop', false), db => removeMember(db, 'laptop')]) {
    const [ann, laptop, bob, cat] = workspace(s, ['laptop', 'bob', 'cat'], { laptop: ADMIN, bob: HISTORY, cat: HISTORY })
    say(bob, 'before')
    exchange(ann, laptop, bob, cat)
    removeMember(laptop, 'bob')
    act(ann)
    say(bob, 'late')
    exchange(ann, bob)
    exchange(ann, laptop, bob, cat)
    settle([ann, cat], [ann])
    for (const db of [ann, cat]) assert.deepEqual([seen(db), late(db)], [['before'], ['late']])
  }
})

test('the founder hears of a removal before its list', t => {
  const s = setup(t)
  const [ann, laptop, bob] = workspace(s, ['laptop', 'bob'], { laptop: ADMIN, bob: HISTORY })
  say(bob, 'before')
  exchange(ann, laptop, bob)
  removeMember(laptop, 'bob')
  say(bob, 'late')
  exchange(ann, bob)
  const all = JSON.parse(laptop.exportJson())
  const control = all.ops.filter(op => [6, 7, 8].includes(op.kind))
  ann.importJson(JSON.stringify({ ...all, ops: control }))
  assert.deepEqual(names(ann), ['ann', 'laptop'])
  repairAccess(ann)
  settle([ann, laptop], [ann, laptop])
  for (const db of [ann, laptop]) assert.deepEqual([seen(db), late(db)], [['before'], ['late']])
})

test('an admin removes whom the founder makes an admin at the same time: the founder counts', t => {
  const s = setup(t)
  const [ann, laptop, bob] = workspace(s, ['laptop', 'bob'], { laptop: ADMIN })
  removeMember(laptop, 'bob')
  setAdmin(ann, 'bob', true)
  settle([ann, laptop, bob], [laptop, ann])
  assert.equal(repairAccess(ann), false)
  say(bob, 'from bob')
  say(ann, 'from ann')
  exchange(ann, laptop, bob)
  for (const db of [ann, laptop, bob]) {
    assert.deepEqual(names(db), ['ann', 'bob', 'laptop'])
    assert.ok(['from ann', 'from bob'].every(body => seen(db).includes(body)))
    // Bob may be unable to open the removal: it is from while he had no rights.
    const { problems } = new Messaging(db).status()
    if (db !== bob) assert.deepEqual(problems.map(p => p.reason), ['removes someone whom its author may not remove'])
  }
  assert.equal(new Messaging(bob).status().me.role, 'admin')
})

test('a store goes back to the newest key, also if that is all there is to do', t => {
  const s = setup(t)
  const [ann, laptop, bob] = workspace(s, ['laptop', 'bob'], { laptop: ADMIN })
  removeMember(laptop, 'bob')
  removeMember(ann, 'bob')
  const { db: eve } = s.store('wasm')
  addMember(ann, enrollmentCode(eve), { name: 'eve' })
  exchange(ann, laptop, eve)
  assert.equal(ann.groupKeys().at(-1).current, false)
  assert.equal(repairAccess(ann), true)
  say(ann, 'for eve too')
  exchange(ann, laptop, eve)
  assert.ok(seen(eve).includes('for eve too'))
  assert.equal(repairAccess(ann), false)
})

test('half a list of a former admin does not count, and only the founder can say what does', t => {
  const s = setup(t)
  const [ann, laptop, phone, bob] = workspace(s, ['laptop', 'phone', 'bob'],
    { laptop: ADMIN, phone: ADMIN, bob: HISTORY })
  const { id } = say(bob, 'one')
  say(bob, 'two')
  exchange(ann, laptop, phone, bob)
  const half = { v: 1, t: 'gone', principal: bob.principalId(), had: [id.slice(0, 32)], more: true }
  laptop.createWith(RECORD_LABEL, { envelope: JSON.stringify(half) })
  setAdmin(ann, 'laptop', false)
  for (const g of ann.grants()) if (g.subject === bob.principalId()) ann.revoke(g.id)
  settle([ann, laptop, phone], [ann, phone])
  for (const db of [ann, phone]) assert.deepEqual([seen(db), late(db)], [[], ['one', 'two']])
  assert.throws(() => removeMember(phone, 'bob'), code('UNKNOWN_MEMBER'))
  removeMember(ann, 'bob')
  settle([ann, laptop, phone], [ann, phone])
  for (const db of [ann, phone]) assert.deepEqual([seen(db), late(db)], [['one', 'two'], []])
})

test('two admins who always hear of each other late do not replace the key for ever', t => {
  const s = setup(t)
  const [ann, laptop, bob] = workspace(s, ['laptop', 'bob'], { laptop: ADMIN })
  const { db: eve } = s.store('wasm')
  const wire = { ann: [], laptop: [] }
  const send = () => (wire.ann.push(ann.exportJson()), wire.laptop.push(laptop.exportJson()))
  removeMember(laptop, 'bob')
  send()
  removeMember(ann, 'bob')
  addMember(ann, enrollmentCode(eve), { name: 'eve' })
  send()
  laptop.rotateGroupKey([ann, laptop].map(db => ({ principal: db.principalId(), publicKey: db.publicKey() })))
  send()
  let quiet = 0
  for (let round = 0; quiet < 4; round++) {
    assert.ok(round < 20, 'they go on')
    let wrote = false
    for (const [from, to] of [['laptop', ann], ['ann', laptop]]) {
      to.importJson(wire[from].shift())
      wrote = repairAccess(to) || wrote
    }
    send()
    quiet = wrote ? 0 : quiet + 1
  }
  exchange(ann, laptop, bob, eve)
  settle([ann, laptop, eve], [ann, laptop])
  assertConverged([ann, laptop, eve], ['ann', 'eve', 'laptop'])
})

test('an admin without the other rights leaves the key to the founder', t => {
  const s = setup(t)
  const [ann, laptop, bob, cat] = workspace(s, ['laptop', 'bob', 'cat'], { laptop: ADMIN })
  // The key that Bob gets last is not the newest.
  const both = [ann, laptop, bob, cat].map(db => ({ principal: db.principalId(), publicKey: db.publicKey() }))
  const old = ann.groupKeys().at(-1).keyId
  ann.rotateGroupKey(both)
  ann.shareGroupKey(both, { keyId: old })
  // Nor does he finish a removal that he has only half of.
  assert.throws(() => removeMember(dying(ann, 1), 'cat'), /died/)
  exchange(ann, bob)
  assert.equal(bob.groupKeys().at(-1).current, false)
  assert.deepEqual(names(bob), ['ann', 'bob', 'laptop'])
  removeMember(laptop, 'bob')
  setAdmin(ann, 'bob', true)
  bob.importJson(ann.exportJson())
  // Only the revokes: with the new key there would be nothing to go back to.
  const all = JSON.parse(laptop.exportJson())
  bob.importJson(JSON.stringify({ ...all, ops: all.ops.filter(op => op.kind === 7) }))
  assert.equal(repairAccess(bob), false)
  settle([ann, laptop, bob], [ann, laptop, bob])
  assert.deepEqual(names(bob), ['ann', 'bob', 'laptop'])
  assert.equal(repairAccess(bob), false)
})
