// An agent's place in a workspace: its store, kept in sync with the relay in
// the background, and what the tools of server.mjs do with it.
import { repairAccess } from '../messaging.mjs'
import { Member, REFUSED } from '../member.mjs'

/** How long a call waits for a connection that has just been started. */
const CONNECT_MS = 3000
/** How long a write waits for the relay to confirm it. */
const CONFIRM_MS = 5000
/** Calls do not make it connect again more often than this. */
const RECONNECT_MS = 1000
/** About 25,000 characters is what clients pass on to a model in one result. */
const MAX_RESULT_CHARS = 24_000
const MAX_MEMBERS_CHARS = 8_000
const MAX_CHANNELS_CHARS = 14_000

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export class Agent {
  #options
  #member = null
  #connection = null
  #connectedAt = 0
  /** `connecting`, `synced` or `error`. */
  #state = 'connecting'
  #error = null
  /** The relay answered, but did not confirm something that was written here. */
  #unconfirmed = false
  #lastSync = null
  #waiting = new Set() // functions to call when something may have arrived
  #closed = false

  /** `options` as for `Member.open`. */
  constructor(options) {
    this.#options = options
  }

  /** Open the store and connect. Every call does it too if it has not worked yet. */
  open() {
    if (this.#closed) throw new Error('this server is closing')
    if (this.#member) return
    let member
    try {
      member = Member.open(this.#options)
    } catch (e) {
      if (!/STORE_LOCKED/.test(e.message)) throw e
      throw new Error(
        `the store ${this.#options.store} is in use by another process. Each running agent needs a store of its own; ` +
        'or stop the other one and try again.')
    }
    try {
      member.db.subscribe(event => this.#onEvent(typeof event === 'string' ? JSON.parse(event) : event))
      this.#connection = member.connect()
    } catch (e) {
      member.close()
      throw e
    }
    this.#member = member
    this.#connectedAt = Date.now()
  }

  close() {
    this.#closed = true
    this.#member?.close()
    this.#member = null
    this.#wake()
  }

  async status(signal) {
    await this.#connected(signal)
    const { problems, late: _, ...status } = this.#member.status()
    const ready = status.state === 'ready'
    const { messaging } = this.#member
    const allMembers = ready ? messaging.members().map(({ name, kind, role }) => ({ name, kind, role })) : []
    const allChannels = ready
      ? messaging.channels().map(({ lastTs, ...c }) => ({
          ...c, lastMessage: lastTs === null ? null : new Date(lastTs).toISOString(),
        }))
      : []
    const members = fit(allMembers, MAX_MEMBERS_CHARS)
    // If they do not all fit, those with something to read come first.
    const byUnread = [...allChannels].sort((a, b) => (b.unread > 0) - (a.unread > 0))
    const kept = new Set(fit(byUnread, MAX_CHANNELS_CHARS))
    const channels = allChannels.filter(c => kept.has(c))
    return {
      ...status,
      problems: problems.length,
      members,
      channels,
      ...(members.length < allMembers.length && { moreMembers: allMembers.length - members.length }),
      ...(channels.length < allChannels.length && { moreChannels: allChannels.length - channels.length }),
      relay: this.#relay(),
    }
  }

  /** Unread messages. If there are none it waits up to `waitMs` for one. */
  async inbox({ waitMs, ...filter }, signal) {
    signal.throwIfAborted()
    const until = Date.now() + waitMs
    this.#connect()
    // A wait hears of the relay by itself, and what is here already need not
    // wait for it.
    if (!waitMs || !this.#isReady()) await this.#connected(signal, waitMs || CONNECT_MS)
    for (;;) {
      signal.throwIfAborted()
      const found = this.#unread(filter)
      const left = until - Date.now()
      if (found.messages.length || left <= 0) return found
      await this.#somethingNew(left, signal)
      this.#requireOpen()
    }
  }

  async read({ channel, limit, before }, signal) {
    await this.#connected(signal)
    this.#requireReady()
    const found = this.#member.messaging.messages({ channel, limit: limit + 1, before }).map(present)
    // Keep the newest; what is left out is older.
    const messages = fit(found.slice(-limit).reverse()).reverse()
    return { messages, more: found.length > messages.length, relay: this.#relay() }
  }

  async send({ channel, body, replyTo, createChannel }, signal) {
    await this.#connected(signal)
    // The client may send it again after it gave up on this call.
    signal.throwIfAborted()
    this.#requireReady()
    const { messaging } = this.#member
    if (createChannel) messaging.createChannel(channel)
    const { id } = messaging.send({ channel, body, replyTo })
    return { id, sent: await this.#confirmed(signal), relay: this.#relay() }
  }

  async ack({ ids, tellOthers }, signal) {
    await this.#connected(signal)
    signal.throwIfAborted()
    this.#requireReady()
    const { messaging } = this.#member
    if (!tellOthers) {
      messaging.markRead(ids)
      return { acknowledged: ids.length, relay: this.#relay() }
    }
    for (const id of ids) messaging.ack(id)
    return { acknowledged: ids.length, sent: await this.#confirmed(signal), relay: this.#relay() }
  }

  #isReady() {
    return this.#member.status().state === 'ready'
  }

  #requireReady() {
    const { state } = this.#member.status()
    if (state === 'ready') return
    if (state === REFUSED) {
      throw new Error('the relay does not let this member in any more; it was probably removed from the workspace. ' +
        'Ask the person who runs the workspace.')
    }
    throw new Error(
      `this store is not a member that can read and write (${state}). If wyrd_status has an enrollmentCode, give ` +
      `it to the person who runs the workspace.${this.#error ? ` Last sync: ${this.#error}.` : ''}`)
  }

  #unread({ channel, mentionsOnly, limit }) {
    this.#requireReady()
    const found = this.#member.messaging.unread({ channel, mentionsOnly, limit: limit + 1 }).map(present)
    const messages = fit(found.slice(0, limit))
    return { messages, more: found.length > messages.length, relay: this.#relay() }
  }

  #relay() {
    const reached = this.#state === 'synced'
    const unsent = !this.#member.db.relayUpToDate(this.#connection)
    const error = reached
      ? unsent && this.#unconfirmed && 'the relay did not confirm something that was written here, and may have refused it'
      : this.#error ?? 'the relay is not answering, so unread messages may be missing'
    return { reached, unsent, lastSync: this.#lastSync, ...(error && { error }) }
  }

  /**
   * Open the store. A connection that failed is tried again at once, not when
   * its own wait is over, and so is one on which the relay does not say that
   * this member was added.
   */
  #connect() {
    this.open()
    const stale = this.#state === 'error' || (this.#state === 'synced' && !this.#isReady())
    if (stale && Date.now() - this.#connectedAt >= RECONNECT_MS) {
      this.#member.db.disconnect(this.#connection)
      this.#state = 'connecting'
      this.#unconfirmed = false
      this.#connectedAt = Date.now()
      this.#connection = this.#member.connect()
    }
  }

  /** The same, and give it a moment, `ms` at most. Throws if `signal` was or is aborted. */
  async #connected(signal, ms = CONNECT_MS) {
    signal.throwIfAborted()
    this.#connect()
    // Fixed now: other calls may connect again meanwhile.
    const until = Math.min(this.#connectedAt + CONNECT_MS, Date.now() + ms)
    while (this.#state === 'connecting' && Date.now() < until) {
      await sleep(10)
      signal.throwIfAborted()
      this.#requireOpen()
    }
  }

  /** Whether the relay has everything that was written here. */
  async #confirmed(signal) {
    const until = Date.now() + CONFIRM_MS
    while (!this.#member.db.relayUpToDate(this.#connection)) {
      if (this.#state !== 'synced' || this.#unconfirmed || signal.aborted || Date.now() >= until) return false
      await sleep(10)
      this.#requireOpen()
    }
    return true
  }

  #requireOpen() {
    if (!this.#member) throw new Error('this server is closing')
  }

  #somethingNew(ms, signal) {
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer)
        this.#waiting.delete(done)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.#waiting.add(done)
      signal.addEventListener('abort', done)
    })
  }

  #onEvent(event) {
    // Another connection of this store, such as one that was just replaced.
    if (!this.#member || event.connection !== this.#connection) return
    // `connecting`, when it tries again by itself, leaves the last error known.
    if (event.kind === 'relay-status' && event.state !== 'connecting') {
      this.#state = event.state
      this.#error = null
      const refused = event.code === 'MEMBERSHIP_DENIED'
      if (refused || event.state === 'synced') this.#member.refused = refused
      if (event.state === 'error') {
        this.#error = refused ? this.#member.denied() : event.error
      }
    }
    // Each session offers everything again, and tells of it before `synced`.
    if (event.kind === 'relay-status' && event.state !== 'synced') this.#unconfirmed = false
    if (event.kind === 'relay' && event.sent > event.ackAccepted + event.ackDuplicate) this.#unconfirmed = true
    if (this.#member.db.relayUpToDate(this.#connection)) this.#unconfirmed = false
    if (this.#state === 'synced') this.#lastSync = new Date().toISOString()
    if (event.applied || event.state === 'synced') this.#repair()
    this.#wake()
  }

  #wake() {
    for (const wake of [...this.#waiting]) wake()
  }

  /** An admin's device finishes what other admins began. */
  #repair() {
    try {
      const { me } = this.#member.messaging.status()
      if (me && me.role !== 'member') repairAccess(this.#member.db)
    } catch (e) {
      console.error(e)
    }
  }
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

/** As many items as fit in a result, from the start of `list`. */
function fit(list, max = MAX_RESULT_CHARS) {
  let size = 0
  const kept = []
  for (const m of list) {
    size += JSON.stringify(m).length
    if (kept.length && size > max) break
    kept.push(m)
  }
  return kept
}
