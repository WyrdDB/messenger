// Read state for Node: a JSON file next to the store.
import fs from 'node:fs'

/** A `readState` for `Messaging` that lives in the file `path`. */
export function fileReadState(path) {
  return {
    load() {
      let text
      try {
        text = fs.readFileSync(path, 'utf8')
      } catch (e) {
        if (e.code === 'ENOENT') return []
        throw e
      }
      const ids = JSON.parse(text)
      if (!Array.isArray(ids)) throw new Error(`${path} is not a read-state file`)
      return ids
    },
    // Rename, so that a crash leaves the old list or the new one.
    save(ids) {
      const tmp = `${path}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(ids), { mode: 0o600 })
      fs.renameSync(tmp, path)
    },
  }
}
