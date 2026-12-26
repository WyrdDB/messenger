// The page: shows what the client has and passes on what the person does.
// Names and messages come from others, so they are only ever set as text.
import init, { WyrdDb } from '/wyrddb-wasm/wyrddb_wasm.js'
import { checkRelayUrl, relayAutoSync } from '/wyrddb-wasm/relay.mjs'
import { STORE_LOCKED, openDurable, storeLockName } from '/wyrddb-wasm/storage.mjs'
import { AWAITING_MEMBERSHIP, REMOVED, addMember, recoveryKey, setAdmin } from '../messaging.mjs'
import { Client, FRESH, JOINING, OPENING, READY, RESTORING, STORE_NAME } from './client.mjs'

const PAGE_SIZE = 100
// `wyrd-relay` listens there unless told otherwise. Only for a page from this machine.
const LOCAL_RELAY = 'ws://127.0.0.1:7700'
const LOCAL = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)

const $ = id => document.getElementById(id)
const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

let client
let channel = null
let shown = PAGE_SIZE
let replyTo = null
let drawing = false
let unseen = new Set() // unread messages of the open channel
let goTo = 'unread' // where the next draw goes: the first 'unread' message, the 'end', or null to stay
let removing = null // the member whose removal the person is asked to confirm
let removed = null // the name of the one who was removed last
let reloading = false // the page is about to load again
let lastView = null // what `markSeen` saw last: the messages from `first` to `last`

function element(tag, props = {}, ...children) {
  const e = Object.assign(document.createElement(tag), props)
  e.append(...children)
  return e
}

function notice(text) {
  // Whatever is outside an open dialog cannot be reached.
  const dialog = $('members')
  const place = dialog.open ? dialog : document.body
  if ($('notice').parentElement !== place) place.prepend($('notice'))
  $('notice').textContent = text
  $('notice').hidden = !text
}

/** Run what the person asked for; what went wrong is shown, not lost. */
async function attempt(action) {
  notice('')
  try {
    await action()
    return true
  } catch (e) {
    notice(e.message)
    return false
  }
}

const onSubmit = (id, action) => onSubmitIn($(id), action)

function onSubmitIn(form, action) {
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const button = form.querySelector('button:not([type=button])')
    if (button.disabled) return
    button.disabled = true
    const done = await attempt(() => action(form.elements))
    button.disabled = false
    if (done) form.reset()
  })
}

// --- Showing ---

/** Once per frame, however much changed. */
function draw() {
  if (drawing) return
  drawing = true
  // Not `requestAnimationFrame`: that stops in a hidden tab.
  setTimeout(() => {
    drawing = false
    drawNow()
  })
}

function drawNow() {
  const state = client.state()
  if (state === OPENING || reloading) return // it is about to be another
  $('loading').hidden = true
  $('setup').hidden = state !== FRESH
  $('joining').hidden = state !== JOINING
  $('restoring').hidden = state !== RESTORING
  $('workspace').hidden = state !== READY
  const sync = client.syncStatus()
  for (const e of document.querySelectorAll('.sync')) {
    if (e.textContent !== sync.text) e.textContent = sync.text
    e.classList.toggle('bad', !sync.ok)
  }
  $('change-relay').hidden = !sync.text.startsWith('cannot ')
  const ended = ![FRESH, JOINING, RESTORING, READY].includes(state)
  $('ended').hidden = !ended
  if (state !== READY) document.title = 'Wyrd messages'
  if (state === JOINING) $('code').textContent = client.enrollmentCode()
  else if (state === READY) drawWorkspace()
  else if (ended) {
    $('why').textContent = state === AWAITING_MEMBERSHIP
      ? 'This device is not a member of the workspace any more. What you wrote is still stored here. Ask the founder.'
      : state === REMOVED
      ? 'This device was removed from the workspace. What you wrote is still stored here.'
      : 'The store in this browser is not a messaging workspace.'
  }
}

