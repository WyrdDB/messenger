// A member's store in the browser, synced with a relay. No DOM.
import {
  Messaging, READY, createWorkspace, enrollmentCode, parseRecoveryKey, repairAccess,
} from '../messaging.mjs'

export const STORE_NAME = 'wyrd-messaging'

/** What the person has set up in this browser. */
export const FRESH = 'fresh'
export const JOINING = 'joining'
/** Waiting for the relay after `recover`. */
export const RESTORING = 'restoring'
/** The store is being replaced. It is the state for good if that failed: reload. */
export const OPENING = 'opening'
export { READY }

const POLL_MS = 5000
const STORE_AGAIN_MS = 3000
const WORKSPACE_ID = /^[0-9a-f]{64}$/

function coded(code, message) {
  return Object.assign(new Error(message), { code })
}

/** How many of the changes sent the relay said nothing about. */
function unconfirmed(summary) {
  if (!summary) return 0
  return summary.sent - summary.ackAccepted - summary.ackDuplicate - summary.ackRejected
}

/**
 * `change` events say that something to show has changed.
 *
 * `deps`: `WyrdDb`; `openDurable`, `relayAutoSync` and `checkRelayUrl` of wyrddb-wasm/js;
 * `storage`, a `localStorage`; and optionally `durable` and `relay`, more
 * options for those two, and `storeAgainMs`, when to retry a failed write.
 */
export class Client extends EventTarget {
  #deps
  #store
  #messaging
  #settings
  #sync = null
  #subscription = null
  #status = null
  #writes = 0
  #begun = 0
  #sent = 0
  #saving = Promise.resolve()
  #changes = 0
  #stored = 0 // of those changes
  #turn = Promise.resolve()
  #storeAgain

