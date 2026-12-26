// The messaging page (web/) as two people use it, each in a
// browser context of their own, through a live wyrd-relay.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { test, expect } from './fixtures.mjs'
import { Member } from '../member.mjs'
import { removeMember } from '../messaging.mjs'
import { serve } from '../web/serve.mjs'

const top = locator => locator.evaluate(e => e.getBoundingClientRect().top)

test('messaging page: start, join, talk, reload; hostile text stays text', async ({ browser, relay }) => {
  const site = await serve(0)
  const contexts = [await browser.newContext(), await browser.newContext()]
  try {
    const errors = []
    const open = async context => {
      const page = await context.newPage()
      page.on('pageerror', e => errors.push(String(e)))
      page.on('console', m => m.type() === 'error' && errors.push(m.text()))
      await page.goto(site.url)
      await page.getByLabel('Relay address').first().fill(relay.url)
      return page
    }
    const [ann, bob] = await Promise.all(contexts.map(open))

    await ann.getByLabel('Your name').fill('ann')
    await ann.getByRole('button', { name: 'Start workspace' }).click()
    await expect(ann.getByRole('heading', { name: 'general' })).toBeVisible()
    await expect(ann.getByRole('status')).toHaveText('up to date')
    await ann.getByRole('button', { name: 'Members' }).click()
    const workspace = await ann.locator('#workspace-id').textContent()

    await bob.getByLabel('Workspace id').fill(workspace)
    await bob.getByRole('button', { name: 'Join workspace' }).click()
    await expect(bob.locator('#joining .sync')).toHaveText('waiting to be added')
    const code = await bob.locator('#code').textContent()

    await ann.getByLabel('Their code').fill('wrong')
    await ann.getByLabel('Name', { exact: true }).fill('bob')
    await ann.getByRole('button', { name: 'Add member' }).click()
    await expect(ann.getByRole('dialog').getByRole('alert')).toBeVisible()
    await ann.getByLabel('Their code').fill(code)
    await ann.getByRole('button', { name: 'Add member' }).click()
    await expect(ann.getByRole('alert')).toBeHidden()
    await expect(ann.getByRole('listitem').filter({ hasText: 'bob (human)' })).toBeVisible()
    await ann.getByRole('button', { name: 'Close' }).click()

    // Bob is let in, and talks.
    await expect(bob.getByRole('heading', { name: 'general' })).toBeVisible()
    const hostile = '<img src=x onerror="document.title=\'owned\'"> @ann'
    await bob.getByLabel('Message', { exact: true }).fill(hostile)
    await bob.keyboard.press('Enter')
    const received = ann.locator('#messages li', { hasText: hostile })
    await expect(received).toHaveClass('mention')
    await expect(ann.locator('#messages img')).toHaveCount(0)
    await received.getByRole('button', { name: 'Reply' }).click()
    await ann.getByLabel('Message', { exact: true }).fill('nice try')
    await ann.getByRole('button', { name: 'Send' }).click()
    await received.getByRole('button', { name: 'Acknowledge' }).click()
    await expect(bob.getByText('Acknowledged by ann')).toBeVisible()
    await expect(bob.getByText('In reply to bob: <img')).toBeVisible()

    // Another channel shows what is unread.
    await ann.getByLabel('New channel').fill('plans')
    await ann.getByRole('button', { name: 'Create' }).click()
    await ann.getByLabel('Message', { exact: true }).fill('a plan')
    await ann.getByRole('button', { name: 'Send' }).click()
    const plans = bob.getByRole('navigation').getByRole('button', { name: /plans/ })
    await expect(plans).toHaveText('plans1')
    await expect(bob).toHaveTitle('(1) Wyrd messages')
    await plans.click()
    await expect(bob.getByText('a plan')).toBeVisible()
    await expect(plans).toHaveText('plans')

    await bob.reload()
    await expect(bob.getByRole('heading', { name: 'general' })).toBeVisible()
    await expect(bob.locator('#messages li')).toHaveCount(2)
    await expect(bob).toHaveTitle('Wyrd messages')

    // What arrives below the part in view stays unread until it is scrolled to,
    // and the page does not scroll past it by itself.
    for (let i = 0; i < 25; i++) {
      await ann.getByLabel('Message', { exact: true }).fill(`line ${i}`)
      await ann.keyboard.press('Enter')
    }
    await expect(plans).toHaveText('plans25')
    await plans.click()
    await expect(bob.getByText('line 24')).toBeAttached()
    await expect(bob.getByText('line 24')).not.toBeInViewport()
    await expect(plans).toHaveText(/plans\d+/)
    await bob.locator('#scroll').evaluate(e => (e.scrollTop = e.scrollHeight))
    await expect(plans).toHaveText('plans')
    await bob.locator('#scroll').evaluate(e => (e.scrollTop = 0))
    await bob.locator('#scroll').evaluate(e => (e.scrollTop = 200))
    const reading = bob.locator('#messages li').nth(5)
    const y = await top(reading)
    await ann.getByLabel('Message', { exact: true }).fill('the last line')
    await ann.keyboard.press('Enter')
    await expect(plans).toHaveText('plans1')
    expect(Math.abs((await top(reading)) - y)).toBeLessThan(1)
    await bob.locator('#scroll').evaluate(e => (e.scrollTop = e.scrollHeight))
    await expect(plans).toHaveText('plans')

    // It fits a phone.
    await bob.setViewportSize({ width: 360, height: 640 })
    expect(await bob.evaluate(() => document.documentElement.scrollWidth)).toBe(360)
    await expect(bob.getByRole('button', { name: 'Send' })).toBeInViewport({ ratio: 1 })

    // One tab at a time.
    const second = await contexts[1].newPage()
    await second.goto(site.url)
    await expect(second.getByText('open in another tab')).toBeVisible()
    await bob.close()
    await expect(second.getByRole('heading', { name: 'general' })).toBeVisible()

    expect(errors).toEqual([])
  } finally {
    for (const context of contexts) await context.close()
    await site.close()
  }
})

