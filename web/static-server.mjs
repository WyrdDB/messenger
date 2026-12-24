// Static file server for the page. Loopback http is a secure context, which
// Web Locks and OPFS need.
//
// Only the given mounts are served: an encoded `..` or a symlink that leads
// out of one is 404. `no-store`, so a reload fetches the files on disk.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
}

function resolveFile(mounts, urlPath) {
  try {
    const p = decodeURIComponent(urlPath)
    const mount = Object.keys(mounts).find(m => (m.endsWith('/') ? p.startsWith(m) : p === m))
    if (!mount) return null
    // The mount itself may be a link, as an installed package is.
    const base = fs.realpathSync(mounts[mount])
    const file = mount.endsWith('/') ? fs.realpathSync(path.join(base, p.slice(mount.length))) : base
    const inside = file === base ? !mount.endsWith('/') : file.startsWith(base + path.sep)
    return inside && fs.statSync(file).isFile() ? file : null
  } catch {
    return null
  }
}

/**
 * Resolves to `{ url, close }`. Port 0 picks a free one. `mounts` maps url
 * paths to files on disk: a directory ends in `/`, anything else is one file.
 * `/` leads to `index`.
 */
export function startStaticServer({ port = 0, host = '127.0.0.1', mounts, index }) {
  const server = http.createServer((req, res) => {
    const [pathname] = req.url.split('?')
    if (pathname === '/') {
      res.writeHead(302, { location: index })
      return res.end()
    }
    const file = resolveFile(mounts, pathname)
    if (!file || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404, { 'content-type': 'text/plain' })
      return res.end('not found')
    }
    const stream = fs.createReadStream(file)
    stream.once('error', () => {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
    })
    stream.once('open', () => {
      res.writeHead(200, {
        'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream',
        'cache-control': 'no-store',
      })
      stream.pipe(res) // no body is sent for HEAD
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve({
      url: `http://${host}:${server.address().port}`,
      close: () => new Promise(r => server.close(() => r())),
    }))
  })
}