function drawWorkspace() {
  const { messaging } = client
  const { me, locked } = messaging.status()
  const channels = messaging.channels()
  if (!channels.some(c => c.name === channel)) {
    channel = (channels.find(c => c.name === 'general') ?? channels[0])?.name ?? null
  }
  $('denied').hidden = !client.denied
  $('new-channel').hidden = client.denied
  $('me').textContent = locked ? `${me.name} (${locked} records cannot be opened on this device)` : me.name
  drawMessages(me)

  update($('channels'), messaging.channels().map(c => {
    const button = element('button', { type: 'button' }, element('span', { textContent: c.name }))
    button.dataset.key = c.name
    if (c.name === channel) button.setAttribute('aria-current', 'page')
    if (c.unread) button.append(element('span', { className: 'unread', textContent: c.unread, title: 'unread' }))
    button.addEventListener('click', () => openChannel(c.name))
    const item = element('li', {}, button)
    item.dataset.id = c.name
    return item
  }))
  const unread = messaging.channels().reduce((n, c) => n + c.unread, 0)
  document.title = unread ? `(${unread}) Wyrd messages` : 'Wyrd messages'
  if ($('members').open) drawMembers()
}

/**
 * Make `children`, which have a `data-id`, what is in `parent`. One that looks
 * the same stays, and with it a selection, the focus or a click half done.
 */
function update(parent, children) {
  const key = parent.contains(document.activeElement) ? document.activeElement.dataset.key : undefined
  const old = new Map([...parent.children].map(e => [e.dataset.id, e]))
  const next = children.map(e => (old.get(e.dataset.id)?.isEqualNode(e) ? old.get(e.dataset.id) : e))
  const kept = new Set(next)
  for (const e of old.values()) if (!kept.has(e)) e.remove()
  next.forEach((e, i) => {
    if (parent.children[i] !== e) parent.insertBefore(e, parent.children[i] ?? null)
  })
  if (key === undefined || parent.contains(document.activeElement)) return
  [...parent.querySelectorAll('[data-key]')].find(e => e.dataset.key === key)?.focus({ preventScroll: true })
}

function drawMessages(me) {
  const { messaging } = client
  const load = () => (channel ? messaging.messages({ channel, limit: shown + 1 }) : [])
  const scroll = $('scroll')
  const atEnd = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 40
  const place = atEnd || goTo ? null : firstInView()
  let list = load()
  // Newer messages must not push out what the person is reading.
  while (place && list.length > shown && !list.slice(-shown).some(m => m.id === place.id)) {
    shown += PAGE_SIZE
    list = load()
  }
  $('earlier').hidden = list.length <= shown
  const messages = list.slice(-shown)
  $('channel-name').textContent = channel ?? 'No channels'
  $('composer').hidden = !channel || client.denied
  $('empty').hidden = !channel || messages.length > 0

  const last = $('messages').lastElementChild?.dataset.id
  const byId = new Map(messages.map(m => [m.id, m]))
  update($('messages'), messages.map(m => messageItem(m, byId.get(m.replyTo), me)))
  const items = $('messages').children
  if (place) {
    const item = [...items].find(e => e.dataset.id === place.id)
    const moved = item ? item.getBoundingClientRect().top - place.top : 0
    // Less is rounding, which would add up.
    if (Math.abs(moved) >= 1) scroll.scrollTop += moved
  } else {
    // At the end, but not past what is unread and (unless 'unread') new.
    const from = goTo === 'unread' ? 0 : messages.findIndex(m => m.id === last) + 1
    const first = messages.findIndex((m, i) => i >= from && m.unread)
    scroll.scrollTop = scroll.scrollHeight
    const above = first < 0 ? 0 : scroll.getBoundingClientRect().top - items[first].getBoundingClientRect().top
    if (above > 0) scroll.scrollTop -= above
  }
  goTo = null
  lastView = null
  unseen = new Set(messages.filter(m => m.unread).map(m => m.id))
  markSeen()
}