  /** Rejects with `code: 'STORE_LOCKED'` while another tab has the store. */
  static async open(deps) {
    const client = new Client(deps)
    client.#adopt(await client.#open())
    if (client.#settings.relay && client.state() !== FRESH) client.#start()
    return client
  }

  constructor(deps) {
    super()
    this.#deps = deps
    this.#settings = JSON.parse(deps.storage.getItem(`${STORE_NAME}:settings`) ?? '{}')
  }

  get messaging() {
    return this.#messaging
  }

  get db() {
    return this.#store.db
  }

  /** `held`, or `unavailable` where nothing stops a second tab. */
  get lock() {
    return this.#store.lock
  }

  get relay() {
    return this.#settings.relay ?? ''
  }

  /** Whether closing the page now would lose something that was written. */
  get unsaved() {
    return this.#changes > this.#stored
  }

  /** One of the states above, or the library's, such as `ready`. */
  state() {
    if (!this.#store) return OPENING
    const { state } = this.#messaging.status()
    if (state === READY) return READY
    if (this.#isUnfinished()) return FRESH
    // Set until it has been ready once, however much of it the relay has sent.
    if (this.#settings.waiting) return this.#settings.waiting
    if (!this.db.authEnabled()) return this.workspace() ? JOINING : FRESH
    return state
  }

  // The page was closed while a workspace was being founded.
  #isUnfinished() {
    return this.db.authEnabled() && !this.#settings.workspace && this.db.founderId() === this.db.principalId()
  }

  workspace() {
    return this.db.authEnabled() ? this.db.datastoreId() : (this.#settings.workspace ?? null)
  }

  enrollmentCode() {
    return enrollmentCode(this.db)
  }

  /** `{ text, ok }` for the person. */
  syncStatus() {
    const s = this.#status
    if (!s) return { text: 'not connected', ok: false }
    if (s.state === 'offline') return { text: 'offline', ok: false }
    if (s.state === 'error') {
      if (s.code === 'MEMBERSHIP_DENIED') {
        return this.db.authEnabled()
          ? { text: 'the relay refused this device; it may have been removed', ok: false }
          : { text: 'waiting to be added', ok: false }
      }
      return { text: `cannot sync: ${s.error}`, ok: false }
    }
    if (s.state !== 'synced') return { text: 'connecting', ok: false }
    if (s.summary?.ackRejected) return { text: `the relay refused ${s.summary.ackRejected} changes`, ok: false }
    if (unconfirmed(s.summary) > 0) return { text: 'the relay did not confirm all changes', ok: false }
    if (!this.db.authEnabled()) return { text: 'the relay does not have this workspace yet', ok: false }
    if (this.state() !== READY) return { text: 'the relay has not sent the whole workspace yet', ok: false }
    return this.#writes > this.#sent ? { text: 'sending', ok: true } : { text: 'up to date', ok: true }
  }

  async found({ name, channels, relay }) {
    this.#requireFresh()
    this.#checkRelay(relay)
    await this.#replace({ auth: true, reset: false }, db => createWorkspace(db, { name, channels }))
    this.#save({ workspace: this.db.datastoreId() })
    return this.connect(relay)
  }

  async join({ workspace, relay }) {
    this.#requireFresh()
    const id = workspace.trim().toLowerCase()
    if (!WORKSPACE_ID.test(id)) throw coded('INVALID_WORKSPACE', 'a workspace id has 64 characters, 0-9 and a-f')
    this.#checkRelay(relay)
    if (this.db.authEnabled()) await this.#replace({ reset: true })
    this.#save({ workspace: id, waiting: JOINING })
    return this.connect(relay)
  }

  /**
   * Give up joining or restoring. A store that has nothing of the workspace yet
   * keeps its identity, so its enrollment code stays valid; the founder's
   * identity is always removed.
   */
  async cancelJoin() {
    await this.#inTurn(async () => {
      const waiting = () => [JOINING, RESTORING].includes(this.state())
      if (!waiting()) return
      await this.#stop()
      if (!waiting()) return this.#start() // it came in just now
      if (this.state() === RESTORING || this.db.authEnabled()) await this.#replace({ reset: true })
      this.#save({ workspace: undefined, waiting: undefined })
      this.#changed()
    })
  }

  /** Replace the founder's lost device. */
  async recover({ key, relay }) {
    this.#requireFresh()
    this.#checkRelay(relay)
    const identity = parseRecoveryKey(key)
    // First, so that the page can go back if it is closed in between.
    this.#save({ workspace: identity.datastore, waiting: RESTORING })
    try {
      await this.#replace({ identity, reset: true })
    } catch (e) {
      this.#save({ workspace: undefined, waiting: undefined })
      throw e
    }
    return this.connect(relay)
  }

  /** Use a relay from now on, also after a reload. */
  async connect(relay) {
    this.#checkRelay(relay)
    this.#save({ relay: relay.trim() })
    await this.#inTurn(async () => {
      await this.#stop()
      this.#start()
    })
  }

