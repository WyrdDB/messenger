// Owns the store, in a thread of its own because a relay session blocks.
// It syncs when a request needs it, while someone waits, and until what was
// written has been sent.
import { parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads'

import { Member } from '../member.mjs'

const { pollMs: POLL_MS, cancelPort } = workerData
const MAX_BACKOFF_MS = Math.max(60_000, POLL_MS)
// About 25,000 characters is what clients pass on to a model in one result.
const MAX_RESULT_CHARS = 24_000

let member = null
let syncedOps = -1 // an earlier run may have left something to send
let failures = 0
let nextSync = 0
let lastSync = null
let lastError = null
let timer = null
const waiting = new Map() // request id -> filter
const cancelled = new Set()

const unsent = () => member.db.opCount() !== syncedOps

function sync() {
  parentPort.postMessage({ syncing: true })
  try {
    member.sync()
    syncedOps = member.db.opCount()
    failures = 0
    lastError = null
    lastSync = new Date().toISOString()
  } catch (e) {
    failures += 1
    lastError = e.message
  }
  nextSync = Date.now() + (failures ? Math.min(POLL_MS * 2 ** failures, MAX_BACKOFF_MS) : POLL_MS)
  post({})
  // Whatever this sync was for, it may have brought what someone waits for.
  for (const [id, filter] of waiting) settle(id, () => inbox(filter))
}

function syncIfDue() {
  if (Date.now() >= nextSync) sync()
}

/** After a write: at once, unless the relay is failing. Says whether it was sent. */
function syncWrite() {
  if (unsent()) {
    if (failures) syncIfDue()
    else sync()
  }
  return !unsent()
}

function schedule() {
  clearTimeout(timer)
  timer = null
  if (!member || (!waiting.size && !unsent())) return
  timer = setTimeout(() => {
    syncIfDue()
    schedule()
  }, Math.max(0, nextSync - Date.now()))
}

function relay() {
  return { reached: !lastError && lastSync !== null, lastSync, ...(lastError && { error: lastError }) }
}

function requireReady() {
  const { state } = member.status()
  if (state === 'ready') return
  throw new Error(
    `this store is not a member that can read and write (${state}). If wyrd_status has an enrollmentCode, give ` +
    `it to the person who runs the workspace.${lastError ? ` Last sync: ${lastError}.` : ''}`)
}

// A control character takes six characters in JSON, so a message full of them
// would not fit in a result.
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g

function present({ id, channel, from, ts, body, replyTo, mentions, ackedBy, unread, mine }) {
  return {
    id, channel, from: from.name, fromKind: from.kind, time: new Date(ts).toISOString(),
    body: body.replace(CONTROL, '\ufffd'),
    ...(replyTo && { replyTo }), mentions, ackedBy, unread, mine,
  }
}

/** As many messages as fit in a result, from the start of `list`. */
function fit(list) {
  let size = 0
  const kept = []
  for (const m of list) {
    size += JSON.stringify(m).length
    if (kept.length && size > MAX_RESULT_CHARS) break
    kept.push(m)
  }
  return kept
}

function inbox({ channel, mentionsOnly, limit }) {
  requireReady()
  const found = member.messaging.unread({ channel, mentionsOnly, limit: limit + 1 }).map(present)
  const messages = fit(found.slice(0, limit))
  return { messages, more: found.length > messages.length, relay: relay() }
}

const REQUESTS = {
  status() {
    syncIfDue()
    const { problems, ...status } = member.status()
    const ready = status.state === 'ready'
    return {
      ...status,
      problems: problems.length,
      members: ready ? member.messaging.members().map(({ name, kind, role }) => ({ name, kind, role })) : [],
      channels: ready
        ? member.messaging.channels().map(({ lastTs, ...c }) => ({
            ...c, lastMessage: lastTs === null ? null : new Date(lastTs).toISOString(),
          }))
        : [],
      relay: relay(),
    }
  },
  send({ channel, body, replyTo, createChannel }, id) {
    syncIfDue()
    if (isCancelled(id)) return null
    requireReady()
    if (createChannel) member.messaging.createChannel(channel)
    const message = member.messaging.send({ channel, body, replyTo })
    return { id: message.id, sent: syncWrite(), relay: relay() }
  },
  inbox(filter) {
    syncIfDue()
    return inbox(filter)
  },
  read({ channel, limit, before }) {
    syncIfDue()
    requireReady()
    const found = member.messaging.messages({ channel, limit: limit + 1, before }).map(present)
    // Keep the newest; what is left out is older.
    const messages = fit(found.slice(-limit).reverse()).reverse()
    return { messages, more: found.length > messages.length, relay: relay() }
  },
  ack({ ids, tellOthers }) {
    requireReady()
    if (!tellOthers) {
      member.messaging.markRead(ids)
      return { acknowledged: ids.length, relay: relay() }
    }
    for (const id of ids) member.messaging.ack(id)
    return { acknowledged: ids.length, sent: syncWrite(), relay: relay() }
  },
}

function answer(id, make) {
  let reply
  try {
    reply = { id, result: make() }
  } catch (e) {
    reply = { id, error: e.message }
  }
  post(reply)
}

/**
 * Requests queue up behind a relay session. One that the client gave up on must
 * not write after all: it may have sent the message again.
 */
function isCancelled(id) {
  for (let m; (m = receiveMessageOnPort(cancelPort)); ) cancelled.add(m.message)
  return cancelled.has(id)
}

/** Answer a waiting request if there is something to say. */
function settle(id, look) {
  if (!waiting.has(id)) return
  let reply
  try {
    const result = look()
    if (!result.messages.length) return
    reply = { id, result }
  } catch (e) {
    reply = { id, error: e.message }
  }
  waiting.delete(id)
  post(reply)
}

/** Without an `id` it only tells how the last sync went. */
function post(reply) {
  parentPort.postMessage({ ...reply, relay: relay() })
}

function open() {
  if (member) return
  try {
    member = Member.open(workerData)
  } catch (e) {
    if (!/STORE_LOCKED/.test(e.message)) throw e
    throw new Error(
      `the store ${workerData.store} is in use by another process. Each running agent needs a store of its own; ` +
      'or stop the other one and try again.')
  }
}

parentPort.on('message', ({ id, op, args }) => {
  if (op === 'close') {
    clearTimeout(timer)
    member?.close()
    parentPort.close()
    return
  }
  if (op === 'cancelled') {
    waiting.delete(id)
    if (isCancelled(id)) cancelled.delete(id)
  } else if (op === 'inbox' && args.wait) {
    waitForMessage(id, args)
  } else {
    answer(id, () => {
      open()
      return isCancelled(id) ? null : REQUESTS[op](args, id)
    })
  }
  schedule()
})

/** Answered once there is a message, or not at all. */
function waitForMessage(id, filter) {
  waiting.set(id, filter)
  try {
    open()
  } catch (e) {
    settle(id, () => { throw e })
    return
  }
  // What is here already does not have to wait for the relay.
  if (member.status().state === 'ready') settle(id, () => inbox(filter))
  if (waiting.has(id)) syncIfDue()
  settle(id, () => inbox(filter))
}

// Join, or send what an earlier run could not.
try {
  open()
  schedule()
} catch {
  // Reported by the first request, which tries again.
}
