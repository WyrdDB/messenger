// Channels, messages, unread state and acks over a wyrddb store.
//
// Runs on the Node `Database` and the browser `WyrdDb`: both expose the calls
// used here. No DOM, no file access and no sync; the caller syncs the store
// (`connectRelay`, `relayAutoSync`) and then reads again.
//
// A workspace is one AUTH datastore. Every member reads every channel.
//
// Storage: every record is a node labeled `Record` with one encrypted LWW
// property, `envelope`, holding JSON `{ v: 1, t, ... }`. A record is written
// once, in one op, so a peer never sees half of one, and the relay sees
// neither its content nor its type. Types:
//
//   dir   { members: [{ name, kind, principal, publicKey }], channels }
//   chan  { name }
//   msg   { channel, body, replyTo? }
//   ack   { msg }
//
// Trust: records come from `authoredNodes`, which returns what the creator
// signed. The sender of a message is its signer, looked up in the member
// list; no record states its own sender. The member list is every `dir` record
// signed by the founder or a current admin, merged. Those under the newest key
// list everybody, because a member without history cannot open older ones.
//
// Keys: a member added without history gets a new group key that everyone
// else gets too, and never an older one. A member added with history gets all
// of them. So what a store can open is decided by the keys it was given.

export const RECORD_LABEL = 'Record'
export const MAX_BODY_BYTES = 8192
const MAX_ENVELOPE_BYTES = 65536
// Any member can create channels, and `dir` must stay under the limit above.
const MAX_DIRECTORY_CHANNELS = 200
const MEMBERS_PER_RECORD = 100

const LWW_TEXT = { crdt: 0, type: 4, nullable: true, encrypted: true }
export const SCHEMA = JSON.stringify({
  v: 1,
  nodes: { [RECORD_LABEL]: { props: { envelope: LWW_TEXT } } },
  edges: {},
})
/** What `applySchema(SCHEMA)` returns as `schemaId`. */
export const SCHEMA_ID = '46c5980c69b19a7a6dcbd2b33bec31c185450ee0886070095cedcead646130a6'

/** `status().state`: this store may read and write. */
export const READY = 'ready'
/** Not an AUTH datastore: nothing joined or founded yet. */
export const NOT_JOINED = 'not-joined'
/** An AUTH datastore that is not a messaging workspace (or not synced yet). */
export const NOT_A_WORKSPACE = 'not-a-workspace'
/** The founder has not added this store, or that has not synced yet. */
export const AWAITING_MEMBERSHIP = 'awaiting-membership'

export const KINDS = ['human', 'agent']

const NAME = /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/
const HEX64 = /^[0-9a-f]{64}$/
const MENTION = /(?:^|[^a-z0-9._@-])@([a-z0-9][a-z0-9._-]*)/g
const CODE_PREFIX = 'wyrd-member-1'
const RECOVERY_PREFIX = 'wyrd-recovery-1'

const utf8 = new TextEncoder()
const byteLength = s => utf8.encode(s).length
// `RegExp.test` converts its argument, which runs code of a crafted object.
const isName = v => typeof v === 'string' && NAME.test(v)
const isHex64 = v => typeof v === 'string' && HEX64.test(v)

function coded(code, message) {
  const e = new Error(`${code}: ${message}`)
  e.code = code
  return e
}

function parseName(text, code, what) {
  const name = String(text ?? '').trim().toLowerCase()
  if (!isName(name)) {
    throw coded(code, `${what} must be 1 to 63 of a-z 0-9 . _ - and start and end with a letter or digit`)
  }
  return name
}

