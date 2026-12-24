#!/usr/bin/env node
// Serves the page on this machine: node web/serve.mjs [port]
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { startStaticServer } from './static-server.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
// The browser keeps a store per origin, and the port is part of that.
const DEFAULT_PORT = 8788

export function serve(port = DEFAULT_PORT) {
  return startStaticServer({
    port,
    mounts: {
      '/web/': here,
      '/messaging.mjs': path.join(here, '..', 'messaging.mjs'),
      '/wyrddb-wasm/': path.dirname(fileURLToPath(import.meta.resolve('wyrddb-wasm'))),
    },
    index: '/web/index.html',
  })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { url } = await serve(process.argv[2] === undefined ? undefined : Number(process.argv[2]))
  console.log(url)
}
