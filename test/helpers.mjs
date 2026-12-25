/** Stores of both engines and a loopback relay for the messaging tests. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

import * as wasm from 'wyrddb-wasm'
import { connectRelay } from 'wyrddb-wasm/relay.mjs'

import { Messaging, addMember, createWorkspace, enrollmentCode, repairAccess } from '../messaging.mjs'
import { relayBin } from './wyrd-checkout.mjs'

const { Database } = createRequire(import.meta.url)('wyrddb')
await wasm.default({
  module_or_path: fs.readFileSync(fileURLToPath(import.meta.resolve('wyrddb-wasm/wyrddb_wasm_bg.wasm'))),
})
export const { WyrdDb } = wasm

export const code = c => e => e.code === c

export async function startRelay(dir, port = 0) {
  const db = path.join(dir, 'relay.sqlite')
  const log = path.join(dir, 'relay.log')
  const fd = fs.openSync(log, 'w')
  // `Database.connectRelay` blocks this process, so nothing would drain a pipe.
  const proc = spawn(relayBin(), ['--path', db, '--bind', `127.0.0.1:${port}`], { stdio: ['ignore', fd, fd] })
  fs.closeSync(fd)
  let failed
  proc.once('error', e => (failed = e))
  for (let i = 0; i < 200 && proc.exitCode === null && !failed; i++) {
    const m = fs.readFileSync(log, 'utf8').match(/listening on ws:\/\/\S+:(\d+)/)
    if (m) return { proc, db, url: `ws://127.0.0.1:${m[1]}` }
    await new Promise(r => setTimeout(r, 50))
  }
  proc.kill()
  throw new Error(`relay did not start: ${failed ?? fs.readFileSync(log, 'utf8')}`)
}

/** Stores of either engine with one `sync(url, datastore?)`. */
export function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wyrd-messaging-'))
  const open = []
  let relay
  async function stopRelay() {
    if (!relay || relay.proc.exitCode !== null || relay.proc.signalCode !== null) return
    const exited = new Promise(r => relay.proc.once('exit', r))
    relay.proc.kill()
    await exited
  }
  t.after(async () => {
    for (const db of open) db.close?.()
    await stopRelay()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return {
    dir,
    /** Start the relay, or start it again on the port it had. */
    relay: async () => (relay = await startRelay(dir, relay && new URL(relay.url).port)),
    stopRelay,
    store(engine, auth = false) {
      if (engine === 'wasm') {
        const db = auth ? WyrdDb.initAuth() : new WyrdDb()
        return { db, sync: (url, datastore) => connectRelay(db, url, { datastore }) }
      }
      const db = Database.init(path.join(dir, `s${open.length}.sqlite`), { auth })
      open.push(db)
      return { db, sync: async (url, datastore) => db.connectRelay(url, datastore) }
    },
    restore(engine, seed, datastore) {
      if (engine === 'wasm') {
        const db = WyrdDb.fromSeed(seed, datastore)
        return { db, sync: (url, ds) => connectRelay(db, url, { datastore: ds }) }
      }
      const db = Database.fromSeed(path.join(dir, `r${open.length}.sqlite`), seed, datastore)
      open.push(db)
      return { db, sync: async (url, ds) => db.connectRelay(url, ds) }
    },
  }
}

/** Give every store the ops it lacks from the others, without a relay. */
export function exchange(...dbs) {
  const bundles = dbs.map(db => JSON.parse(db.exportJson()))
  const all = new Map(bundles.flatMap(b => b.ops.map(op => [op.id, op])))
  dbs.forEach((db, i) => {
    const held = new Set(bundles[i].ops.map(op => op.id))
    // The founder comes first, so a new store takes the workspace's id.
    db.importJson(JSON.stringify({ ...bundles[0], ops: [...all.values()].filter(op => !held.has(op.id)) }))
  })
}

/** A workspace of Node stores: the founder `ann` and `members`. */
export function workspace(s, members, options = {}) {
  const ann = s.store('node', true).db
  createWorkspace(ann, { name: 'ann' })
  const dbs = members.map(name => {
    const { db } = s.store('node')
    addMember(ann, enrollmentCode(db), { name, ...options[name] })
    return db
  })
  exchange(ann, ...dbs)
  return [ann, ...dbs]
}

export const bodies = list => list.map(m => m.body)
export const reasons = db => new Messaging(db).status().problems.map(p => p.reason)

/** Every store agrees on the members and can read what any of them writes now. */
export function assertConverged(dbs, names) {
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

/** Admins repair and everyone syncs until nobody writes; it must not go on. */
export function settle(all, admins) {
  for (let round = 0; ; round++) {
    exchange(...all)
    if (!admins.map(repairAccess).includes(true)) return
    assert.ok(round < 3, 'admins keep repairing')
  }
}

const WRITES = ['grant', 'revoke', 'shareGroupKey', 'rotateGroupKey', 'removeMember', 'createWith']
/** `db`, whose write number `n` (from 0) throws instead, as if the app died there. */
export const dying = (db, n) => new Proxy(db, {
  get: (_, key) => typeof db[key] !== 'function' ? db[key] : (...args) => {
    if (WRITES.includes(key) && n-- === 0) throw new Error('died')
    return db[key](...args)
  },
})
/** Run `f` on stores that die at write 0, 1, ... until it completes. */
export function atEveryWrite(make, f, check) {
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
