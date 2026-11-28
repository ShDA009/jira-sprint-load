import test from 'node:test'
import assert from 'node:assert/strict'

globalThis.document = {getElementById() {
  return {addEventListener() {}}
}}
const {savedSnapshot, storeSettings, storeSnapshot} =
  await import('../jira-sprint-load/panel.mjs')

const config = {base: 'https://jira.test', boardId: 17}
const sprints = [
  {id: 1, state: 'active', name: 'A'},
  {id: 2, state: 'future', name: 'B'}
]
const record = (id, at) => ({id, at, sprint: sprints.find(item => item.id === id),
  issues: [{key: 'I-' + id}]})
const snapshot = {
  base: 'https://jira.test', boardId: 17, sprints,
  cache: [record(2, 100)], selected: '2'
}

test('legacy lastRead is restored only for its own board', () => {
  assert.deepEqual(savedSnapshot(snapshot, config), {
    cache: snapshot.cache, sprints, selected: '2'
  })
  assert.equal(savedSnapshot({...snapshot, boardId: 18}, config), null)
  assert.equal(savedSnapshot({...snapshot, base: 'https://other.test'}, config), null)
  assert.equal(savedSnapshot(null, config), null)
})

test('switching boards rules out a late write or clear from another window', async () => {
  const stored = {settings: config, lastRead: snapshot}
  const held = new Map()
  const locks = {request(name, operation) {
    const task = (held.get(name) ?? Promise.resolve()).then(operation)
    held.set(name, task.catch(() => {}))
    return task
  }}
  const {promise: writeStarted, resolve: startWrite} = Promise.withResolvers()
  const {promise: unblockWrite, resolve: finishWrite} = Promise.withResolvers()
  globalThis.chrome = {storage: {local: {
    async get() { return structuredClone(stored) },
    async set(entries) {
      if (entries.settings) {
        startWrite()
        await unblockWrite
      }
      Object.assign(stored, entries)
    }
  }}}
  Object.defineProperty(navigator, 'locks', {configurable: true, value: locks})
  try {
    const next = {...config, boardId: 18}
    const changeBoard = storeSettings(config, next)
    await writeStarted
    const lateSnapshot = storeSnapshot(config, snapshot, () => true)
    const lateClear = storeSnapshot(config, null, () => true)
    const freshSnapshot = {...snapshot, boardId: 18}
    const fresh = storeSnapshot(next, freshSnapshot, () => true)
    finishWrite()
    await changeBoard
    assert.equal(await lateSnapshot, false)
    assert.equal(await lateClear, false)
    assert.equal(await fresh, true)
    assert.deepEqual(stored.lastRead, freshSnapshot)
    await assert.rejects(storeSettings(config, config), /другом окне/)
    assert.equal(await storeSnapshot(next, null, () => false), false)
    assert.deepEqual(stored.lastRead, freshSnapshot)
  } finally {
    delete navigator.locks
    delete globalThis.chrome
  }
})
