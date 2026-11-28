import {calculate, defaultSettings, withinBase} from './model.mjs'
import {Jira, jiraTab, observe} from './jira.mjs'
import {openSettings} from './settings.mjs'
import {byId as $, renderRows} from './view.mjs'

const POLL_MS = 15_000
const SAVE_DELAY_MS = 400
const MAX_CACHE = 5
const formatTime = new Intl.DateTimeFormat('ru', {dateStyle: 'short', timeStyle: 'medium'})
const STORAGE_LOCK = 'jira-sprint-load:storage'

let settings = defaultSettings()
let windowId
let selected = ''
let sprints = []
let cache = []
let sourceTabId
let signalTimer
let timer
let retryAt = 0
let queued = false
let running = false
let ready = false
let revision = 0
let saving = false

function sameBoard(left, right) {
  return Boolean(left && left.base === right.base && String(left.boardId) === String(right.boardId))
}

export function savedSnapshot(last, config) {
  if (!sameBoard(last, config) ||
      !Array.isArray(last.cache) || !Array.isArray(last.sprints)) return null
  return {cache: last.cache, sprints: last.sprints, selected: String(last.selected ?? '')}
}

export function storeSnapshot(config, lastRead, isCurrent) {
  return navigator.locks.request(STORAGE_LOCK, async () => {
    const stored = await chrome.storage.local.get(['settings'])
    if (!isCurrent() || !sameBoard(stored.settings, config)) return false
    await chrome.storage.local.set({lastRead})
    return true
  })
}

export function storeSettings(opened, updated) {
  return navigator.locks.request(STORAGE_LOCK, async () => {
    const stored = await chrome.storage.local.get(['settings'])
    if (JSON.stringify(stored.settings ?? defaultSettings()) !== JSON.stringify(opened)) {
      throw new Error('Настройки изменились в другом окне. Откройте их заново.')
    }
    await chrome.storage.local.set(sameBoard(opened, updated)
      ? {settings: updated} : {settings: updated, lastRead: null})
  })
}

function snapshot() {
  return cache.find(item => item.id === selected)
}

function showWarning(message) {
  const warning = $('warning')
  warning.textContent = message
  warning.hidden = !message
}

function applyStatus(message, stale = false) {
  const status = $('status')
  status.textContent = message
  status.classList.toggle('stale', stale)
}

function sprintList(record) {
  const select = $('sprint')
  const options = sprints.map(item => {
    const sprint = String(item.id) === selected ? record?.sprint ?? item : item
    return new Option(sprint.name + (sprint.state === 'active' ? ' · активный' : ' · будущий'), sprint.id)
  })
  const key = JSON.stringify(options.map(option => [option.value, option.text]))
  if (select.dataset.sprints !== key) {
    select.dataset.sprints = key
    select.replaceChildren(...options)
  }
  select.disabled = !options.length
  select.value = selected
}

function render() {
  const configured = Boolean(settings.boardId)
  $('empty').hidden = configured
  $('dashboard').hidden = !configured
  $('board-name').textContent = settings.boardName
  if (!configured) return
  const record = snapshot()
  sprintList(record)
  $('report').hidden = !record
  if (!record) return

  const {sprint, issues, at} = record
  const active = sprint.state === 'active'
  const report = calculate(sprint, issues, settings, new Date(at))
  $('hours-heading').textContent = active ? 'Осталось работы / доступно' : 'Назначено / доступно'
  const notices = []
  if (!report.hasPeriod) notices.push('В Jira нет корректных дат спринта. Ёмкость появится, когда в спринте будут заданы даты начала и окончания.')
  if (!settings.team.length) notices.push('Добавьте участников в настройках.')
  if (active && settings.remaining === 'untracked') {
    notices.push('Команда не поддерживает Remaining Estimate. Остаток работы неизвестен.')
  }
  if (report.unestimated.items.length) {
    notices.push('Часы по задачам без оценки не вошли в итог.')
  }
  $('notice').textContent = notices.join(' ')
  $('notice').hidden = !notices.length
  renderRows($('members'), report.members.map(row => ({id: row.member.id, row})), settings.base, active)
  renderRows($('groups'), [
    {id: 'unassigned', row: report.unassigned, label: 'Без исполнителя'},
    {id: 'outside', row: report.outside, label: 'Исполнители вне команды'},
    {id: 'unestimated', row: report.unestimated, label: 'Без данных об оценке'}
  ], settings.base, active)
}

function showUpdating() {
  const record = snapshot()
  applyStatus(record ? 'Обновляем данные · получены ' + formatTime.format(record.at) :
    'Загружаем данные из Jira…', Boolean(record))
}

function schedule() {
  clearTimeout(timer)
  if (!ready || saving || !settings.boardId) return
  timer = setTimeout(requestRefresh, Math.max(POLL_MS, retryAt - Date.now()))
}

function requestRefresh() {
  if (!ready || saving || !settings.boardId) return
  if (Date.now() < retryAt) {
    schedule()
    return
  }
  queued = true
  if (!running) refresh().catch(console.error)
}

