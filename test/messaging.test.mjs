/**
 * The messaging library on Node and browser (wasm) stores, synced through a
 * live loopback `wyrd-relay`.
 *
 * Requires the wasm pkg and the NAPI addon:
 *   bash wyrddb-wasm/scripts/build.sh && (cd wyrddb-napi && npx napi build --platform)
 *   npm test
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  AWAITING_MEMBERSHIP, MAX_BODY_BYTES, Messaging, NOT_A_WORKSPACE, NOT_JOINED, READY, RECORD_LABEL, SCHEMA,
  SCHEMA_ID, addMember, createWorkspace, enrollmentCode, parseChannel, parseEnrollmentCode, recoveryKey,
  repairAccess, setAdmin,
} from '../messaging.mjs'
import { fileReadState } from '../read-state-file.mjs'
import {
  WyrdDb, bodies, code, exchange, reasons, setup, workspace,
} from './helpers.mjs'

for (const [founder, member] of [['node', 'node'], ['node', 'wasm'], ['wasm', 'node']]) {
  test(`${founder} founder, ${member} member: enroll, channels, unread and acks through a relay`, async t => {
    const s = setup(t)
    const { url, db: relayDb } = await s.relay()
    const a = s.store(founder, true)
    const b = s.store(member)
    createWorkspace(a.db, { name: 'Ann', channels: ['general', '#Deploys'] })
    const ann = new Messaging(a.db)
    const bob = new Messaging(b.db)
    assert.deepEqual(ann.status(), { state: READY, me: { name: 'ann', kind: 'human', role: 'founder' }, locked: 0, late: 0, problems: [] })
    assert.equal(bob.status().state, NOT_JOINED)
    assert.throws(() => bob.send({ channel: 'general', body: 'x' }), code('NOT_READY'))

    ann.send({ channel: 'general', body: 'zebra-before-bob' })
    addMember(a.db, enrollmentCode(b.db), { name: 'bob', kind: 'agent' })
    const hello = ann.send({ channel: 'deploys', body: 'zebra-hello @bob, ship it' })
    assert.equal(hello.mine, true)
    assert.equal(hello.unread, false)
    await a.sync(url)
    await b.sync(url, a.db.datastoreId())

    // Bob knows everyone and every channel, and sees that there is a record
    // from before he joined, which he cannot open.
    assert.equal(bob.status().state, READY)
    assert.deepEqual(bob.status().me, { name: 'bob', kind: 'agent', role: 'member' })
    assert.deepEqual(bob.status().problems, [])
    assert.ok(bob.status().locked >= 1)
    assert.deepEqual(bob.members().map(m => m.name), ['ann', 'bob'])
    assert.deepEqual(bob.messages({ channel: 'general' }), [])
    assert.deepEqual(
      bob.channels().map(c => [c.name, c.messages, c.unread]),
      [['deploys', 1, 1], ['general', 0, 0]],
    )
    const [got] = bob.unread({ mentionsOnly: true })
    assert.deepEqual(got, { ...hello, mine: false, unread: true })
    assert.ok(Math.abs(got.ts - Date.now()) < 60_000)

    // Reading does not mark; an ack does, and Ann sees it.
    assert.equal(bob.unread().length, 1)
    bob.ack(got.id)
    const ops = b.db.opCount()
    bob.ack(got.id)
    assert.equal(b.db.opCount(), ops, 'a second ack writes nothing')
    assert.deepEqual(bob.unread(), [])
    const reply = bob.send({ channel: 'deploys', body: 'zebra-done', replyTo: got.id })
    bob.createChannel('incidents')
    await b.sync(url)
    await a.sync(url)
    assert.deepEqual(ann.messages({ channel: 'deploys' })[0].ackedBy, ['bob'])
    const [answer] = ann.unread()
    assert.equal(answer.id, reply.id)
    assert.deepEqual(answer.from, { name: 'bob', kind: 'agent' })
    assert.equal(answer.replyTo, hello.id)
    assert.deepEqual(ann.channels().map(c => c.name), ['deploys', 'general', 'incidents'])
    ann.markRead(answer.id)
    assert.deepEqual(ann.unread(), [])

    // The relay stores the records but none of their text.
    const stored = ['', '-wal'].map(x => relayDb + x).filter(f => fs.existsSync(f)).map(f => fs.readFileSync(f, 'latin1')).join('')
    assert.ok(stored.includes(RECORD_LABEL))
    for (const word of ['zebra', 'deploys', 'incidents', 'bob', '"dir"']) assert.ok(!stored.includes(word), word)
  })
}

test('a browser store reopened from its journal can still read and write', t => {
  const s = setup(t)
  const first = s.store('wasm', true).db
  createWorkspace(first, { name: 'ann' })
  addMember(first, enrollmentCode(s.store('wasm').db), { name: 'bob' })
  new Messaging(first).send({ channel: 'general', body: 'kept' })
  const again = WyrdDb.fromSeed(first.seedHex(), first.datastoreId())
  again.importJson(first.exportJson())
  const m = new Messaging(again)
  m.send({ channel: 'general', body: 'more' })
  assert.deepEqual(bodies(m.messages({ channel: 'general' })), ['kept', 'more'])
})

test('a hostile member cannot forge, alter, hide or acknowledge for others', t => {
  const s = setup(t)
  const [ann, bob, eve] = workspace(s, ['bob', 'eve'])
  const annM = new Messaging(ann)
  const bobM = new Messaging(bob)
  const real = annM.send({ channel: 'general', body: 'pay 10' })
  exchange(ann, bob, eve)
  const node = eve.authoredNodes(RECORD_LABEL).find(n => n.props.envelope.opId === real.id).id
  const raw = record => eve.createWith(RECORD_LABEL, { envelope: JSON.stringify({ v: 1, ...record }) })

  eve.setLww(node, 'envelope', JSON.stringify({ v: 1, t: 'msg', channel: 'general', body: 'pay 9999' }))
  eve.deleteNode(node)
  const directory = { ...JSON.parse(eve.authoredNodes(RECORD_LABEL)[0].props.envelope.value ?? '{}') }
  raw({ ...directory, t: 'dir', members: [{ name: 'ann', kind: 'human', principal: eve.principalId(), publicKey: eve.publicKey() }], channels: [] })
  raw({ t: 'msg', channel: 'general', body: 'I am ann', from: 'ann' })
  raw({ t: 'ack', msg: real.id, by: 'bob' })
  raw({ t: 'ack', msg: 'f'.repeat(64) })
  raw({ t: 'msg', channel: 'general', body: 'x'.repeat(MAX_BODY_BYTES + 1) })
  raw({ t: 'msg', channel: '../x', body: 'bad channel' })
  raw({ t: 'msg', channel: 'general', body: 'bad reply', replyTo: { a: 1 } })
  raw({ t: 'msg', channel: 'general', body: 'reply that throws', replyTo: { toString: null, valueOf: null } })
  raw({ t: '__proto__' })
  eve.createWith(RECORD_LABEL, { envelope: 'null' })
  const twice = raw({ t: 'msg', channel: 'general', body: 'first version' })
  eve.setLww(twice, 'envelope', JSON.stringify({ v: 1, t: 'msg', channel: 'general', body: 'second version' }))
  exchange(ann, bob, eve)

  for (const m of [annM, bobM, new Messaging(eve)]) {
    const list = m.messages({ channel: 'general' })
    assert.deepEqual(list.map(x => [x.from.name, x.body]), [['ann', 'pay 10'], ['eve', 'I am ann']])
    assert.deepEqual(list[0].ackedBy, ['eve'], 'an ack counts for its signer only')
    assert.deepEqual(m.members().map(x => x.name), ['ann', 'bob', 'eve'])
  }
  assert.deepEqual(reasons(ann), reasons(bob))
  const seen = reasons(bob).map(r => r.replace(/ \(.*\)/, '')).sort()
  assert.deepEqual(seen, [
    'acknowledges a message this store does not have',
    'another member wrote to it; ignored',
    ...Array(5).fill('malformed record'),
    'member list not signed by the founder or an admin',
    'unknown record format',
    'written more than once by its author',
  ])
})

test('a granted store that is not in the directory cannot post', t => {
  const s = setup(t)
  const [ann, bob] = workspace(s, ['bob'])
  const { db: mal } = s.store('node')
  ann.grant(mal.principalId())
  ann.shareGroupKey([{ principal: mal.principalId(), publicKey: mal.publicKey() }])
  exchange(ann, bob, mal)
  assert.equal(new Messaging(mal).status().state, AWAITING_MEMBERSHIP)
  assert.throws(() => new Messaging(mal).send({ channel: 'general', body: 'hi' }), code('NOT_READY'))
  mal.createWith(RECORD_LABEL, { envelope: JSON.stringify({ v: 1, t: 'msg', channel: 'general', body: 'hi' }) })
  exchange(ann, bob, mal)
  assert.deepEqual(new Messaging(bob).messages({ channel: 'general' }), [])
  assert.deepEqual(reasons(bob), ['signed by someone who is not in the member list'])
})

test('the same channel made on two stores offline is one channel', t => {
  const s = setup(t)
  const [ann, bob] = workspace(s, ['bob'])
  const [a, b] = [new Messaging(ann), new Messaging(bob)]
  a.createChannel('ops')
  b.createChannel('#OPS')
  a.send({ channel: 'ops', body: 'from ann' })
  b.send({ channel: 'ops', body: 'from bob' })
  exchange(ann, bob)
  for (const m of [a, b]) {
    assert.deepEqual(bodies(m.messages({ channel: 'ops' })).sort(), ['from ann', 'from bob'])
    assert.deepEqual(m.channels().map(c => c.name), ['general', 'ops'])
  }
  const ops = ann.opCount()
  a.createChannel('ops')
  assert.equal(ann.opCount(), ops)
})

test('a message that arrives late is unread although newer ones were read', t => {
  const s = setup(t)
  const [ann, bob, cat] = workspace(s, ['bob', 'cat'])
  new Messaging(ann).send({ channel: 'general', body: 'early, delivered late' })
  new Messaging(cat).send({ channel: 'general', body: 'late, delivered first' })
  const b = new Messaging(bob)
  bob.importJson(cat.exportJson())
  b.markRead(b.unread().map(m => m.id))
  bob.importJson(ann.exportJson())
  assert.deepEqual(bodies(b.unread()), ['early, delivered late'])
  assert.deepEqual(bodies(b.messages({ channel: 'general' })), ['early, delivered late', 'late, delivered first'])
})

test('read state is kept in a file, and losing it redelivers what was not acknowledged', t => {
  const s = setup(t)
  const [ann, bob] = workspace(s, ['bob'])
  const a = new Messaging(ann)
  for (const body of ['one', 'two', 'three']) a.send({ channel: 'general', body })
  exchange(ann, bob)
  const file = path.join(s.dir, 'read.json')
  const b = new Messaging(bob, { readState: fileReadState(file) })
  const [one, two] = b.unread()
  b.markRead([one.id])
  b.ack(two.id)
  assert.deepEqual(bodies(new Messaging(bob, { readState: fileReadState(file) }).unread()), ['three'])
  assert.throws(() => b.markRead(['nope']), code('UNKNOWN_MESSAGE'))
  fs.rmSync(file)
  assert.deepEqual(bodies(new Messaging(bob, { readState: fileReadState(file) }).unread()), ['one', 'three'])
  fs.writeFileSync(file, '{}')
  assert.throws(() => fileReadState(file).load(), /not a read-state file/)

  // Two instances on one file keep each other's marks.
  fs.rmSync(file)
  const [x, y] = [1, 2].map(() => new Messaging(bob, { readState: fileReadState(file) }))
  const [first, third] = x.unread()
  x.markRead(first.id)
  y.markRead(third.id)
  assert.deepEqual(new Messaging(bob, { readState: fileReadState(file) }).unread(), [])

  // A failed save must not count as read.
  const broken = new Messaging(bob, { readState: { load: () => [], save: () => { throw new Error('disk full') } } })
  assert.throws(() => broken.markRead(one.id), /disk full/)
  assert.ok(bodies(broken.unread()).includes('one'))
})

test('paging, mentions and input checks', t => {
  const s = setup(t)
  const [ann, bob] = workspace(s, ['bob', 'bob.jr'])
  const a = new Messaging(ann)
  const sent = Array.from({ length: 5 }, (_, i) => a.send({ channel: 'general', body: `m${i}` }))
  assert.deepEqual(bodies(a.messages({ channel: 'general', limit: 2 })), ['m3', 'm4'])
  assert.deepEqual(bodies(a.messages({ channel: 'general', limit: 2, before: sent[3].id })), ['m1', 'm2'])
  const mentions = body => a.send({ channel: 'general', body }).mentions
  assert.deepEqual(mentions('Ask @Bob. Or (@bob.jr), @nobody'), ['bob', 'bob.jr'])
  assert.deepEqual(mentions('mail x@bob or @@bob'), [])

  const fails = (c, f) => assert.throws(f, code(c))
  fails('UNKNOWN_CHANNEL', () => a.send({ channel: 'genral', body: 'typo' }))
  fails('UNKNOWN_CHANNEL', () => a.messages({ channel: 'genral' }))
  fails('INVALID_CHANNEL', () => a.createChannel('no spaces'))
  fails('INVALID_BODY', () => a.send({ channel: 'general', body: ' ' }))
  fails('TOO_LARGE', () => a.send({ channel: 'general', body: 'é'.repeat(MAX_BODY_BYTES / 2 + 1) }))
  assert.equal(a.send({ channel: 'general', body: '"'.repeat(MAX_BODY_BYTES) }).body.length, MAX_BODY_BYTES)
  fails('UNKNOWN_MESSAGE', () => a.send({ channel: 'general', body: 'x', replyTo: 'gone' }))
  fails('INVALID_LIMIT', () => a.unread({ limit: 0 }))
  assert.equal(parseChannel(' #General '), 'general')

  const other = s.store('node').db
  fails('NOT_ADMIN', () => addMember(bob, enrollmentCode(other), { name: 'x' }))
  fails('NOT_FOUNDER', () => addMember(bob, enrollmentCode(other), { name: 'x', admin: true }))
  fails('NOT_FOUNDER', () => setAdmin(bob, 'bob', true))
  fails('NOT_FOUNDER', () => recoveryKey(bob))
  fails('NOT_ADMIN', () => repairAccess(bob))
  fails('INVALID_OPTION', () => addMember(ann, enrollmentCode(other), { name: 'x', history: 'no' }))
  fails('UNKNOWN_MEMBER', () => setAdmin(ann, 'nobody', true))
  fails('IS_FOUNDER', () => setAdmin(ann, 'ann', false))
  fails('INVALID_CODE', () => addMember(ann, other.principalId(), { name: 'x' }))
  fails('INVALID_CODE', () => parseEnrollmentCode(`${enrollmentCode(other)}:x`))
  fails('INVALID_CODE', () => parseEnrollmentCode(enrollmentCode(other).replace(other.publicKey(), other.principalId())))
  const mixed = enrollmentCode(new Proxy(other, { get: (_, k) => (k === 'publicKey' ? () => bob.publicKey() : other[k].bind(other)) }))
  fails('INVALID_CODE', () => addMember(ann, mixed, { name: 'x' }))
  fails('NAME_TAKEN', () => addMember(ann, enrollmentCode(other), { name: 'BOB' }))
  fails('MEMBER_EXISTS', () => addMember(ann, enrollmentCode(bob), { name: 'bob2' }))
  fails('INVALID_KIND', () => addMember(ann, enrollmentCode(other), { name: 'x', kind: 'robot' }))
  fails('WORKSPACE_EXISTS', () => createWorkspace(ann, { name: 'ann' }))
})

test('any number of channels and members leaves room to add one', t => {
  const long = i => String(i).padStart(4, '0').padEnd(63, 'x')
  const s = setup(t)
  const [{ db: ann }, { db: bob }] = [s.store('node', true), s.store('node')]
  createWorkspace(ann, { name: 'ann', channels: ['general', ...Array.from({ length: 210 }, (_, i) => `c${i}`)] })
  addMember(ann, enrollmentCode(bob), { name: 'bob' })
  exchange(ann, bob)
  const names = new Messaging(bob).channels().map(c => c.name)
  assert.equal(names.length, 200)
  assert.ok(names.includes('general'))

  // A member list too long for one record is split.
  const big = s.store('node', true).db
  createWorkspace(big, { name: 'ann', channels: Array.from({ length: 900 }, (_, i) => long(i)) })
  const members = Array.from({ length: 300 }, (_, i) => ({
    name: long(i), kind: 'agent', principal: String(i).padStart(64, '0'), publicKey: 'f'.repeat(64), history: true,
  }))
  for (const at of [0, 150]) {
    big.createWith(RECORD_LABEL, { envelope: JSON.stringify({ v: 1, t: 'dir', members: members.slice(at, at + 150), channels: [] }) })
  }
  const { db: cat } = s.store('wasm')
  addMember(big, enrollmentCode(cat), { name: 'cat' })
  assert.equal(repairAccess(big), false)
  exchange(big, cat)
  assert.equal(new Messaging(cat).members().length, 302)
  assert.deepEqual(reasons(cat), [])
})

test('founding refuses a wrong store and resumes after an interruption', t => {
  const s = setup(t)
  assert.throws(() => createWorkspace(s.store('node').db, { name: 'ann' }), code('AUTH_REQUIRED'))
  const other = s.store('node', true).db
  other.applySchema(JSON.stringify({ v: 1, nodes: {}, edges: {} }))
  assert.throws(() => createWorkspace(other, { name: 'ann' }), code('WRONG_SCHEMA'))
  assert.equal(new Messaging(other).status().state, NOT_A_WORKSPACE)

  const ann = s.store('node', true).db
  const bob = s.store('node').db
  assert.equal(ann.applySchema(SCHEMA).schemaId, SCHEMA_ID)
  assert.throws(() => addMember(ann, enrollmentCode(bob), { name: 'bob' }), code('NOT_READY'))
  createWorkspace(ann, { name: 'ann' })
  // Interrupted between the grant and the directory entry.
  ann.grant(bob.principalId())
  exchange(ann, bob)
  assert.equal(new Messaging(bob).status().state, AWAITING_MEMBERSHIP)
  addMember(ann, enrollmentCode(bob), { name: 'bob' })
  exchange(ann, bob)
  assert.equal(new Messaging(bob).send({ channel: 'general', body: 'in' }).body, 'in')
})
