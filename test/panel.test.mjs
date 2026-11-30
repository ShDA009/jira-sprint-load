import test from 'node:test'
import assert from 'node:assert/strict'

globalThis.document = {getElementById() {
  return {addEventListener() {}}
}}
const {historyFresh, refreshBoardHistory, savedHistory, savedSnapshot, storeHistory, storeSettings, storeSnapshot} =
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
const historySnapshot = {
  version: 1, base: 'https://jira.test', boardId: 17, fetchedAt: 100,
  sprints: [{id: 11}], issues: [{key: 'H-1'}]
}

test('legacy lastRead is restored only for its own board', () => {
  assert.deepEqual(savedSnapshot(snapshot, config), {
    cache: snapshot.cache, sprints, selected: '2'
  })
  assert.equal(savedSnapshot({...snapshot, boardId: 18}, config), null)
  assert.equal(savedSnapshot({...snapshot, base: 'https://other.test'}, config), null)
  assert.equal(savedSnapshot(null, config), null)
})

test('history is reused only for its own board and for less than 24 hours', () => {
  const now = Date.parse('2026-12-01T12:00:00Z')
  assert.equal(historyFresh(now - 86_400_000 + 1, now), true)
  assert.equal(historyFresh(now - 86_400_000, now), false)
  assert.equal(historyFresh(now - 86_400_001, now), false)
  assert.equal(historyFresh(undefined, now), false)
  assert.equal(savedHistory({...historySnapshot, fetchedAt: now}, config)?.fetchedAt, now)
  assert.equal(savedHistory({...historySnapshot, fetchedAt: now, version: undefined,
    sprints: [], issues: []}, config), null)
  assert.equal(savedHistory({...historySnapshot, fetchedAt: now, boardId: 18}, config), null)
  assert.equal(savedHistory({...historySnapshot, fetchedAt: now,
    base: 'https://other.test'}, config), null)
  assert.equal(savedHistory({...historySnapshot, fetchedAt: now, issues: null}, config), null)
  assert.equal(savedHistory(undefined, config), null)
})

test('adding a member saves settings when storage returns keys in a different order', async () => {
  const opened = {...config, team: [{id: 'max', name: 'Max', week: [0, 8]}]}
  const stored = {
    settings: {team: [{week: [0, 8], name: 'Max', id: 'max'}], ...config},
    lastRead: snapshot
  }
  globalThis.chrome = {storage: {local: {
    async get() { return structuredClone(stored) },
    async set(entries) { Object.assign(stored, entries) }
  }}}
  Object.defineProperty(navigator, 'locks', {
    configurable: true, value: {request(_name, operation) { return operation() }}
  })
  try {
    const updated = {...opened, team: [...opened.team, {id: 'anna', name: 'Anna', week: [0, 8]}]}
    await storeSettings(opened, updated)
    assert.deepEqual(stored.settings, updated)
    assert.equal(stored.lastRead, snapshot)
    await assert.rejects(storeSettings(opened, opened), /другом окне/)
    assert.deepEqual(stored.settings, updated)
  } finally {
    delete navigator.locks
    delete globalThis.chrome
  }
})

test('simultaneous panels share a single refresh of legacy board history', async () => {
  const stored = {settings: config, history: {...historySnapshot, version: undefined,
    fetchedAt: Date.now(), sprints: [], issues: []}}
  const held = new Map()
  const locks = {request(name, operation) {
    const task = (held.get(name) ?? Promise.resolve()).then(operation)
    held.set(name, task.catch(() => {}))
    return task
  }}
  globalThis.chrome = {storage: {local: {
    async get() { return structuredClone(stored) },
    async set(entries) { Object.assign(stored, entries) }
  }}}
  Object.defineProperty(navigator, 'locks', {configurable: true, value: locks})
  try {
    const {promise: reading, resolve: startRead} = Promise.withResolvers()
    const {promise: response, resolve: finishRead} = Promise.withResolvers()
    let reads = 0
    const read = () => {
      reads++
      startRead()
      return response
    }
    const first = refreshBoardHistory(config, read, () => true)
    await reading
    const second = refreshBoardHistory(config, read, () => true)
    finishRead({sprints: [{id: 12}], issues: []})
    const values = await Promise.all([first, second])
    assert.equal(reads, 1)
    assert.equal(stored.history.sprints[0].id, 12)
    assert.deepEqual(values, [stored.history, stored.history])
  } finally {
    delete navigator.locks
    delete globalThis.chrome
  }
})

test('switching boards rules out a late write or clear from another window', async () => {
  const stored = {settings: config, lastRead: snapshot, history: historySnapshot}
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
    const lateHistory = storeHistory(config, historySnapshot, () => true)
    const freshSnapshot = {...snapshot, boardId: 18}
    const freshHistory = {...historySnapshot, boardId: 18, fetchedAt: 200}
    const fresh = storeSnapshot(next, freshSnapshot, () => true)
    const freshHistoryWrite = storeHistory(next, freshHistory, () => true)
    finishWrite()
    await changeBoard
    assert.equal(await lateSnapshot, false)
    assert.equal(await lateClear, false)
    assert.equal(await lateHistory, false)
    assert.equal(await fresh, true)
    assert.equal(await freshHistoryWrite, true)
    assert.deepEqual(stored.lastRead, freshSnapshot)
    assert.deepEqual(stored.history, freshHistory)
    await assert.rejects(storeSettings(config, config), /другом окне/)
    assert.equal(await storeSnapshot(next, null, () => false), false)
    assert.equal(await storeHistory(next, null, () => false), false)
    assert.deepEqual(stored.lastRead, freshSnapshot)
    assert.deepEqual(stored.history, freshHistory)
  } finally {
    delete navigator.locks
    delete globalThis.chrome
  }
})
