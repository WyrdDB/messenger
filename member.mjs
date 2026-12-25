// A member's store on this device, synced with a relay. Node only.
import fs from 'node:fs'
import { createRequire } from 'node:module'

import {
  AWAITING_MEMBERSHIP, Messaging, NOT_JOINED, READY, createWorkspace, enrollmentCode, parseRecoveryKey, repairAccess,
} from './messaging.mjs'
import { fileReadState } from './read-state-file.mjs'

const { Database } = createRequire(import.meta.url)('wyrddb')

const WORKSPACE_ID = /^[0-9a-f]{64}$/

/**
 * State of a member whom the relay does not let in any more. They were most
 * likely removed: the relay does not pass that on to them.
 */
export const REFUSED = 'refused-by-relay'

export class Member {
  /** Whether the relay last refused this store. `sync` sets it; after `connect` the caller does. */
  refused = false

  /** `relay` is a `ws://` or `wss://` url; `ca` is a PEM file to trust for it. */
  constructor(db, { store, relay, workspace, ca }) {
    this.db = db
    this.relay = relay
    this.workspace = workspace
    this.caPem = ca ? fs.readFileSync(ca, 'utf8') : undefined
    this.messaging = new Messaging(db, { readState: fileReadState(`${store}.read.json`) })
  }

  /** Open a store. With `workspace` (its id), one that does not exist is created to join it. */
  static open(options) {
    const { store, workspace } = options
    if (workspace != null && !WORKSPACE_ID.test(workspace)) {
      throw new Error('the workspace id must be the 64 hex digits that the founder gave you')
    }
    // `Database.open` would leave an empty file behind.
    const exists = fs.existsSync(store)
    if (!exists && !workspace) throw new Error(`there is no store at ${store}; give a workspace id to create one`)
    return Member.#with(exists ? Database.open(store) : Database.init(store), options, db => {
      if (workspace && db.authEnabled() && db.datastoreId() !== workspace) {
        throw new Error(`the store at ${store} belongs to another workspace`)
      }
    })
  }

  /** Found a workspace in a new store. */
  static create(options, { name, channels }) {
    refuseExisting(options.store)
    return Member.#with(Database.init(options.store, { auth: true }), options, db =>
      createWorkspace(db, { name, channels }))
  }

  /** Replace the founder's lost device. The first `sync` fetches the workspace. */
  static recover(options, recoveryKeyText) {
    const { seed, datastore } = parseRecoveryKey(recoveryKeyText)
    refuseExisting(options.store)
    return Member.#with(Database.fromSeed(options.store, seed, datastore), { ...options, workspace: datastore })
  }

  static #with(db, options, prepare = () => {}) {
    try {
      prepare(db)
      return new Member(db, options)
    } catch (e) {
      db.close()
      throw e
    }
  }

  /** One relay session; blocks this thread. An admin's device also finishes what other admins began. */
  sync() {
    this.#session()
    const { me } = this.messaging.status()
    if (me && me.role !== 'member' && repairAccess(this.db)) this.#session()
  }

  /**
   * Stay connected to the relay from a background thread. Returns an id for
   * `db.disconnect` and `db.relayUpToDate`; `db.subscribe` tells how it goes.
   */
  connect() {
    this.#requireRelay()
    return this.db.relayAutoSync(this.relay, { datastore: this.workspace, caPem: this.caPem })
  }

  /** Why the relay does not let this store in. */
  denied() {
    return this.db.authEnabled()
      ? 'the relay refused this member; it may have been removed'
      : 'the founder or an admin has not added this member yet'
  }

  #requireRelay() {
    if (!this.relay) throw new Error('no relay url was given')
    if (!this.db.authEnabled() && !this.workspace) throw new Error('a workspace id is needed to join')
  }

  #session() {
    this.#requireRelay()
    let result
    try {
      result = this.db.connectRelay(this.relay, this.workspace, { caPem: this.caPem })
    } catch (e) {
      if (!/MEMBERSHIP_DENIED/.test(e.message)) throw e
      this.refused = true
      throw new Error(this.denied())
    }
    this.refused = false
    if (result.ackRejected) throw new Error(`the relay refused ${result.ackRejected} records`)
    const unconfirmed = result.sent - result.ackAccepted - result.ackDuplicate
    if (unconfirmed > 0) throw new Error(`the relay did not confirm ${unconfirmed} records`)
  }

  /** The library's `status()`, also `REFUSED`, with the code to give the founder for as long as it is needed. */
  status() {
    const status = this.messaging.status()
    if (this.refused && status.state === READY) status.state = REFUSED
    const code = [NOT_JOINED, AWAITING_MEMBERSHIP].includes(status.state) && enrollmentCode(this.db)
    return {
      ...status,
      workspace: this.db.authEnabled() ? this.db.datastoreId() : (this.workspace ?? null),
      ...(code && { enrollmentCode: code }),
    }
  }

  close() {
    this.db.close()
  }
}

function refuseExisting(store) {
  if (fs.existsSync(store)) throw new Error(`${store} exists already`)
}
