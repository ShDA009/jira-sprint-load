import test from 'node:test'
import assert from 'node:assert/strict'
import {Jira, removePermission} from '../jira-sprint-load/jira.mjs'
import {calculate, capacity, defaultSettings, normalizeIssue, periodFor} from '../jira-sprint-load/model.mjs'

const settings = {...defaultSettings(), zone: 'UTC', subtasks: 'parents'}
const sprint = {id: 1, state: 'future', startDate: '2026-11-23T09:00:00Z',
  endDate: '2026-11-27T17:00:00Z'}
const member = {id: 'a', name: 'Аня', share: 50, week: [0, 8, 8, 8, 8, 8, 0],
  absences: [{from: '2026-11-24', to: '2026-11-24', hours: null},
    {from: '2026-11-25', to: '2026-11-25', hours: 2}]}
const task = (key, extra = {}) => ({
  key, assigneeId: 'a', done: false, subtask: false, hasSubtasks: false,
  original: 8 * 3600, remaining: 2 * 3600, priorSprint: false, ...extra
})

test('applies absences, share, and the 60% factor once', () => {
  const period = periodFor(sprint, settings, new Date())
  assert.equal(capacity(member, settings, period), 9)
})

test('active sprint uses only the remaining period, including remaining hours today', () => {
  const active = {...sprint, state: 'active'}
  const period = periodFor(active, settings, new Date('2026-11-26T13:00:00Z'))
  assert.ok(Math.abs(capacity(member, settings, period) - 3.6) < 1e-9)
  const ended = periodFor(active, settings, new Date('2026-11-29T00:00:00Z'))
  assert.equal(capacity(member, settings, ended), 0)
})

test('ignores old manual capacity values in future and active sprints', () => {
  for (const override of [0, 15, {kind: 'total', hours: 20},
    {kind: 'remaining', hours: 6, at: Date.parse('2026-11-26T13:00:00Z')}]) {
    const config = {...settings, team: [{...member, overrides: {1: override}}]}
    const now = new Date('2026-11-26T13:00:00Z')
    assert.equal(calculate(sprint, [], config, now).members[0].capacity, 9)
    assert.ok(Math.abs(calculate({...sprint, state: 'active'}, [], config, now)
      .members[0].capacity - 3.6) < 1e-9)
    assert.equal(calculate({...sprint, startDate: null}, [], config, now).members[0].capacity, null)
  }
})

test('uses Jira sprint timestamps in the team timezone and ignores old custom dates', () => {
  const local = {...settings, zone: 'Europe/Moscow', factor: 100,
    periods: {1: {start: '2026-12-01', end: '2026-12-02'}}}
  const active = {...sprint, state: 'active', startDate: '2026-11-23T06:00:00Z',
    endDate: '2026-11-23T14:00:00Z'}
  const now = new Date('2026-11-23T11:00:00Z')
  assert.equal(capacity(member, local, periodFor(active, local, now)), 1.5)
  assert.equal(periodFor({...active, startDate: null}, local, now), null)
  assert.equal(periodFor({...active, endDate: null}, local, now), null)
  assert.equal(periodFor({...active, endDate: active.startDate}, local, now), null)
})

test('separates incomplete and exceptional work and keeps the full roster', () => {
  const result = calculate(sprint, [
    task('I-1'), task('I-2', {priorSprint: true}),
    task('I-3', {original: null}), task('I-4', {subtask: true}),
    task('I-5', {done: true}), task('I-6', {assigneeId: null}),
    task('I-7', {assigneeId: 'c'}), task('I-8', {priorSprint: null}),
    task('I-9', {priorSprint: true, remaining: null}), task('I-10', {original: 0})
  ], {...settings, team: [member, {...member, id: 'b', share: 0}]})
  assert.deepEqual(result.members.map(row => [row.known, row.missing, row.items.length, row.capacity]),
    [[18, 2, 6, 9], [0, 0, 0, 0]])
  assert.deepEqual(result.unestimated.items.map(item => item.key), ['I-3', 'I-8'])
  assert.equal(result.unassigned.items[0].key, 'I-6')
  assert.equal(result.outside.items[0].key, 'I-7')
})

test('active uses Remaining Estimate including zero and does not infer from worklogs', () => {
  const active = {...sprint, state: 'active'}
  const issues = [task('I-1'), task('I-2', {remaining: null}), task('I-3', {remaining: 0}),
    task('I-4', {done: true})]
  const config = {...settings, team: [member]}
  const tracked = calculate(active, issues, config).members[0]
  assert.deepEqual([tracked.known, tracked.missing, tracked.items.length], [2, 1, 3])
  const untracked = calculate(active, issues, {...config, remaining: 'untracked'}).members[0]
  assert.deepEqual([untracked.known, untracked.missing, untracked.items.length], [0, 3, 3])
})

