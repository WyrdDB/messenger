import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test as base, expect } from '@playwright/test'

import { startRelay } from '../test/helpers.mjs'

export { expect }

export const test = base.extend({
  relay: [
    async ({}, use) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wyrd-messenger-relay-'))
      const relay = await startRelay(dir)
      await use(relay)
      const exited = new Promise(r => relay.proc.once('exit', r))
      relay.proc.kill()
      await exited
      fs.rmSync(dir, { recursive: true, force: true })
    },
    // The first use may compile the relay.
    { scope: 'worker', timeout: 15 * 60 * 1000 },
  ],
})