/** Normalize a channel name: trimmed, lowercase, without a leading `#`. */
export function parseChannel(text) {
  return parseName(String(text ?? '').trim().replace(/^#/, ''), 'INVALID_CHANNEL', 'a channel name')
}

function parseMember({ name, kind = 'human' } = {}) {
  if (!KINDS.includes(kind)) throw coded('INVALID_KIND', `kind must be one of ${KINDS.join(', ')}`)
  return { name: parseName(name, 'INVALID_NAME', 'a member name'), kind }
}

// --- Enrollment -------------------------------------------------------------

/**
 * What a new member's store shows the founder: its principal id and public
 * key. Not secret, but send it over a channel you trust, because the founder
 * adds whoever's code this is.
 */
export function enrollmentCode(db) {
  const text = `${CODE_PREFIX}:${db.principalId()}:${db.publicKey()}`
  return `${text}:${checksum(text)}`
}

export function parseEnrollmentCode(text) {
  const [prefix, principal, publicKey, check, ...rest] = compact(text).split(':')
  if (
    prefix !== CODE_PREFIX || !isHex64(principal) || !isHex64(publicKey) || rest.length ||
    check !== checksum(`${prefix}:${principal}:${publicKey}`)
  ) {
    throw coded('INVALID_CODE', `this is not a complete enrollment code (${CODE_PREFIX}:...); check it for typing errors`)
  }
  return { principal, publicKey }
}

function requireFounder(db) {
  if (!db.authEnabled()) throw coded('AUTH_REQUIRED', 'a workspace needs an AUTH datastore')
  if (db.founderId() !== db.principalId()) {
    throw coded('NOT_FOUNDER', 'only the store that founded the workspace can do this')
  }
}

// A store that has seen `b` signs only later times than that.
const isAfter = (a, b) => a.ts > b.ts || (a.ts === b.ts && a.logical > b.logical)

/**
 * The founder's admin grants that count now, as principal id -> the oldest, and
 * when the first of them expires.
 */
function currentAdmins(grants) {
  const now = Date.now()
  const admins = new Map()
  let until = Infinity
  for (const g of grants) {
    if (g.revoked || (g.expiresAt != null && g.expiresAt <= now)) continue
    if (g.expiresAt != null) until = Math.min(until, g.expiresAt)
    if (!admins.has(g.subject)) admins.set(g.subject, g)
  }
  return { admins, until }
}

/** The view of the founder or an admin, which may change the member list. */
function adminIndex(db) {
  if (!db.authEnabled()) throw coded('AUTH_REQUIRED', 'a workspace needs an AUTH datastore')
  const me = db.principalId()
  const index = readIndex(db)
  if (me !== index.founder && !index.admins.has(me)) {
    throw coded('NOT_ADMIN', 'only the founder and admins can do this')
  }
  if (!index.members.has(me)) throw coded('NOT_READY', 'create the workspace, or sync it, first')
  return index
}

/**
 * Make an AUTH datastore that this store founded (`Database.init(path,
 * { auth: true })`, `openDurable(WyrdDb, { auth: true })`) a workspace with
 * one member and the channels `channels`. Safe to run again if it was
 * interrupted before it finished.
 */
export function createWorkspace(db, { name, kind, channels = ['general'] } = {}) {
  requireFounder(db)
  const member = parseMember({ name, kind })
  const names = [...new Set(channels.map(parseChannel))]
  const schema = db.schemaId() ?? db.applySchema(SCHEMA).schemaId
  if (schema !== SCHEMA_ID) throw coded('WRONG_SCHEMA', 'this datastore already has another schema')
  if (readIndex(db).members.size) throw coded('WORKSPACE_EXISTS', 'this datastore is already a workspace')
  const self = { principal: db.principalId(), publicKey: db.publicKey() }
  // The store publishes the workspace key, wrapped for itself, with this write.
  writeRecord(db, { t: 'dir', members: [{ ...member, ...self }], channels: names })
}

/**
 * Founder and admins: admit the store whose `enrollmentCode` this is.
 *
 * `history: false` (the default) changes the workspace key, so the new member
 * can open only what is written after that. `history: true` gives them every
 * key so far, and cannot be taken back. `admin: true` (founder only) also lets
 * them add members.
 *
 * If it is interrupted, run it again. If that says `MEMBER_EXISTS`, the first
 * call got far enough for `repairAccess` to finish it, with the options it had
 * (but an admin may still need `setAdmin`).
 */
export function addMember(db, code, { name, kind, history = false, admin = false } = {}) {
  if (typeof history !== 'boolean' || typeof admin !== 'boolean') {
    throw coded('INVALID_OPTION', 'history and admin must be true or false')
  }
  if (admin) requireFounder(db)
  const index = adminIndex(db)
  const member = { ...parseMember({ name, kind }), ...parseEnrollmentCode(code), history }
  const { principal } = member
  if (!canReceive(db, member)) throw coded('INVALID_CODE', 'the two halves of this enrollment code do not belong together')
  if (index.members.has(principal)) throw coded('MEMBER_EXISTS', 'this store is already a member')
  if ([...index.members.values()].some(m => m.name === member.name || m.given === member.name)) {
    throw coded('NAME_TAKEN', `there is already a member named ${member.name}`)
  }
  const keys = db.groupKeys()
  if (history && keys.some(k => !k.held)) {
    throw coded('HISTORY_INCOMPLETE', 'this store cannot open all of the history itself, so it cannot share it')
  }
  if (!history && keys.some(k => k.recipients.includes(principal))) {
    throw coded('HAS_OLDER_KEY', 'this store was already given a key to older messages; add it with history, or enroll a new store')
  }
  const members = [...index.members.values(), { ...member, given: member.name }]
  const lasting = db.grants().some(g =>
    g.subject === principal && !g.revoked && g.expiresAt == null &&
    ['write', 'read', 'sync'].every(scope => g.scopes.includes(scope)))
  if (!lasting) db.grant(principal)
  // This settles who is added and how, before they get any key or right.
  writeRecord(db, { t: 'dir', members: [entry(member)], channels: [] })
  shareHistory(db, members)
  if (!history) db.rotateGroupKey(readers(db, members).map(recipient))
  writeDirectory(db, members, index)
  if (admin) db.grant(principal, { scopes: ['admin'] })
  return { name: member.name, kind: member.kind, principal, role: admin ? 'admin' : 'member' }
}

/**
 * Founder only: let the member `name` add members, or stop them. A removed
 * admin stays a member.
 */
export function setAdmin(db, name, admin) {
  requireFounder(db)
  if (typeof admin !== 'boolean') throw coded('INVALID_OPTION', 'admin must be true or false')
  const index = adminIndex(db)
  const wanted = parseName(name, 'INVALID_NAME', 'a member name')
  const member = [...index.members.values()].find(m => m.name === wanted)
  if (!member) throw coded('UNKNOWN_MEMBER', `there is no member named ${wanted}`)
  if (member.principal === index.founder) throw coded('IS_FOUNDER', 'the founder always is an admin')
  if (admin === index.admins.has(member.principal)) return
  if (admin) {
    db.grant(member.principal, { scopes: ['admin'] })
    return
  }
  // The member lists this admin signed stop counting, so sign it again first.
  writeDirectory(db, [...index.members.values()], index)
  for (const g of db.grants()) {
    if (g.subject === member.principal && g.scopes.includes('admin') && !g.revoked) db.revoke(g.id)
  }
}

/**
 * Founder and admins: finish an interrupted `addMember`, and what admins who
 * worked at the same time could not know of each other, so that every member
 * has the newest key and the whole member list. Run it after each sync on an
 * admin's store. Returns whether it wrote anything; mostly there is nothing
 * to do.
 */
export function repairAccess(db) {
  const index = adminIndex(db)
  const members = [...index.members.values()]
  const able = readers(db, members)
  let changeKey = shareHistory(db, members)
  const newest = db.groupKeys().filter(k => k.held).at(-1)
  if (!newest || !able.every(m => newest.recipients.includes(m.principal))) changeKey = true
  // A member may be unable to open older lists, so what is under the newest
  // key has to name everybody. For the founder, only what they signed: that
  // goes before anything else, so it settles the list for every member.
  const me = db.principalId()
  const seen = mergeMembers(
    index.directories.filter(d => d.keyId === newest?.keyId && (me !== index.founder || d.author === me)),
    index.founder,
  )
  const text = m => m && JSON.stringify(entry(m))
  const listed = members.every(m => text(seen.get(m.principal)) === text(m))
  if (!changeKey && listed) return false
  // A new key, not the newest: a member without history must not get a key
  // that was in use before they were added. Also when this store writes under
  // another key than the newest, as the list would then not count.
  if (changeKey || !newest.current) db.rotateGroupKey(able.map(recipient))
  writeDirectory(db, members, index)
  return true
}

const recipient = ({ principal, publicKey }) => ({ principal, publicKey })

/** A member as a `dir` record states it: with the name given, not the one shown. */
const entry = ({ name, given = name, kind, principal, publicKey, history }) => ({
  name: given, kind, principal, publicKey, ...(history && { history }),
})

/** Whether a key can be wrapped for this member. One that fails would stop every key change. */
function canReceive(db, { principal, publicKey }) {
  try {
    return db.principalOf(publicKey) === principal
  } catch {
    return false
  }
}

/** The members that may be given a key: a record for anyone else is refused. */
function readers(db, members) {
  const founder = db.founderId()
  const granted = new Set(db.grants().filter(g => !g.revoked && g.scopes.includes('read')).map(g => g.subject))
  return members.filter(m => (m.principal === founder || granted.has(m.principal)) && canReceive(db, m))
}

/** Give members with history the keys they lack. The current key goes last, because a store encrypts with the last one it gets. */
function shareHistory(db, members) {
  const withHistory = readers(db, members).filter(m => m.history)
  if (!withHistory.length) return false
  let shared = false
  const keys = db.groupKeys().filter(k => k.held)
  for (const key of [...keys.filter(k => !k.current), ...keys.filter(k => k.current)]) {
    const missing = withHistory.filter(m => !key.recipients.includes(m.principal))
    if (!missing.length) continue
    db.shareGroupKey(missing.map(recipient), { keyId: key.keyId })
    shared = true
  }
  return shared
}

/** The whole member list, in as many records as it needs. Readers merge them. */
function writeDirectory(db, members, index) {
  let channels = [...index.channels.keys()].slice(0, MAX_DIRECTORY_CHANNELS)
  for (let at = 0; at < members.length; at += MEMBERS_PER_RECORD) {
    writeRecord(db, { t: 'dir', members: members.slice(at, at + MEMBERS_PER_RECORD).map(entry), channels })
    channels = []
  }
}

// --- Recovery ---------------------------------------------------------------

const compact = text => String(text ?? '').replace(/\s+/g, '').toLowerCase()

/** CRC-32, to catch a mistyped or cut off code. */
function checksum(text) {
  let crc = ~0
  for (const byte of utf8.encode(text)) {
    crc ^= byte
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return (~crc >>> 0).toString(16).padStart(8, '0')
}

/**
 * Founder only: the founder's identity as text, to replace this store if it
 * is lost. Whoever has it controls the workspace and can read all of it, and
 * it cannot be revoked. Show it only when asked, and never log it.
 */
export function recoveryKey(db) {
  requireFounder(db)
  const text = `${RECOVERY_PREFIX}:${db.datastoreId()}:${db.seedHex()}`
  return `${text}:${checksum(text)}`
}

/**
 * `{ seed, datastore }` of a recovery key. Create the new store from it with
 * `Database.fromSeed(path, seed, datastore)` or `openDurable(WyrdDb,
 * { identity: { seed, datastore } })`, and sync it with `datastore` before
 * anything else. The old store must not be used again: two stores that write
 * with one identity can sign conflicting ops, and every store then drops both.
 */
export function parseRecoveryKey(text) {
  const [prefix, datastore, seed, check, ...rest] = compact(text).split(':')
  if (
    prefix !== RECOVERY_PREFIX || !isHex64(datastore) || !isHex64(seed) || rest.length ||
    check !== checksum(`${prefix}:${datastore}:${seed}`)
  ) {
    throw coded('INVALID_RECOVERY_KEY', 'this is not a complete recovery key; check it for typing errors')
  }
  return { seed, datastore }
}

// --- Records ----------------------------------------------------------------

function encodeRecord(record) {
  const envelope = JSON.stringify({ v: 1, ...record })
  if (byteLength(envelope) > MAX_ENVELOPE_BYTES) {
    throw coded('TOO_LARGE', `a record is limited to ${MAX_ENVELOPE_BYTES} bytes`)
  }
  return envelope
}

function writeRecord(db, record) {
  return db.createWith(RECORD_LABEL, { envelope: encodeRecord(record) })
}

function parseDirectory(e) {
  if (!Array.isArray(e.members) || !Array.isArray(e.channels) || !e.channels.every(isName)) return null
  const ok = m =>
    isName(m?.name) && KINDS.includes(m.kind) && isHex64(m.principal) && isHex64(m.publicKey)
  return e.members.every(ok) ? e : null
}

/**
 * One member list out of the `dir` records that count, as a map by principal.
 * For each member the newest entry the founder signed counts, or else the
 * newest an admin signed, so that an admin cannot change what the founder
 * said. Two admins can give one name to two members at the same time; both are
 * then shown with part of their id added, so nobody is taken for the other.
 * This depends on nothing but the entries, and so is the same on every store.
 */
function mergeMembers(directories, founder) {
  const entries = new Map()
  const own = directories.filter(d => d.author === founder)
  for (const { e } of [...directories.filter(d => d.author !== founder), ...own]) {
    for (const m of e.members) entries.set(m.principal, m)
  }
  const sorted = [...entries.values()].sort((a, b) => (a.principal < b.principal ? -1 : 1))
  const count = new Map()
  for (const { name } of sorted) count.set(name, (count.get(name) ?? 0) + 1)
  const taken = new Set(count.keys())
  const members = new Map()
  for (const { name: given, kind, principal, publicKey, history } of sorted) {
    let name = given
    for (let n = 4; count.get(given) > 1 && taken.has(name); n += 4) {
      name = `${given.slice(0, 62 - n)}-${principal.slice(0, n)}`
    }
    taken.add(name)
    members.set(principal, { name, given, kind, principal, publicKey, history: history === true })
  }
  return members
}

function mentionsIn(body, names) {
  const found = new Set()
  for (const [, raw] of body.toLowerCase().matchAll(MENTION)) {
    // `@bob.` at the end of a sentence means bob.
    const name = raw.replace(/[._-]+$/, '')
    if (names.has(name)) found.add(name)
  }
  return [...found]
}

/** Verified view of the store. A pure function of its ops. */
function readIndex(db) {
  const founder = db.founderId()
  const adminGrants = db.grants().filter(g => g.author === founder && g.scopes.includes('admin'))
  const { admins, until } = currentAdmins(adminGrants)
  const problems = []
  const records = []
  let locked = 0
  for (const node of db.authoredNodes(RECORD_LABEL, { beforeGrant: true })) {
    const problem = reason => problems.push({ id: node.opId, author: node.author, reason })
    if (node.overwrittenBy.length) problem(`another member wrote to it (${node.overwrittenBy.join(', ')}); ignored`)
    const prop = node.props.envelope
    if (!prop) continue // not completely synced yet
    if (prop.writes !== 1) {
      problem('written more than once by its author')
      continue
    }
    if (typeof prop.value !== 'string') {
      locked += 1
      continue
    }
    let e = null
    try {
      e = JSON.parse(prop.value)
    } catch {
      /* reported below */
    }
    if (e === null || typeof e !== 'object' || e.v !== 1) problem('unknown record format')
    // The id of the content, not of the node: an author who manages to swap
    // the content gets a new message, without the old one's acks.
    else records.push({ e, id: prop.opId, node: node.id, author: node.author, ts: prop.ts, logical: prop.logical, keyId: prop.keyId, problem })
  }

  // The sort is stable, and `authoredNodes` breaks ties the same way on every
  // store.
  records.sort((a, b) => a.ts - b.ts || a.logical - b.logical)
  const directories = []
  for (const r of records.filter(r => r.e.t === 'dir')) {
    // An admin's record counts from their grant on, not what they wrote before.
    const grant = admins.get(r.author)
    if (r.author !== founder && !(grant && isAfter(r, grant))) {
      // When an admin is removed, the founder signs the member list again.
      const wasAdmin = adminGrants.some(g => g.subject === r.author && isAfter(r, g))
      if (!wasAdmin) r.problem('member list not signed by the founder or an admin')
    } else if (parseDirectory(r.e)) directories.push(r)
    else r.problem('malformed member list')
  }
  const members = mergeMembers(directories, founder)
  const names = new Set([...members.values()].map(m => m.name))
  const channels = new Map(directories.flatMap(d => d.e.channels).map(name => [name, []]))
  const channel = name => channels.get(name) ?? channels.set(name, []).get(name)

  const messages = new Map()
  const acks = []
  for (const r of records) {
    const { e, author, problem } = r
    if (e.t === 'dir') continue
    const sender = members.get(author)
    if (!sender) {
      problem('signed by someone who is not in the member list')
    } else if (e.t === 'chan' && isName(e.name)) {
      channel(e.name)
    } else if (e.t === 'ack' && typeof e.msg === 'string') {
      acks.push(r)
    } else if (
      e.t === 'msg' && isName(e.channel) && typeof e.body === 'string' && e.body &&
      byteLength(e.body) <= MAX_BODY_BYTES && (e.replyTo === undefined || isHex64(e.replyTo))
    ) {
      const message = {
        id: r.id,
        node: r.node,
        author,
        channel: e.channel,
        from: { name: sender.name, kind: sender.kind },
        body: e.body,
        ts: r.ts,
        replyTo: e.replyTo ?? null,
        mentions: mentionsIn(e.body, names),
        ackedBy: new Set(),
      }
      messages.set(r.id, message)
      channel(e.channel).push(message)
    } else {
      problem('malformed record')
    }
  }
  for (const r of acks) {
    const message = messages.get(r.e.msg)
    // A message this store cannot open, or has not received yet, looks the
    // same as one that never existed.
    if (!message) r.problem('acknowledges a message this store does not have')
    else message.ackedBy.add(members.get(r.author).name)
  }
  return { founder, admins, until, directories, members, channels, messages, problems, locked }
}

// --- Messaging --------------------------------------------------------------

/** Read state that lasts as long as the process. */
export function memoryReadState() {
  let ids = []
  return { load: () => ids, save: next => (ids = next) }
}

/**
 * Messaging for one member's store. `readState` keeps the ids this device has
 * read: `load()` returns an array, `save(ids)` stores it, both synchronous.
 * It stays on the device. If it is lost, messages the member has not
 * acknowledged show as unread again; none is ever skipped.
 */
export class Messaging {
  #db
  #readState
  #read
  #index = null
  #ops = -1

  constructor(db, { readState = memoryReadState() } = {}) {
    this.#db = db
    this.#readState = readState
    this.#read = new Set(readState.load())
  }

  // Any change to what the store holds or can open is a new op, except that
  // an admin's rights can run out.
  #view() {
    const ops = this.#db.opCount()
    if (ops !== this.#ops || Date.now() >= this.#index.until) {
      this.#index = readIndex(this.#db)
      this.#ops = ops
    }
    return this.#index
  }

  /**
   * `{ state, me, locked, problems }`. `state` is `ready` when this store may
   * read and write. `locked` counts records it holds but cannot open, such as
   * those from before it was added without history. `problems` lists records left out or
   * tampered with, as `{ id, author, reason }`; one can go away once the rest
   * of a sync arrives.
   */
  status() {
    if (!this.#db.authEnabled()) return { state: NOT_JOINED, me: null, locked: 0, problems: [] }
    const { members, locked, problems } = this.#view()
    const self = members.get(this.#db.principalId())
    const state =
      this.#db.schemaId() !== SCHEMA_ID ? NOT_A_WORKSPACE : self ? READY : AWAITING_MEMBERSHIP
    return {
      state,
      me: state === READY ? { name: self.name, kind: self.kind, role: this.#role(self) } : null,
      locked,
      problems: problems.map(p => ({ ...p })),
    }
  }

  // Reading its own directory entry also proves that this store holds the
  // workspace key. Without that key a write would be sealed under one that
  // nobody else has.
  #requireReady() {
    const { state } = this.status()
    if (state !== READY) throw coded('NOT_READY', `this store cannot write to the workspace yet (${state})`)
    return this.#view()
  }

  #role({ principal }) {
    const { founder, admins } = this.#index
    return principal === founder ? 'founder' : admins.has(principal) ? 'admin' : 'member'
  }

  /** `[{ name, kind, principal, role }]` by name; `role` is `founder`, `admin` or `member`. */
  members() {
    return [...this.#view().members.values()].map(m => ({
      name: m.name, kind: m.kind, principal: m.principal, role: this.#role(m),
    })).sort((a, b) => (a.name < b.name ? -1 : 1))
  }

  /** Every channel by name, as `{ name, messages, unread, lastTs }`. */
  channels() {
    return [...this.#view().channels]
      .map(([name, messages]) => ({
        name,
        messages: messages.length,
        unread: messages.filter(m => this.#isUnread(m)).length,
        lastTs: messages.at(-1)?.ts ?? null,
      }))
      .sort((a, b) => (a.name < b.name ? -1 : 1))
  }

  /** Create a channel if there is none by that name. Returns its name. */
  createChannel(text) {
    const name = parseChannel(text)
    if (!this.#requireReady().channels.has(name)) writeRecord(this.#db, { t: 'chan', name })
    return name
  }

  /** Write a message. It reaches the others at the next sync. */
  send({ channel, body, replyTo } = {}) {
    const { channels, messages } = this.#requireReady()
    const name = parseChannel(channel)
    if (!channels.has(name)) throw coded('UNKNOWN_CHANNEL', `there is no channel named ${name}`)
    if (typeof body !== 'string' || !body.trim()) throw coded('INVALID_BODY', 'a message needs text')
    if (byteLength(body) > MAX_BODY_BYTES) {
      throw coded('TOO_LARGE', `a message is limited to ${MAX_BODY_BYTES} bytes`)
    }
    if (replyTo != null && !messages.has(replyTo)) {
      throw coded('UNKNOWN_MESSAGE', `there is no message ${replyTo} to reply to`)
    }
    const record = { t: 'msg', channel: name, body, ...(replyTo != null && { replyTo }) }
    const node = writeRecord(this.#db, record)
    const me = this.#db.principalId()
    const own = [...this.#view().messages.values()].find(m => m.node === node && m.author === me)
    return this.#present(own)
  }

  /**
   * The last `limit` messages of a channel, oldest first; with `before` (a
   * message id), the ones just before it.
   */
  messages({ channel, limit = 50, before } = {}) {
    const name = parseChannel(channel)
    let list = this.#view().channels.get(name)
    if (!list) throw coded('UNKNOWN_CHANNEL', `there is no channel named ${name}`)
    if (before != null) {
      const at = list.findIndex(m => m.id === before)
      if (at < 0) throw coded('UNKNOWN_MESSAGE', `there is no message ${before} in ${name}`)
      list = list.slice(0, at)
    }
    return list.slice(-checkLimit(limit)).map(m => this.#present(m))
  }

  /**
   * The oldest `limit` unread messages, oldest first. Reading them here does
   * not mark them read: call `markRead` or `ack` once they are dealt with.
   */
  unread({ channel, mentionsOnly = false, limit = 50 } = {}) {
    const name = channel == null ? null : parseChannel(channel)
    const me = this.status().me?.name
    return [...this.#view().messages.values()]
      .filter(m => (name === null || m.channel === name) && (!mentionsOnly || m.mentions.includes(me)))
      .filter(m => this.#isUnread(m))
      .slice(0, checkLimit(limit))
      .map(m => this.#present(m))
  }

  /** Mark messages read on this device. The others do not see it. */
  markRead(ids) {
    const list = [ids].flat()
    for (const id of list) this.#message(id)
    this.#remember(list)
  }

  /**
   * Tell the others that this member has dealt with a message (they see it in
   * `ackedBy`), and mark it read. Does nothing the second time.
   */
  ack(id) {
    this.#requireReady()
    const message = this.#message(id)
    if (!message.ackedBy.has(this.status().me.name)) writeRecord(this.#db, { t: 'ack', msg: id })
    this.#remember([id])
  }

  #message(id) {
    const message = this.#view().messages.get(id)
    if (!message) throw coded('UNKNOWN_MESSAGE', `there is no message ${id}`)
    return message
  }

  #remember(ids) {
    if (ids.every(id => this.#read.has(id))) return
    // Another `Messaging` may have saved to the same place since.
    const next = new Set([...this.#readState.load(), ...this.#read, ...ids])
    this.#readState.save([...next])
    this.#read = next
  }

  #isUnread(m) {
    const me = this.#db.principalId()
    return m.author !== me && !this.#read.has(m.id) && !m.ackedBy.has(this.#index.members.get(me)?.name)
  }

  #present(m) {
    const { node: _node, author, ...rest } = m
    return {
      ...rest,
      from: { ...m.from },
      mentions: [...m.mentions],
      ackedBy: [...m.ackedBy],
      mine: author === this.#db.principalId(),
      unread: this.#isUnread(m),
    }
  }
}

function checkLimit(limit) {
  if (!Number.isInteger(limit) || limit < 1) throw coded('INVALID_LIMIT', 'limit must be a positive integer')
  return limit
}
