/**
 * The MCP server as an agent's client sees it, over stdio and a live loopback
 * `wyrd-relay`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

import { Member } from '../../member.mjs'
import { MAX_BODY_BYTES, addMember } from '../../messaging.mjs'
import { setup } from '../../test/helpers.mjs'

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs')

/** A workspace founded by `ann` and a way to start agents in it. */
async function start(t) {
  const clients = []
  // Before the directory goes away: hooks run in this order.
  t.after(() => Promise.all(clients.map(c => c.close())))
  const s = setup(t)
  const { url } = await s.relay()
  const founder = Member.create({ store: path.join(s.dir, 'ann.sqlite'), relay: url }, { name: 'ann' })
  t.after(() => founder.close())
  founder.sync()

  async function agent(name, { join = true } = {}) {
    const store = path.join(s.dir, `${name}.sqlite`)
    const client = new Client({ name: 'test', version: '0' })
    const args = [SERVER, '--store', store, '--relay', url, '--workspace', founder.db.datastoreId()]
    const transport = new StdioClientTransport({ command: process.execPath, args, stderr: 'inherit' })
    clients.push(client)
    await client.connect(transport)
    const call = async (tool, args = {}, options) => {
      const r = await client.callTool({ name: `wyrd_${tool}`, arguments: args }, options)
      if (r.isError) throw new Error(r.content[0].text)
      assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent)
      return r.structuredContent
    }
    if (join) {
      const { enrollmentCode } = await call('status')
      addMember(founder.db, enrollmentCode, { name, kind: 'agent' })
      founder.sync()
      await until(async () => (await call('status')).state === 'ready')
    }
    return { client, call, store }
  }
  return { ...s, founder, agent }
}

async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await new Promise(r => setTimeout(r, 100))
  }
  assert.fail('it did not happen within 10 seconds')
}

test('an agent joins, waits for a message, answers and acknowledges', async t => {
  const { founder, agent } = await start(t)
  const bot = await agent('bot', { join: false })

  const { tools } = await bot.client.listTools()
  assert.deepEqual(tools.map(x => x.name).sort(), ['wyrd_ack', 'wyrd_inbox', 'wyrd_read', 'wyrd_send', 'wyrd_status'])

  const before = await bot.call('status')
  assert.equal(before.state, 'not-joined')
  assert.match(before.relay.error, /has not added this member yet/)
  await assert.rejects(bot.call('send', { channel: 'general', body: 'hi' }), /not a member.*enrollmentCode/)
  await assert.rejects(bot.call('inbox', { wait_seconds: 5 }), /not a member/)

  addMember(founder.db, before.enrollmentCode, { name: 'bot', kind: 'agent' })
  founder.sync()
  await until(async () => (await bot.call('status')).state === 'ready')
  const status = await bot.call('status')
  assert.deepEqual(status.me, { name: 'bot', kind: 'agent', role: 'member' })
  assert.equal(status.enrollmentCode, undefined)
  assert.deepEqual(status.members.map(m => m.name), ['ann', 'bot'])
  assert.deepEqual(status.channels.map(c => c.name), ['general'])

  // Nothing comes in time.
  const t0 = Date.now()
  const nothing = await bot.call('inbox', { wait_seconds: 1 })
  assert.deepEqual([nothing.messages, nothing.more, nothing.relay.reached], [[], false, true])
  assert.ok(Date.now() - t0 >= 950)

  // It is answered when the message arrives, and other calls work meanwhile.
  const waiting = bot.call('inbox', { wait_seconds: 30, mentions_only: true })
  assert.equal((await bot.call('status')).state, 'ready')
  founder.messaging.send({ channel: 'general', body: 'just talking' })
  const asked = founder.messaging.send({ channel: 'general', body: '@bot are you there?' })
  founder.sync()
  const { messages: [got, ...others] } = await waiting
  assert.deepEqual(others, [])
  assert.deepEqual([got.id, got.from, got.fromKind, got.body], [asked.id, 'ann', 'human', '@bot are you there?'])

  // Reading does not take it out of the inbox; acknowledging does.
  assert.equal((await bot.call('inbox')).messages.length, 2)
  const reply = await bot.call('send', { channel: 'general', body: 'yes', reply_to: got.id })
  assert.equal(reply.sent, true)
  assert.equal((await bot.call('ack', { ids: [got.id] })).sent, true)
  const [talk] = (await bot.call('inbox')).messages
  await bot.call('ack', { ids: [talk.id], tell_others: false })
  assert.deepEqual((await bot.call('inbox')).messages, [])

  founder.sync()
  const [heard, question, answer] = founder.messaging.messages({ channel: 'general' })
  assert.deepEqual([heard.ackedBy, question.ackedBy], [[], ['bot']])
  assert.deepEqual([answer.id, answer.body, answer.replyTo, answer.from.name], [reply.id, 'yes', asked.id, 'bot'])
})