/** The first message in view, and where it is. */
function firstInView() {
  const { top } = $('scroll').getBoundingClientRect()
  for (const item of $('messages').children) {
    const box = item.getBoundingClientRect()
    if (box.bottom > top) return { id: item.dataset.id, top: box.top }
  }
  return null
}

/**
 * Mark read what is in view, and what was scrolled past since the last call or
 * draw. Returns whether there was anything.
 */
function markSeen() {
  if (document.visibilityState !== 'visible' || $('members').open) {
    lastView = null
    return false
  }
  const view = $('scroll').getBoundingClientRect()
  const items = [...$('messages').children]
  const boxes = items.map(item => item.getBoundingClientRect())
  const first = boxes.findIndex(box => box.bottom > view.top)
  const last = boxes.findLastIndex(box => box.top < view.bottom)
  if (first < 0) return false
  const from = Math.min(first, lastView?.first ?? first)
  const to = Math.max(last, lastView?.last ?? last)
  lastView = { first, last }
  const seen = items.slice(from, to + 1).map(item => item.dataset.id).filter(id => unseen.has(id))
  if (!seen.length) return false
  client.messaging.markRead(seen)
  for (const id of seen) unseen.delete(id)
  return true
}

function messageItem(m, parent, me) {
  const item = element('li', { className: m.mentions.includes(me.name) ? 'mention' : '' })
  item.dataset.id = m.id
  const header = element('header', {}, element('b', { textContent: m.from.name }))
  if (m.from.kind === 'agent') header.append(element('span', { textContent: 'agent' }))
  if (m.from.removed) header.append(element('span', { textContent: 'removed' }))
  const at = new Date(m.ts)
  header.append(element('time', { textContent: time.format(at), dateTime: at.toISOString() }))
  item.append(header)
  if (m.replyTo) {
    const quote = parent ? `${parent.from.name}: ${parent.body}` : 'an earlier message'
    item.append(element('p', { className: 'quote', textContent: `In reply to ${quote}` }))
  }
  item.append(element('p', { className: 'body', textContent: m.body }))

  const actions = element('div', { className: 'actions' })
  const action = (label, run) => {
    const button = element('button', { type: 'button', className: 'quiet', textContent: label })
    button.dataset.key = `${label} ${m.id}`
    button.addEventListener('click', run)
    actions.append(button)
  }
  if (!client.denied) action('Reply', () => startReply(m))
  if (!client.denied && !m.mine && !m.ackedBy.includes(me.name)) {
    action('Acknowledge', () => attempt(() => client.messaging.ack(m.id)))
  }
  if (m.ackedBy.length) {
    actions.append(element('span', { className: 'acks', textContent: `Acknowledged by ${m.ackedBy.join(', ')}` }))
  }
  item.append(actions)
  return item
}