  // One at a time, or a sync could be left running that nobody stops.
  #inTurn(action) {
    const done = this.#turn.then(action)
    this.#turn = done.catch(() => {})
    return done
  }

  /** Resolves once a sync that began after this call has ended. */
  async syncNow() {
    await this.#sync?.syncNow()
  }

  /** Resolves once everything written so far is stored on this device; rejects if it could not be. */
  async saved() {
    await null // a change starts to be stored right after it was made
    await this.#saving
  }

  async close() {
    await this.#inTurn(() => this.#stop())
    this.#release()
    await this.saved().catch(() => {})
    await this.#store?.journal.close()
  }

  #requireFresh() {
    const state = this.state()
    if (state === OPENING) throw coded('NOT_OPEN', 'the store is not open; reload this page if that does not change')
    if (state !== FRESH) throw coded('NOT_FRESH', 'this browser already has a workspace')
  }

  #checkRelay(relay) {
    this.#deps.checkRelayUrl(relay.trim())
  }

  #save(changes) {
    this.#settings = { ...this.#settings, ...changes }
    this.#deps.storage.setItem(`${STORE_NAME}:settings`, JSON.stringify(this.#settings))
  }

  #open(options) {
    return this.#deps.openDurable(this.#deps.WyrdDb, { name: STORE_NAME, ...this.#deps.durable, ...options })
  }

  /**
   * Swap the store, which holds nothing worth keeping, for another; `reset`
   * removes its identity too. If that fails there is a fresh one again.
   */
  async #replace({ reset, ...options }, prepare = () => {}) {
    const old = this.#store
    const before = old.db.principalId()
    this.#release()
    this.#store = null
    await this.saved().catch(() => {})
    if (reset) await old.journal.reset()
    await old.journal.close()
    old.db.free?.()
    let store
    try {
      store = await this.#open(options)
      prepare(store.db)
      await store.journal.persist(store.db)
    } catch (e) {
      if (store) {
        await store.journal.reset()
        await store.journal.close()
        store.db.free?.()
      }
      this.#adopt(await this.#open())
      throw e
    }
    this.#adopt(store)
    if (reset && !options.identity && this.db.principalId() === before) {
      throw coded('NOT_REMOVED', 'the browser did not remove the key; clear the data of this site to remove it')
    }
  }

  #adopt(store) {
    this.#store = store
    this.#stored = this.#changes
    const { db } = store
    this.#messaging = new Messaging(db, { readState: this.#readState(db.principalId()) })
    // Deferred: the store cannot be used during its own event.
    this.#subscription = db.onChange(event => {
      if (event?.kind === 'op') this.#writes += 1
      this.#changes += 1
      queueMicrotask(() => {
        if (this.#store !== store) return
        this.#persist()
        this.#changed()
      })
    })
    this.#changed()
  }

  #persist() {
    const { db, journal } = this.#store
    this.#saving = this.#saving.catch(() => {}).then(async () => {
      const covered = this.#changes
      await journal.persist(db)
      this.#stored = Math.max(this.#stored, covered)
    })
    this.#saving.catch(e => {
      this.#failed(e)
      clearTimeout(this.#storeAgain)
      if (this.#subscription === null) return
      this.#storeAgain = setTimeout(() => this.unsaved && this.#persist(), this.#deps.storeAgainMs ?? STORE_AGAIN_MS)
    })
  }

  #release() {
    clearTimeout(this.#storeAgain)
    if (!this.#store || this.#subscription === null) return
    this.db.offChange(this.#subscription)
    this.#subscription = null
  }

  #readState(principal) {
    const { storage } = this.#deps
    const key = `${STORE_NAME}:read:${principal}`
    return {
      load: () => JSON.parse(storage.getItem(key) ?? '[]'),
      save: ids => storage.setItem(key, JSON.stringify(ids)),
    }
  }

  #start() {
    this.#status = null
    this.#sync = this.#deps.relayAutoSync(this.db, this.#store.journal, this.#settings.relay, {
      intervalMs: POLL_MS,
      ...this.#deps.relay,
      datastore: this.workspace(),
      onStatus: status => this.#onStatus(status),
    })
    this.#changed()
  }

  async #stop() {
    const sync = this.#sync
    this.#sync = null
    this.#status = null
    await sync?.stop()
  }

  #onStatus(status) {
    // A session sends what was there when it began.
    if (status.state === 'syncing') this.#begun = this.#writes
    if (status.state === 'synced') {
      if (unconfirmed(status.summary) <= 0) this.#sent = this.#begun
      try {
        const { me } = this.#messaging.status()
        if (me && me.role !== 'member') repairAccess(this.db)
      } catch (e) {
        this.#failed(e)
      }
    }
    // It connects every few seconds: that is no news while things go well.
    const quiet = ['connecting', 'syncing'].includes(status.state) && this.#status
    if (!quiet) this.#status = status
    this.#changed()
  }

  #changed() {
    // At once: `cancelJoin` must not remove a workspace that was in use.
    if (this.#settings.waiting && this.state() === READY) this.#save({ waiting: undefined })
    this.dispatchEvent(new Event('change'))
  }

  #failed(error) {
    this.dispatchEvent(Object.assign(new Event('failed'), { error }))
  }
}