test('messaging page: what arrives does not move the reader, and is not read unseen', async ({ browser, relay }) => {
  const site = await serve(0)
  const contexts = [await browser.newContext(), await browser.newContext()]
  try {
    const [ann, bob] = await Promise.all(contexts.map(async context => {
      const page = await context.newPage()
      await page.goto(site.url)
      await page.getByLabel('Relay address').first().fill(relay.url)
      return page
    }))
    const say = async (page, text) => {
      await page.getByLabel('Message', { exact: true }).fill(text)
      await page.keyboard.press('Enter')
    }
    const useRelay = async (page, url) => {
      await page.getByRole('button', { name: 'Members' }).click()
      await page.locator('#relay-form').getByLabel('Relay address').fill(url)
      await page.getByRole('button', { name: 'Use this relay' }).click()
      await page.getByRole('button', { name: 'Close' }).click()
    }
    await ann.getByLabel('Your name').fill('ann')
    await ann.getByRole('button', { name: 'Start workspace' }).click()
    await ann.getByRole('button', { name: 'Members' }).click()
    await bob.getByLabel('Workspace id').fill(await ann.locator('#workspace-id').textContent())
    await bob.getByRole('button', { name: 'Join workspace' }).click()
    await expect(bob.locator('#code')).toHaveText(/^wyrd-member-1:/)
    await ann.getByLabel('Their code').fill(await bob.locator('#code').textContent())
    await ann.getByLabel('Name', { exact: true }).fill('bob')
    await ann.getByRole('button', { name: 'Add member' }).click()
    await expect(ann.getByRole('listitem').filter({ hasText: 'bob (human)' })).toBeVisible()
    await ann.getByRole('button', { name: 'Close' }).click()
    await expect(bob.getByRole('heading', { name: 'general' })).toBeVisible()

    // Ann writes without a connection, and Bob fills more than one page.
    await useRelay(ann, 'ws://127.0.0.1:1')
    await say(bob, 'line 0')
    await say(ann, 'written before the others')
    for (let i = 1; i < 99; i++) await say(bob, `line ${i}`)
    const general = bob.getByRole('navigation').getByRole('button', { name: /general/ })
    await expect(bob.locator('#messages li')).toHaveCount(99)
    await bob.locator('#scroll').evaluate(e => (e.scrollTop = 400))
    const reading = bob.getByText('line 6', { exact: true })
    const y = await top(reading)
    const moved = async () => Math.abs((await top(reading)) - y)
    await reading.selectText()
    await useRelay(ann, relay.url)
    await expect(general).toHaveText('general1')
    expect(await moved()).toBeLessThan(1)

    // Now a page is full. These would push out the message Bob is reading.
    for (let i = 0; i < 10; i++) await say(ann, `new ${i}`)
    await expect(general).toHaveText('general11')
    expect(await bob.evaluate(() => String(getSelection()))).toBe('line 6')
    expect(await moved()).toBeLessThan(1)

    // Writing goes to the end, not back to the unread message above.
    await say(bob, 'an answer')
    await expect(bob.getByText('an answer', { exact: true })).toBeInViewport()
    await expect(general).toHaveText(/general\d+/)
    await bob.locator('#scroll').evaluate(e => (e.scrollTop = 0))
    await expect(general).toHaveText('general')
  } finally {
    for (const context of contexts) await context.close()
    await site.close()
  }
})