test('two agents talk; what is written while the relay is down goes out later', async t => {
  const { founder, agent, relay, stopRelay } = await start(t)
  const [a, b] = [await agent('a'), await agent('b')]
  await assert.rejects(a.call('send', { channel: 'plans', body: 'x' }), /no channel named plans/)
  await a.call('send', { channel: 'plans', body: 'one', create_channel: true })
  const first = await b.call('inbox', { wait_seconds: 20 })
  assert.deepEqual(first.messages.map(m => [m.channel, m.from, m.body]), [['plans', 'a', 'one']])
  await b.call('ack', { ids: [first.messages[0].id] })

  await stopRelay()
  const offline = await a.call('send', { channel: 'plans', body: 'two' })
  assert.equal(offline.sent, false)
  assert.equal(offline.relay.reached, false)
  assert.ok(offline.relay.error)
  assert.equal((await b.call('inbox', { wait_seconds: 1 })).relay.reached, false)

  await relay()
  // Nobody calls `a` again.
  const { messages } = await b.call('inbox', { wait_seconds: 30 })
  assert.deepEqual(messages.map(m => [m.id, m.body]), [[offline.id, 'two']])
  founder.sync()
  assert.deepEqual(founder.messaging.messages({ channel: 'plans' }).map(m => m.body), ['one', 'two'])
})

test('results stay small, and paging misses nothing', async t => {
  const { founder, agent } = await start(t)
  const bot = await agent('bot')
  const body = i => `${i} `.padEnd(MAX_BODY_BYTES, 'x')
  for (let i = 0; i < 7; i++) founder.messaging.send({ channel: 'general', body: body(i) })
  founder.sync()
  await until(async () => (await bot.call('read', { channel: 'general', limit: 1 })).messages[0]?.body === body(6))

  const seen = []
  for (let more = true, before; more; ) {
    const page = await bot.call('read', { channel: 'general', ...(before && { before }) })
    assert.ok(JSON.stringify(page).length < 25_000)
    seen.unshift(...page.messages.map(m => m.body))
    ;({ more } = page)
    before = page.messages[0].id
  }
  assert.deepEqual(seen, Array.from({ length: 7 }, (_, i) => body(i)))

  const inbox = []
  for (let more = true; more; ) {
    const page = await bot.call('inbox', { limit: 5 })
    assert.ok(JSON.stringify(page).length < 25_000)
    inbox.push(...page.messages.map(m => m.body))
    await bot.call('ack', { ids: page.messages.map(m => m.id), tell_others: false })
    ;({ more } = page)
  }
  assert.deepEqual(inbox, seen)
  await assert.rejects(bot.call('send', { channel: 'general', body: `${body(0)}x` }), /limited to 8192 bytes/)
  await assert.rejects(bot.call('ack', { ids: ['ab'] }), /no message ab/)
  await assert.rejects(bot.call('read', { channel: 'general', limit: 0 }), /limit/)
})

test('a cancelled wait does not swallow the message', async t => {
  const { founder, agent } = await start(t)
  const bot = await agent('bot')
  const cancel = new AbortController()
  const waiting = bot.call('inbox', { wait_seconds: 60 }, { signal: cancel.signal })
  setTimeout(() => cancel.abort(), 300)
  await assert.rejects(waiting)
  founder.messaging.send({ channel: 'general', body: 'late' })
  founder.sync()
  assert.deepEqual((await bot.call('inbox', { wait_seconds: 20 })).messages.map(m => m.body), ['late'])
})