function drawMembers() {
  const { me } = client.messaging.status()
  const founder = me.role === 'founder'
  const admin = me.role !== 'member' && !client.denied
  const members = client.messaging.members()
  update($('member-list'), members.map(m => {
    const what = [m.kind, m.role === 'member' ? null : m.role].filter(Boolean).join(', ')
    const item = element('li', {}, element('span', { textContent: `${m.name} (${what})` }))
    item.dataset.id = m.principal
    if (founder && admin && m.role !== 'founder') {
      const make = m.role !== 'admin'
      const button = element('button', {
        type: 'button', className: 'quiet', textContent: make ? 'Make admin' : 'Remove as admin',
      })
      button.dataset.key = m.principal
      button.addEventListener('click', () => attempt(() => setAdmin(client.db, m.name, make)))
      item.append(button)
    }
    if (admin && client.messaging.canRemove(m.principal)) {
      const button = element('button', { type: 'button', className: 'quiet', textContent: 'Remove' })
      button.setAttribute('aria-label', `Remove ${m.name}`)
      button.dataset.key = `remove ${m.principal}`
      button.addEventListener('click', () => {
        removing = m.principal
        drawMembers()
        $('remove-member').querySelector('[type=button]').focus()
      })
      item.append(button)
    }
    return item
  }))
  const leaving = admin && members.find(m => m.principal === removing && client.messaging.canRemove(m.principal))
  if (!leaving) removing = null
  $('remove-member').hidden = !leaving
  $('remove-member').querySelector('h3').textContent = leaving ? `Remove ${leaving.name}?` : ''
  const waiting = client.removing
  const result = waiting.length && me.role === 'member'
    ? `You are no longer an admin, so the removal of ${waiting.join(', ')} may not be finished. Ask an admin to check.`
    : waiting.length
    ? `The relay does not know yet that you removed ${waiting.join(', ')}, and still lets them in. Keep this page open until it is up to date.`
    : removed ? `${removed} was removed.` : ''
  if ($('removal').textContent !== result) $('removal').textContent = result
  const late = me.role === 'member' ? [] : client.messaging.late()
  $('late').hidden = !late.length
  $('late').querySelector('summary').textContent = `Late messages (${late.length})`
  update($('late').querySelector('ul'), late.map(m => {
    const item = element('li', {}, element('span', {
      className: 'body', textContent: `${m.from.name} in ${m.channel}, ${time.format(new Date(m.ts))}: ${m.body}`,
    }))
    item.dataset.id = m.id
    return item
  }))
  $('add-member').hidden = !admin
  $('admin-option').hidden = !founder
  $('recovery').hidden = !founder
  $('workspace-id').textContent = client.workspace()
}

// --- What the person does ---

function showMembers() {
  $('relay-form').elements.relay.value = client.relay
  drawMembers()
  $('members').showModal()
}

function askToLeave() {
  if ($('remove-member').querySelector('button').disabled) return notice('Wait until the member is removed.')
  const { db } = client
  const founder = db.authEnabled() && db.founderId() === db.principalId()
  $('leave-founder').hidden = !founder
  $('leave-member').hidden = founder
  $('leave-unsent').hidden = client.syncStatus().text === 'up to date'
  const { removing: pending } = client
  $('leave-removing').hidden = !pending.length
  $('leave-removing').textContent = `The relay may not know yet that you removed ${pending.join(', ')}. If so, it goes on letting them in.`
  $('leave').showModal()
}

async function leave() {
  const left = client.leave()
  $('leave').close()
  // Otherwise it did not begin, and `left` says why.
  if (client.state() === OPENING) {
    reloading = true
    $('members').close()
    for (const id of ['workspace', 'ended']) $(id).hidden = true
    $('loading').textContent = 'Leaving the workspace.'
    $('loading').hidden = false
    // Nothing of it stays in the page, and opening it again finishes what failed.
    return left.catch(() => {}).then(() => location.reload())
  }
  await left
}

function openChannel(name) {
  channel = name
  shown = Math.max(PAGE_SIZE, client.messaging.channels().find(c => c.name === name)?.unread ?? 0)
  goTo = 'unread'
  stopReply()
  drawNow()
}

function startReply(m) {
  replyTo = m.id
  $('replying').hidden = false
  $('replying').querySelector('span').textContent = `Reply to ${m.from.name}`
  $('composer').elements.body.focus()
}

function stopReply() {
  replyTo = null
  $('replying').hidden = true
}

function hideRecoveryKey() {
  $('recovery-key').textContent = ''
  for (const id of ['recovery-key', 'copy-recovery']) $(id).hidden = true
  $('show-recovery').hidden = false
}