test('future carries use Original Estimate without tracking and keep unknown history and zero', () => {
  const issues = [task('I-1', {priorSprint: true, original: 5 * 3600, remaining: null}),
    task('I-2', {priorSprint: true, original: 0, remaining: 3 * 3600}),
    task('I-3', {priorSprint: true, original: null, remaining: null}),
    task('I-4', {priorSprint: null})]
  const untracked = calculate(sprint, issues, {...settings, team: [member], remaining: 'untracked'}).members[0]
  assert.deepEqual([untracked.known, untracked.missing, untracked.items.map(item => item.hours)],
    [5, 2, [5, 0, null, null]])
  const tracked = calculate(sprint, issues, {...settings, team: [member]}).members[0]
  assert.deepEqual([tracked.known, tracked.missing, tracked.items.map(item => item.hours)],
    [8, 2, [5, 3, null, null]])
})

test('configurable inclusion follows where estimates are recorded', () => {
  const issues = [task('I-1', {hasSubtasks: true}), task('I-2', {subtask: true})]
  for (const [subtasks, included] of [['parents', ['I-1']], ['leaves', ['I-2']], ['all', ['I-1', 'I-2']]]) {
    const report = calculate(sprint, issues, {...settings, team: [member], subtasks})
    assert.deepEqual(report.members[0].items.map(item => item.key), included)
  }
})

test('normalizes Cloud and Server sprint fields and ignores logged time', () => {
  const fields = {
    summary: 'Test', assignee: {accountId: 'a', key: 'b'}, status: {statusCategory: {key: 'done'}},
    issuetype: {subtask: false}, subtasks: [{id: '5'}],
    timetracking: {originalEstimateSeconds: 3600, timeSpentSeconds: 1200}
  }
  const cloud = normalizeIssue({key: 'I-1', fields: {...fields, customfield_7: [
    {id: 1, state: 'future'}, {id: 2, state: 'closed'}
  ]}}, 1, 'customfield_7')
  assert.deepEqual([cloud.priorSprint, cloud.assigneeId, cloud.done, cloud.hasSubtasks,
    cloud.original, cloud.remaining], [true, 'a', true, true, 3600, null])
  const dc = normalizeIssue({key: 'I-1', fields: {...fields,
    customfield_7: ['Sprint@abcd[id=2,rapidViewId=10,state=CLOSED,name=Past]']
  }}, 1, 'customfield_7')
  assert.equal(dc.priorSprint, true)
  assert.equal(normalizeIssue({key: 'I-2', fields}, 1, null).priorSprint, null)
})

test('Data Center starts a new read when adjacent pages overlap', async () => {
  const jira = new Jira('https://jira.test', 1)
  const reads = []
  jira.get = async (path, {startAt}) => {
    reads.push(startAt)
    const keys = startAt === 0 ? ['A', 'B'] : reads.length === 2 ? ['B', 'D'] : ['C', 'D']
    return {startAt, total: 4, issues: keys.map(key => ({key}))}
  }
  const issues = await jira.pages('/rest/agile/1.0/board/17/sprint/1/issue', 'issues')
  assert.deepEqual(reads, [0, 2, 0, 2])
  assert.deepEqual(issues.map(issue => issue.key), ['A', 'B', 'C', 'D'])
})

test('Data Center rejects a second incomplete read', async () => {
  for (const secondPage of [
    {startAt: 2, total: 4, issues: [{key: 'B'}, {key: 'D'}]},
    {startAt: 2, total: 4, issues: [{key: 'C'}], isLast: true},
    {startAt: 2, total: 3, issues: [{key: 'C'}]},
    {startAt: 3, total: 4, issues: [{key: 'C'}, {key: 'D'}]}
  ]) {
    const jira = new Jira('https://jira.test', 1)
    const reads = []
    jira.get = async (path, {startAt}) => {
      reads.push(startAt)
      return startAt === 0 ? {startAt, total: 4, issues: [{key: 'A'}, {key: 'B'}]} : secondPage
    }
    await assert.rejects(jira.pages('/rest/agile/1.0/board/17/sprint/1/issue', 'issues'),
      /Jira не вернула все страницы/)
    assert.deepEqual(reads, [0, 2, 0, 2])
  }
})