async function refresh() {
  running = true
  try {
    while (queued) {
      queued = false
      clearTimeout(timer)
      await load(revision)
    }
  } finally {
    running = false
    schedule()
  }
}

async function load(expectedRevision) {
  const config = settings
  const isCurrent = () => revision === expectedRevision
  showUpdating()
  try {
    const tab = await jiraTab(config.base, windowId, sourceTabId)
    if (!isCurrent()) return
    sourceTabId = tab.id
    // Polling is independent of the page observer.
    observe(tab.id, config.base).catch(() => {})
    const jira = new Jira(config.base, tab.id)
    const [visible] = await Promise.all([jira.sprints(config.boardId), jira.verifyAccess(config.boardId)])
    const available = visible
      .filter(item => ['active', 'future'].includes(item.state))
      .map(({id, name, state, startDate, endDate}) => ({id, name, state, startDate, endDate}))
    if (!isCurrent()) return
    const sprint = available.find(item => String(item.id) === selected) ??
      available.find(item => item.state === 'active') ?? available[0]
    const issues = sprint ? await jira.issues(config.boardId, sprint, config.sprintField, config.cloud) : []
    if (!isCurrent()) return
    const id = sprint ? String(sprint.id) : ''
    const at = Date.now()
    const nextCache = sprint ? [{id, sprint, issues, at}, ...cache.filter(item => item.id !== id &&
      available.some(option => String(option.id) === item.id))].slice(0, MAX_CACHE) : []
    let storageNote = ''
    try {
      const lastRead = sprint ? {base: config.base, boardId: config.boardId,
        cache: nextCache, sprints: available, selected: id} : null
      if (!await storeSnapshot(config, lastRead, isCurrent)) return
    } catch {
      storageNote = ' · локальный кеш не сохранён.'
    }
    if (!isCurrent()) return
    retryAt = 0
    cache = nextCache
    selected = id
    sprints = available
    render()
    applyStatus((sprint ? 'Актуально на ' + formatTime.format(at) :
      'На доске нет активных или будущих спринтов.') + storageNote)
  } catch (error) {
    if (!isCurrent()) return
    if (error.status === 429) {
      retryAt = Date.now() + Math.max(error.retryAfter, POLL_MS)
      queued = false
    }
    const record = snapshot()
    applyStatus((record ? 'Данные устарели · получены ' + formatTime.format(record.at) + '. ' :
      'Данные недоступны. ') + error.message, true)
  }
}

function installListeners() {
  function applyStoredSettings(updated) {
    if (!updated || JSON.stringify(updated) === JSON.stringify(settings)) return
    const boardChanged = !sameBoard(settings, updated)
    settings = updated
    revision++
    queued = false
    if (boardChanged) {
      cache = []
      sprints = []
      selected = ''
      sourceTabId = undefined
      retryAt = 0
      showWarning('')
    }
    render()
    if (settings.boardId) {
      showUpdating()
      requestRefresh()
    } else {
      applyStatus('')
    }
  }

  function settingsDialog() {
    if (!ready) return
    const opened = settings
    openSettings(opened, windowId, async updated => {
      showWarning('')
      saving = true
      queued = false
      revision++
      try {
        await storeSettings(opened, updated)
        applyStoredSettings(updated)
      } finally {
        saving = false
        requestRefresh()
      }
    }, showWarning)
  }
  $('settings').addEventListener('click', settingsDialog)
  $('configure').addEventListener('click', settingsDialog)
  $('refresh').addEventListener('click', () => {
    if (Date.now() >= retryAt) showUpdating()
    requestRefresh()
  })
  $('sprint').addEventListener('change', () => {
    selected = $('sprint').value
    revision++
    render()
    showUpdating()
    requestRefresh()
  })
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (message?.type !== 'jira-written' || sender.tab?.id !== sourceTabId ||
        !withinBase(sender.url, settings.base)) return
    clearTimeout(signalTimer)
    signalTimer = setTimeout(requestRefresh, SAVE_DELAY_MS)
  })
  chrome.tabs.onUpdated.addListener((id, change, tab) => {
    if (change.status === 'complete' && tab.windowId === windowId &&
        (id === sourceTabId || tab.active) && withinBase(tab.url, settings.base)) requestRefresh()
  })
  chrome.tabs.onActivated.addListener(({windowId: id}) => {
    if (id === windowId) requestRefresh()
  })
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings) applyStoredSettings(changes.settings.newValue)
  })
}

async function init() {
  windowId = (await chrome.windows.getCurrent()).id
  await navigator.locks.request(STORAGE_LOCK, async () => {
    const persisted = await chrome.storage.local.get(['settings', 'lastRead'])
    settings = persisted.settings ?? settings
    const restored = savedSnapshot(persisted.lastRead, settings)
    if (restored) {
      cache = restored.cache
      sprints = restored.sprints
      selected = restored.selected
    }
    ready = true
    installListeners()
  })
  render()
  if (settings.boardId) {
    showUpdating()
    requestRefresh()
  }
}

if (globalThis.chrome?.windows) {
  init().catch(error => {
    $('dashboard').hidden = false
    applyStatus('Не удалось открыть панель. ' + error.message, true)
  })
}