function listen() {
  const relay = () => $('relay').value
  onSubmit('found', f => client.found({ name: f.name.value, relay: relay() }))
  onSubmit('join', f => client.join({ workspace: f.workspace.value, relay: relay() }))
  onSubmit('recover', f => client.recover({ key: f.key.value.trim(), relay: relay() }))
  onSubmit('new-channel', f => openChannel(client.messaging.createChannel(f.channel.value)))
  onSubmit('composer', f => {
    client.messaging.send({ channel, body: f.body.value, ...(replyTo && { replyTo }) })
    stopReply()
    goTo = 'end'
    drawNow()
  })
  onSubmit('add-member', f =>
    addMember(client.db, f.code.value, {
      name: f.name.value,
      kind: f.agent.checked ? 'agent' : 'human',
      history: f.history.checked,
      admin: f.admin.checked,
    }))
  onSubmit('remove-member', async () => {
    const principal = removing
    removed = await client.remove(principal)
    if (removing === principal) removing = null
    drawMembers()
  })
  $('remove-member').querySelector('[type=button]').addEventListener('click', () => {
    removing = null
    drawMembers()
  })
  $('relay-form').addEventListener('submit', event => {
    event.preventDefault()
    attempt(() => client.connect(event.target.elements.relay.value))
  })
  $('change-relay').addEventListener('click', () => {
    showMembers()
    $('relay-form').elements.relay.select()
  })
  for (const button of document.querySelectorAll('button.leave')) button.addEventListener('click', askToLeave)
  onSubmitIn($('leave').querySelector('form'), leave)
  $('leave').querySelector('[type=button]').addEventListener('click', () => $('leave').close())
  $('composer').elements.body.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
    event.preventDefault()
    $('composer').requestSubmit()
  })
  $('replying').querySelector('button').addEventListener('click', stopReply)
  for (const id of ['cancel-join', 'cancel-restore']) {
    $(id).addEventListener('click', () => attempt(() => client.cancelJoin()))
  }
  $('scroll').addEventListener('scroll', () => {
    if (markSeen()) draw()
  }, { passive: true })
  $('earlier').addEventListener('click', () => {
    shown += PAGE_SIZE
    drawNow()
  })
  $('show-members').addEventListener('click', showMembers)
  $('close-members').addEventListener('click', () => $('members').close())
  $('members').addEventListener('close', () => {
    hideRecoveryKey()
    removing = removed = null
    notice('')
    draw()
  })
  $('show-recovery').addEventListener('click', () => attempt(() => {
    $('recovery-key').textContent = recoveryKey(client.db)
    for (const id of ['recovery-key', 'copy-recovery']) $(id).hidden = false
    $('show-recovery').hidden = true
  }))
  for (const button of document.querySelectorAll('[data-copy]')) {
    button.addEventListener('click', () => attempt(async () => {
      const label = button.textContent
      await navigator.clipboard.writeText($(button.dataset.copy).textContent)
      button.textContent = 'Copied'
      setTimeout(() => (button.textContent = label), 1500)
    }))
  }
  document.addEventListener('visibilitychange', draw)
  addEventListener('beforeunload', event => {
    if (client.unsaved && client.state() !== OPENING) event.preventDefault()
  })
}

async function start() {
  await init()
  try {
    client = await Client.open({
      WyrdDb, openDurable, relayAutoSync, checkRelayUrl, storage: localStorage, durable: { adapter: 'auto' },
      pageHost: LOCAL ? location.host : undefined,
    })
  } catch (e) {
    if (e.code !== STORE_LOCKED) throw e
    $('loading').textContent = 'Your workspace is open in another tab. This page continues when you close that one.'
    // Granted once the other tab lets go of the store.
    await navigator.locks.request(storeLockName(STORE_NAME), { mode: 'shared' }, () => {})
    location.reload()
    return
  }
  $('relay').value = client.relay || (LOCAL ? LOCAL_RELAY : '')
  if (client.lock !== 'held') notice('This browser cannot stop a second tab from opening your workspace. Use only one.')
  listen()
  client.addEventListener('change', draw)
  client.addEventListener('failed', event => 
    notice(`This browser could not store the last change. It is only in this tab: keep it open until it says "up to date". (${event.error.message})`))
  navigator.storage?.persist?.().catch(() => {})
  drawNow()
}

start().catch(e => {
  $('loading').hidden = true
  notice(`The workspace could not be opened: ${e.message}`)
})