const dcIssue = key => ({id: key, key, fields: {
  summary: key, assignee: null, status: {statusCategory: {key: 'indeterminate'}},
  issuetype: {subtask: false}, subtasks: []
}})
const configurationPath = '/rest/agile/1.0/board/17/configuration'
const issuePath = '/rest/agile/1.0/board/17/sprint/3/issue'

test('Data Center applies the saved board filter to every issue page', async () => {
  for (const filterId of [42, '42']) {
    const jira = new Jira('https://jira.test', 1)
    const calls = []
    jira.get = async (path, query = {}) => {
      calls.push({path, query})
      if (path === configurationPath) return {id: 17, filter: {id: filterId}}
      assert.equal(query.jql, 'filter = 42')
      const startAt = query.startAt ?? 0
      return startAt === 0
        ? {startAt: 0, total: 2, issues: [dcIssue('A')]}
        : {startAt: 1, total: 2, issues: [dcIssue('C')]}
    }
    const issues = await jira.issues(17, {id: 3}, null, false)
    assert.deepEqual(issues.map(issue => issue.key), ['A', 'C'])
    assert.equal(calls[0].path, configurationPath)
    assert.ok(calls.slice(1).every(call => call.path === issuePath &&
      call.query.jql === 'filter = 42'))
  }
})

test('Data Center refuses to read issues without a usable board filter', async () => {
  for (const configuration of [
    {id: 17}, {id: 17, filter: {}}, {id: 17, filter: {id: ''}},
    {id: 17, filter: {id: 'invalid'}}, {id: 17, filter: {id: {}}},
    {id: 18, filter: {id: 42}}, {}
  ]) {
    const jira = new Jira('https://jira.test', 1)
    let issueReads = 0
    jira.get = async path => {
      if (path === configurationPath) return configuration
      issueReads++
      return {startAt: 0, total: 0, issues: []}
    }
    await assert.rejects(jira.issues(17, {id: 3}, null, false), /фильтр|доск/i)
    assert.equal(issueReads, 0)
  }
})

test('Data Center propagates a rejected filtered JQL without falling back', async () => {
  const jira = new Jira('https://jira.test', 1)
  const calls = []
  jira.get = async (path, query = {}) => {
    calls.push({path, query})
    if (path === configurationPath) return {id: 17, filter: {id: 42}}
    throw new Error('Jira отклонила JQL')
  }
  await assert.rejects(jira.issues(17, {id: 3}, null, false), /отклонила JQL/)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].query.jql, 'filter = 42')
})

test('Cloud keeps the token route without a board filter request', async () => {
  const jira = new Jira('https://jira.test', 1)
  const calls = []
  jira.get = async (path, query = {}) => {
    calls.push({path, query})
    return {isLast: true, issues: [dcIssue('A')]}
  }
  const issues = await jira.issues(17, {id: 3}, null, true)
  assert.deepEqual(issues.map(issue => issue.key), ['A'])
  assert.deepEqual(calls.map(call => call.path),
    ['/rest/software/1.0/board/17/sprint/3/issue'])
  assert.equal(calls[0].query.jql, undefined)
})

test('inspect does not make the unused myself request', async () => {
  const jira = new Jira('https://jira.test', 1)
  const paths = []
  jira.get = async (path, query = {}) => {
    paths.push(path)
    if (path === '/rest/api/2/serverInfo') return {deploymentType: 'Server', version: '9'}
    if (path === '/rest/api/2/field') return []
    if (path === '/rest/agile/1.0/board') {
      return {startAt: 0, total: 0, isLast: true, values: []}
    }
    throw new Error('Неожиданный запрос: ' + path)
  }
  await jira.inspect()
  assert.ok(!paths.includes('/rest/api/2/myself'))
})

test('permission removal accepts false only when the permission is gone', async () => {
  const original = globalThis.chrome
  try {
    globalThis.chrome = {permissions: {remove: async () => false, contains: async () => false}}
    await removePermission('https://jira.test/*')

    globalThis.chrome = {permissions: {remove: async () => false, contains: async () => true}}
    await assert.rejects(removePermission('https://jira.test/*'), /не отозвал/)

    globalThis.chrome = {permissions: {
      remove: async () => { throw new Error('denied') }, contains: async () => true
    }}
    await assert.rejects(removePermission('https://jira.test/*'), /не отозвал/)

    globalThis.chrome = {permissions: {
      remove: async () => { throw new Error('denied') }, contains: async () => false
    }}
    await removePermission('https://jira.test/*')
  } finally {
    if (original) globalThis.chrome = original
    else delete globalThis.chrome
  }
})
