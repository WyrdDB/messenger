#!/usr/bin/env node
// Set up and try out a workspace from a terminal. See README.md.
import fs from 'node:fs'
import { parseArgs } from 'node:util'

import { Member } from './member.mjs'
import { addMember, recoveryKey, removeMember } from './messaging.mjs'

const USAGE = `usage: node cli.mjs <command> --store <file> --relay <url> [--ca <pem file>]

  create --name <you> [--channel <name>]...   found a workspace
  join --workspace <id>                       create a member's store and print its enrollment code
  add <code> --name <name> [--agent] [--admin] [--history]
                                              add a member (founder or admin)
  remove <name>                               remove a member for good (founder or admin)
  late                                        messages of removed members that came after their removal
  status                                      who and what is in the workspace
  send <channel> [<text>]                     without text, reads it from standard input
  read <channel> [--limit <n>]
  sync
  recovery-key                                print the founder's recovery key: keep it secret
  recover                                     replace the founder's lost store; reads the key from standard input
`

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    store: { type: 'string' },
    relay: { type: 'string' },
    ca: { type: 'string' },
    workspace: { type: 'string' },
    name: { type: 'string' },
    channel: { type: 'string', multiple: true },
    limit: { type: 'string', default: '50' },
    agent: { type: 'boolean', default: false },
    admin: { type: 'boolean', default: false },
    history: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
})
const [command, ...args] = positionals

const COMMANDS = {
  status() {},
  sync() {},
  join() {},
  create() {},
  recover() {},
  add(member) {
    addMember(member.db, args[0], {
      name: options.name,
      kind: options.agent ? 'agent' : 'human',
      admin: options.admin,
      history: options.history,
    })
  },
  remove(member) {
    const before = member.db.opCount()
    try {
      removeMember(member.db, args[0])
    } finally {
      if (member.db.opCount() > before) removed = args[0]
    }
  },
  late(member) {
    const { me } = member.messaging.status()
    if (!me || me.role === 'member') throw new Error('only the founder and admins can see these')
    for (const m of member.messaging.late()) print(m, `  [${m.channel}]`)
  },
  send(member) {
    member.messaging.send({ channel: args[0], body: args.length > 1 ? args.slice(1).join(' ') : fs.readFileSync(0, 'utf8') })
  },
  read(member) {
    const list = member.messaging.messages({ channel: args[0], limit: Number(options.limit) })
    for (const m of list) {
      const acks = m.ackedBy.length ? `  [ack: ${m.ackedBy.join(', ')}]` : ''
      print(m, acks)
    }
    member.messaging.markRead(list.map(m => m.id))
  },
  'recovery-key'(member) {
    console.log(recoveryKey(member.db))
  },
}
const WRITES = ['add', 'remove', 'send']
const QUIET = ['read', 'late', 'recovery-key']
let removed = null

function open() {
  if (command === 'create') return Member.create(options, { name: options.name, channels: options.channel })
  if (command === 'recover') return Member.recover(options, fs.readFileSync(0, 'utf8').trim())
  return Member.open(options)
}

function print(m, more) {
  const name = m.from.removed ? `${m.from.name} (removed)` : m.from.name
  console.log(`${new Date(m.ts).toISOString()}  ${name}: ${printable(m.body)}${more}`)
}

// Someone else wrote it: no control codes for the terminal, and no line that
// looks like the start of another message.
function printable(text) {
  return text
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, '\ufffd')
    .replaceAll('\n', '\n    ')
}

function sync(member) {
  try {
    member.sync()
    return true
  } catch (e) {
    console.error(`not synced: ${e.message}`)
    return false
  }
}

if (options.help || !Object.hasOwn(COMMANDS, command ?? '') || !options.store) {
  console.error(USAGE)
  process.exit(options.help ? 0 : 2)
}
let member
try {
  member = open()
  let synced = sync(member)
  if (WRITES.includes(command) && member.refused && member.db.authEnabled()) throw new Error('nothing was written')
  // What this store does not have of them yet would count as late.
  if (command === 'remove' && !synced) throw new Error('nobody was removed: that needs the relay')
  COMMANDS[command](member)
  if (WRITES.includes(command)) synced = sync(member)
  if (removed && !synced) {
    console.error(`the relay does not know yet that ${removed} was removed, and lets them in until it does: run sync`)
  }
  if (!QUIET.includes(command)) {
    const { problems, ...status } = member.status()
    const ready = status.state === 'ready'
    console.log(JSON.stringify({
      ...status,
      problems: problems.length,
      ...(ready && { members: member.messaging.members(), channels: member.messaging.channels() }),
    }, null, 2))
  }
  if (!synced) process.exitCode = 1
} catch (e) {
  console.error(e.message)
  if (removed) console.error(`the removal of ${removed} has begun and may be incomplete: run sync to finish it`)
  process.exitCode = 1
} finally {
  member?.close()
}
