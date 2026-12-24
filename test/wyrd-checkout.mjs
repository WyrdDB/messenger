/**
 * What the tests need from WyrdDB that no package of it provides: the relay
 * binary and the fake IndexedDB. Both come from a checkout, `../wyrddb` or
 * `WYRDDB_DIR`.
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const checkout = path.resolve(process.env.WYRDDB_DIR ?? path.join(here, '..', '..', 'wyrddb'))
const load = file => import(pathToFileURL(path.join(checkout, file)))

export const { fakeIndexedDB, fakeLocks } = await load('wyrddb-wasm/test/doubles.mjs')

let bin
/** The `wyrd-relay` binary: `WYRD_RELAY_BIN`, or built from the checkout. */
export function relayBin() {
  if (bin) return bin
  if (process.env.WYRD_RELAY_BIN) return (bin = process.env.WYRD_RELAY_BIN)
  const built = spawnSync('cargo', ['build', '-p', 'wyrddb-relay', '--locked'], { cwd: checkout, encoding: 'utf8' })
  if (built.status !== 0) throw new Error(`cargo build -p wyrddb-relay failed:\n${built.error ?? built.stderr}`)
  const target = path.resolve(checkout, process.env.CARGO_TARGET_DIR ?? 'target')
  return (bin = path.join(target, 'debug', process.platform === 'win32' ? 'wyrd-relay.exe' : 'wyrd-relay'))
}
