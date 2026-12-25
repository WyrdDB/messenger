/** `Agent` without the MCP server around it, for what a client cannot bring about at will. */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import { Member } from '../../member.mjs'
import { addMember, removeMember } from '../../messaging.mjs'
import { setup } from '../../test/helpers.mjs'
import { Agent } from '../agent.mjs'

const never = new AbortController().signal

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await new Promise(r => setTimeout(r, 50))
  }
  assert.fail('it did not happen within 10 seconds')
}

/** A workspace of `ann`, and `bot` in it. */
async function start(t, prepare = () => {}) {
  const s = setup(t)
  const { url } = await s.relay()
  const founder = Member.create({ store: path.join(s.dir, 'ann.sqlite'), relay: url }, { name: 'ann' })
  t.after(() => founder.close())
  prepare(founder)
  founder.sync()
  const agent = new Agent({ store: path.join(s.dir, 'bot.sqlite'), relay: url, workspace: founder.db.datastoreId() })
  t.after(() => agent.close())
  const { enrollmentCode } = await agent.status(never)
  addMember(founder.db, enrollmentCode, { name: 'bot', kind: 'agent', history: true })
  founder.sync()
  await until(async () => (await agent.status(never)).state === 'ready')
  return { founder, agent }
}

test('closing ends a wait, and nothing opens the store again', async t => {
  const { agent } = await start(t)
  const waiting = assert.rejects(agent.inbox({ waitMs: 300_000, limit: 5 }, never), /this server is closing/)
  await new Promise(r => setTimeout(r, 100))
  agent.close()
  await waiting
  await assert.rejects(agent.status(never), /this server is closing/)
})

test('the status of a large workspace fits, and shows what is unread', async t => {
  const { agent } = await start(t, founder => {
    for (let i = 0; i < 150; i++) founder.messaging.createChannel(`channel-${String(i).padStart(3, '0')}-${'x'.repeat(30)}`)
    founder.messaging.send({ channel: `channel-149-${'x'.repeat(30)}`, body: 'hi' })
  })
  const status = await agent.status(never)
  assert.ok(JSON.stringify(status).length < 25_000)
  assert.ok(status.moreChannels > 0)
  assert.equal(status.channels.length + status.moreChannels, 151)
  assert.equal(status.channels.at(-1).unread, 1)
})

test('a call that is cancelled just before it writes does not write', async t => {
  const { agent } = await start(t)
  for (const cancelled of [
    s => agent.send({ channel: 'general', body: 'x' }, s),
    s => agent.send({ channel: 'new', body: 'x', createChannel: true }, s),
  ]) {
    const c = new AbortController()
    const call = assert.rejects(cancelled(c.signal), { name: 'AbortError' })
    c.abort()
    await call
  }
  assert.deepEqual((await agent.read({ channel: 'general', limit: 5 }, never)).messages, [])
  assert.deepEqual((await agent.status(never)).channels.map(c => c.name), ['general'])
})

test('several writes at once are each confirmed', async t => {
  const { founder, agent } = await start(t)
  const sent = await Promise.all(Array.from({ length: 5 }, (_, i) =>
    agent.send({ channel: 'general', body: String(i) }, never)))
  assert.deepEqual(sent.map(s => [s.sent, s.relay.reached, s.relay.unsent]), Array(5).fill([true, true, false]))
  founder.sync()
  assert.equal(founder.messaging.messages({ channel: 'general' }).length, 5)
})

test('an agent that is removed while it waits is told, and stays told', async t => {
  const { founder, agent } = await start(t)
  await agent.send({ channel: 'general', body: 'before' }, never)
  founder.sync()
  const waiting = assert.rejects(agent.inbox({ waitMs: 60_000, limit: 5 }, never), /probably removed from the workspace/)
  await new Promise(r => setTimeout(r, 100))
  removeMember(founder.db, 'bot')
  founder.sync()
  await waiting
  const status = await agent.status(never)
  assert.deepEqual([status.state, 'late' in status], ['refused-by-relay', false])
  assert.match(status.relay.error, /may have been removed/)
  await assert.rejects(agent.send({ channel: 'general', body: 'x' }, never), /probably removed from the workspace/)
  assert.deepEqual(founder.messaging.messages({ channel: 'general' }).map(m => m.body), ['before'])
})