test('messaging page: remove a member', async ({ browser, relay }) => {
  const site = await serve(0)
  const contexts = [await browser.newContext(), await browser.newContext()]
  try {
    const errors = []
    const [ann, bob] = await Promise.all(contexts.map(async context => {
      const page = await context.newPage()
      page.on('pageerror', e => errors.push(String(e)))
      page.on('console', m => m.type() === 'error' && errors.push(m.text()))
      await page.goto(site.url)
      await page.getByLabel('Relay address').first().fill(relay.url)
      return page
    }))
    await ann.getByLabel('Your name').fill('ann')
    await ann.getByRole('button', { name: 'Start workspace' }).click()
    await ann.getByRole('button', { name: 'Members' }).click()
    await bob.getByLabel('Workspace id').fill(await ann.locator('#workspace-id').textContent())
    await bob.getByRole('button', { name: 'Join workspace' }).click()
    await expect(bob.locator('#code')).toHaveText(/^wyrd-member-1:/)
    await ann.getByLabel('Their code').fill(await bob.locator('#code').textContent())
    await ann.getByLabel('Name', { exact: true }).fill('bob')
    await ann.getByRole('button', { name: 'Add member' }).click()
    await bob.getByLabel('Message', { exact: true }).fill('from bob')
    await bob.keyboard.press('Enter')
    await expect(ann.getByText('from bob')).toBeAttached()
    await bob.getByRole('button', { name: 'Members' }).click()
    await expect(bob.getByRole('listitem').filter({ hasText: 'ann (human, founder)' })).toBeVisible()
    await expect(bob.getByRole('button', { name: /^Remove/ })).toHaveCount(0)
    await bob.getByRole('button', { name: 'Close' }).click()

    // It asks first.
    const remove = ann.getByRole('button', { name: 'Remove bob' })
    await expect(ann.getByRole('button', { name: 'Remove ann' })).toHaveCount(0)
    await remove.click()
    await expect(ann.getByRole('heading', { name: 'Remove bob?' })).toBeVisible()
    await ann.getByRole('button', { name: 'Keep' }).click()
    await expect(ann.getByRole('heading', { name: 'Remove bob?' })).toBeHidden()
    await expect(ann.getByText('bob (human)')).toBeVisible()
    await remove.click()
    await ann.getByRole('button', { name: 'Remove member' }).click()
    await expect(ann.locator('#removal')).toHaveText('bob was removed.')
    await expect(ann.getByText('bob (human)')).toHaveCount(0)
    await expect(ann.locator('#late')).toBeHidden()

    // Another admin removes someone without having their last message.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wyrd-messenger-late-'))
    const workspace = await ann.locator('#workspace-id').textContent()
    const [laptop, eve] = ['laptop', 'eve'].map(name =>
      Member.open({ store: path.join(dir, name), relay: relay.url, workspace }))
    try {
      for (const [member, name] of [[laptop, 'laptop'], [eve, 'eve']]) {
        await ann.getByLabel('Their code').fill(member.status().enrollmentCode)
        await ann.getByLabel('Name', { exact: true }).fill(name)
        await ann.getByLabel('Can read earlier messages').check()
        if (name === 'laptop') await ann.getByLabel('Admin: can add').check()
        await ann.getByRole('button', { name: 'Add member' }).click()
        await expect(ann.getByText(`${name} (human`)).toBeVisible()
      }
      await expect(ann.locator('nav .sync')).toHaveText('up to date')
      laptop.sync()
      eve.sync()
      eve.messaging.send({ channel: 'general', body: '<b>late</b>' })
      eve.sync()
      await expect(ann.getByText('<b>late</b>')).toBeAttached()
      removeMember(laptop.db, 'eve')
      laptop.sync()
      await ann.getByText('Late messages (1)').click()
      await expect(ann.locator('#late li')).toContainText('eve in general')
      await expect(ann.locator('#late li')).toContainText('<b>late</b>')
      await expect(ann.locator('#messages')).not.toContainText('late')
    } finally {
      for (const member of [laptop, eve]) member.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
    await ann.getByRole('button', { name: 'Close' }).click()
    await expect(ann.locator('#messages header')).toContainText('removed')

    await expect(bob.getByText('no longer lets this device in')).toBeVisible()
    await expect(bob.getByLabel('Message', { exact: true })).toBeHidden()
    await expect(bob.getByText('from bob')).toBeVisible()
    await expect(bob.getByRole('button', { name: 'Reply' })).toHaveCount(0)
    expect(errors).toEqual([])
  } finally {
    for (const context of contexts) await context.close()
    await site.close()
  }
})

test('messaging page: a wrong relay address, then another workspace', async ({ page, relay }) => {
  const site = await serve(0)
  try {
    const errors = []
    page.on('pageerror', e => errors.push(String(e)))
    await page.goto(site.url)
    const address = page.getByLabel('Relay address').first()
    await expect(address).toHaveValue('ws://127.0.0.1:7700')
    await address.fill(site.url.replace('http', 'ws'))
    await page.getByLabel('Your name').fill('ann')
    await page.getByRole('button', { name: 'Start workspace' }).click()
    await expect(page.getByRole('alert')).toContainText('is the address of this page')

    // Nothing is there. The way to change it is next to the error.
    await address.fill('ws://127.0.0.1:1')
    await page.getByRole('button', { name: 'Start workspace' }).click()
    const status = page.locator('nav .sync')
    await expect(status).toHaveText('cannot reach the relay at ws://127.0.0.1:1')
    await expect(page.getByRole('alert')).toBeHidden()
    await page.getByLabel('Message', { exact: true }).fill('first')
    await page.keyboard.press('Enter')
    await page.getByRole('button', { name: 'Change relay' }).click()
    const field = page.locator('#relay-form').getByLabel('Relay address')
    await expect(field).toBeFocused()
    await field.fill(relay.url)
    await page.keyboard.press('Enter')
    await expect(status).toHaveText('up to date')
    const workspace = await page.locator('#workspace-id').textContent()

    // It asks first.
    await page.getByRole('button', { name: 'Leave workspace' }).click()
    const ask = page.getByRole('dialog', { name: 'Leave this workspace?' })
    await expect(ask.getByText('only come back with the recovery key')).toBeVisible()
    await expect(ask.getByText('will be lost')).toBeHidden()
    await expect(ask.getByText('added again as a new member')).toBeHidden()
    await ask.getByRole('button', { name: 'Stay' }).click()
    await expect(page.locator('#workspace-id')).toHaveText(workspace)
    // If it cannot begin, everything stays and it says why.
    await page.evaluate(() => (Storage.prototype.setItem = () => { throw new Error('no room') }))
    await page.getByRole('button', { name: 'Leave workspace' }).click()
    await ask.getByRole('button', { name: 'Leave and delete' }).click()
    await expect(page.getByRole('alert')).toHaveText('no room')
    await expect(page.locator('#messages li')).toHaveCount(1)
    await page.reload()
    await expect(page.locator('#messages li')).toHaveCount(1)
    await page.getByRole('button', { name: 'Members' }).click()
    await page.getByRole('button', { name: 'Leave workspace' }).click()
    await ask.getByRole('button', { name: 'Leave and delete' }).click()

    await expect(address).toHaveValue(relay.url)
    await page.getByLabel('Your name').fill('ann')
    await page.getByRole('button', { name: 'Start workspace' }).click()
    await expect(page.getByText('No messages in this channel yet')).toBeVisible()
    await page.reload()
    await expect(status).toHaveText('up to date')
    await expect(page.locator('#messages li')).toHaveCount(0)
    await page.getByRole('button', { name: 'Members' }).click()
    await expect(page.locator('#workspace-id')).not.toHaveText(workspace)
    expect(errors).toEqual([])
  } finally {
    await site.close()
  }
})
