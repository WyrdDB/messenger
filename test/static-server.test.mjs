import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { startStaticServer } from '../web/static-server.mjs'

/** With node:http, which sends the path as written; `fetch` would normalize it. */
const status = (url, rawPath) => new Promise((resolve, reject) => {
  const { hostname, port } = new URL(url)
  http.get({ hostname, port, path: rawPath, agent: false }, res => {
    res.resume()
    res.on('end', () => resolve(res.statusCode))
  }).on('error', reject)
})

test('the page server stays inside its mounts', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wyrd-messenger-server-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const dir of ['web', 'webby', 'pkg']) {
    fs.mkdirSync(path.join(root, dir))
    fs.writeFileSync(path.join(root, dir, 'a.mjs'), 'ok')
  }
  fs.writeFileSync(path.join(root, 'one.mjs'), 'ok')
  fs.writeFileSync(path.join(root, 'secret.txt'), 'secret')
  fs.symlinkSync(path.join(root, 'secret.txt'), path.join(root, 'web', 'link.txt'))
  fs.symlinkSync(root, path.join(root, 'web', 'linkdir'), 'dir')
  fs.symlinkSync(path.join(root, 'pkg'), path.join(root, 'installed'), 'dir')

  const unreadable = path.join(root, 'web', 'unreadable.mjs')
  fs.writeFileSync(unreadable, 'ok', { mode: 0 })

  const { url, close } = await startStaticServer({
    mounts: { '/web/': path.join(root, 'web'), '/one.mjs': path.join(root, 'one.mjs'), '/pkg/': path.join(root, 'installed') },
    index: '/web/a.mjs',
  })
  t.after(close)
  for (const p of ['/web/a.mjs', '/one.mjs', '/pkg/a.mjs']) assert.equal(await status(url, p), 200, p)
  assert.equal(await status(url, '/'), 302)
  for (const p of [
    '/secret.txt', '/web/', '/web/../secret.txt', '/web/..%2fsecret.txt', '/web/%2e%2e%2fsecret.txt',
    '/web/..%2fwebby%2fa.mjs', '/web/link.txt', '/web/linkdir/secret.txt', '/one.mjs/a', '/web/%', '//[invalid',
    `/web/%2f${encodeURIComponent(path.join(root, 'secret.txt'))}`,
  ]) assert.equal(await status(url, p), 404, p)
  if (process.getuid?.()) assert.equal(await status(url, '/web/unreadable.mjs'), 404)
  assert.equal(await status(url, '/web/a.mjs'), 200, 'still serving')
})