test('a relay that does not answer holds up neither a wait nor a send', async t => {
  const { founder, agent, stopRelay, relay } = await start(t)
  const bot = await agent('bot')
  founder.messaging.send({ channel: 'general', body: 'hi' })
  founder.sync()
  const { messages: [hi] } = await bot.call('inbox', { wait_seconds: 20 })
  await stopRelay()
  const sockets = []
  const silent = net.createServer(socket => sockets.push(socket.on('error', () => {})))
  await new Promise(r => silent.listen(Number(new URL(founder.relay).port), '127.0.0.1', r))
  try {
    await until(async () => {
      await bot.call('status')
      return sockets.length > 0
    })
    const t0 = Date.now()
    const sent = await bot.call('send', { channel: 'general', body: 'once' })
    assert.deepEqual([sent.sent, sent.relay.reached], [false, false])
    assert.equal((await bot.call('ack', { ids: [hi.id] })).sent, false)
    const waited = await bot.call('inbox', { wait_seconds: 1 })
    assert.deepEqual([waited.messages, waited.relay.reached], [[], false])
    assert.ok(waited.relay.error)
    assert.ok(Date.now() - t0 < 6000)
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise(r => silent.close(r))
  }
  await relay()
  await until(() => {
    founder.sync()
    return founder.messaging.messages({ channel: 'general' }).length === 2
  })
  const { messages } = await bot.call('read', { channel: 'general' })
  assert.deepEqual(messages.map(m => [m.body, m.unread, m.ackedBy]), [['hi', false, ['bot']], ['once', false, []]])
})

test('a send that the client gave up on before it was written is not sent after all', async t => {
  const { agent, stopRelay, founder } = await start(t)
  const bot = await agent('bot')
  await stopRelay()
  const silent = net.createServer(socket => socket.on('error', () => {}))
  await new Promise(r => silent.listen(Number(new URL(founder.relay).port), '127.0.0.1', r))
  t.after(() => silent.close())
  // Until a call has to wait for the connection it started.
  for (;;) {
    await new Promise(r => setTimeout(r, 1100))
    const t0 = Date.now()
    const { messages } = await bot.call('read', { channel: 'general' })
    assert.deepEqual(messages, [])
    if (Date.now() - t0 > 1000) break
  }
  await bot.client.close()
  const again = await agent('bot', { join: false })
  await assert.rejects(again.call('send', { channel: 'general', body: 'once' }, { timeout: 500 }))
  await new Promise(r => setTimeout(r, 3000)) // it would have been written by now
  assert.deepEqual((await again.call('read', { channel: 'general' })).messages, [])
})

test('messages come and go while nobody calls, without a comparison with the relay each time', async t => {
  const { agent } = await start(t)
  const [a, b] = [await agent('a'), await agent('b')]
  const waiting = b.call('inbox', { wait_seconds: 30 })
  const t0 = Date.now()
  const { id, sent } = await a.call('send', { channel: 'general', body: 'hello' })
  assert.equal(sent, true)
  assert.deepEqual((await waiting).messages.map(m => m.id), [id])
  assert.ok(Date.now() - t0 < 2000)
  await a.call('send', { channel: 'general', body: 'and more' })
  await new Promise(r => setTimeout(r, 500))
  const t1 = Date.now()
  assert.deepEqual((await b.call('inbox')).messages.map(m => m.body), ['hello', 'and more'])
  assert.ok(Date.now() - t1 < 500)
})

test('an acknowledgement is sent although another in the same call fails', async t => {
  const { founder, agent } = await start(t)
  const bot = await agent('bot')
  const { id } = founder.messaging.send({ channel: 'general', body: `${'\u0001'.repeat(MAX_BODY_BYTES - 1)}!` })
  founder.sync()
  const page = await bot.call('inbox', { wait_seconds: 20 })
  assert.ok(JSON.stringify(page).length < 25_000)
  await assert.rejects(bot.call('ack', { ids: [id, 'ab'] }), /no message ab/)
  await until(() => {
    founder.sync()
    return founder.messaging.messages({ channel: 'general' })[0].ackedBy.includes('bot')
  })
})

test('a store serves one agent at a time, and is free again when it stops', async t => {
  const { agent } = await start(t)
  const first = await agent('bot')
  const second = await agent('bot', { join: false })
  await assert.rejects(second.call('status'), /in use by another process/)
  await first.client.close()
  await until(() => second.call('status').then(s => s.state === 'ready', () => false))
  assert.equal(fs.existsSync(`${first.store}.read.json`), false)
})
