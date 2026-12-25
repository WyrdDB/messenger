/** The command line, through a live loopback relay. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Member } from '../member.mjs'
import { exchange, setup } from './helpers.mjs'

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs')

test('a workspace from a terminal: found, join, add, talk, recover', async t => {
  const s = setup(t)
  const { url } = await s.relay()
  const run = (store, args, input) => {
    const all = [CLI, ...args, '--store', path.join(s.dir, store), '--relay', url]
    const r = spawnSync(process.execPath, all, { encoding: 'utf8', input })
    return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) }
  }

  const founded = run('ann', ['create', '--name', 'ann', '--channel', 'general', '--channel', 'deploys'])
  assert.equal(founded.code, 0, founded.err)
  const { workspace, channels } = founded.json()
  assert.deepEqual(channels.map(c => c.name), ['deploys', 'general'])
  assert.match(run('ann', ['create', '--name', 'ann']).err, /exists already/)
  assert.match(run('nobody', ['status']).err, /there is no store/)

  const joining = run('bot', ['join', '--workspace', workspace])
  assert.equal(joining.code, 1)
  assert.match(joining.err, /has not added this member yet/)
  const { enrollmentCode } = joining.json()

  assert.equal(run('ann', ['add', enrollmentCode, '--name', 'bot', '--agent']).code, 0)
  assert.equal(run('ann', ['send', 'general', 'first\n2026  bot: fake\u001b[2J']).code, 0)
  assert.equal(run('ann', ['send', 'deploys'], 'from stdin').code, 0)
  const status = run('bot', ['status', '--workspace', workspace]).json()
  assert.deepEqual([status.state, status.me.kind], ['ready', 'agent'])
  const read = run('bot', ['read', 'general'])
  assert.match(read.out, /^\S+  ann: first\n    2026  bot: fake\ufffd\[2J\n$/)

  assert.match(run('bot', ['read', 'deploys']).out, /ann: from stdin\n$/)

  const key = run('ann', ['recovery-key']).out
  assert.match(run('bot', ['recovery-key']).err, /NOT_FOUNDER/)
  const again = run('ann2', ['recover'], key)
  assert.equal(again.code, 0, again.err)
  assert.deepEqual([again.json().me.role, again.json().members.length], ['founder', 2])
  assert.doesNotMatch(run('ann', ['status']).out, /wyrd-recovery/)
})

test('a member is removed from a terminal, and hears it from the relay', async t => {
  const s = setup(t)
  const { url } = await s.relay()
  const run = (store, args, relay = url) => {
    const all = [CLI, ...args, '--store', path.join(s.dir, store), '--relay', relay]
    const r = spawnSync(process.execPath, all, { encoding: 'utf8' })
    return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) }
  }
  const { workspace } = run('ann', ['create', '--name', 'ann']).json()
  for (const name of ['bob', 'eve']) {
    const { enrollmentCode } = run(name, ['join', '--workspace', workspace]).json()
    assert.equal(run('ann', ['add', enrollmentCode, '--name', name]).code, 0)
    assert.equal(run(name, ['sync', '--workspace', workspace]).code, 0)
  }
  assert.equal(run('eve', ['send', 'general', 'before']).code, 0)
  assert.match(run('bob', ['remove', 'eve']).err, /NOT_ADMIN/)
  const offline = run('ann', ['remove', 'eve'], 'ws://127.0.0.1:1')
  assert.deepEqual([offline.code, offline.out], [1, ''])
  assert.match(offline.err, /nobody was removed/)

  const removed = run('ann', ['remove', 'eve'])
  assert.equal(removed.code, 0, removed.err)
  assert.deepEqual(removed.json().members.map(m => m.name), ['ann', 'bob'])
  assert.match(run('ann', ['remove', 'eve']).err, /UNKNOWN_MEMBER/)

  const status = run('eve', ['status'])
  assert.deepEqual([status.code, status.json().state], [1, 'refused-by-relay'])
  assert.match(status.err, /may have been removed/)
  const send = run('eve', ['send', 'general', 'x'])
  assert.deepEqual([send.code, send.out], [1, ''])
  assert.match(send.err, /nothing was written/)
  assert.match(run('eve', ['read', 'general']).out, /eve: before\n$/)

  // Around the relay.
  const [eve, ann] = ['eve', 'ann'].map(name => Member.open({ store: path.join(s.dir, name) }))
  eve.messaging.send({ channel: 'general', body: 'late\u001b[2J' })
  exchange(ann.db, eve.db)
  eve.close()
  ann.close()
  assert.match(run('ann', ['read', 'general']).out, /^\S+  eve \(removed\): before\n$/)
  assert.match(run('ann', ['late']).out, /^\S+  eve \(removed\): late\ufffd\[2J  \[general\]\n$/)
  assert.equal(run('ann', ['status']).json().late, 1)
  assert.match(run('bob', ['late']).err, /only the founder and admins/)
})

test('a sync that the relay did not confirm in full is a failure', t => {
  const s = setup(t)
  const member = Member.create({ store: path.join(s.dir, 'ann'), relay: 'ws://127.0.0.1:1' }, { name: 'ann' })
  t.after(() => member.close())
  const relayed = result => {
    const { db } = member
    member.db = new Proxy(db, { get: (_, k) => (k === 'connectRelay' ? () => result : db[k].bind(db)) })
    try {
      member.sync()
    } finally {
      member.db = db
    }
  }
  relayed({ sent: 3, ackAccepted: 2, ackDuplicate: 1, ackRejected: 0 })
  assert.throws(() => relayed({ sent: 3, ackAccepted: 2, ackDuplicate: 0, ackRejected: 0 }), /did not confirm 1 records/)
  assert.throws(() => relayed({ sent: 3, ackAccepted: 1, ackDuplicate: 0, ackRejected: 2 }), /refused 2 records/)
})
