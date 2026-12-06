import { clamp, clock, formatSize, extractNoteTags, joinTags, formatDateTime } from './utils.js'
import { ThumbManager } from './thumbs.js'

if (navigator.platform.includes('Mac')) document.documentElement.classList.add('mac')
const $ = id => document.getElementById(id)
const api = window.takepick
api.onFullscreen(active => document.documentElement.classList.toggle('window-fullscreen', active))

const video = $('video')
let clips = [], selected, busy = false, generation = 0
let pendingWrite = Promise.resolve(), writeError
let editTimer, pendingEdit
const compatible = new Set()
const undoStacks = new Map()
const rates = [1, 1.5, 2, 0.5]
let rateIndex = 0

const duration = () => Number.isFinite(video.duration) ? video.duration : 0
const outPoint = () => Math.min(selected?.end ?? duration(), duration())
const hasSelection = () => !!selected && duration() > 0 &&
  (selected.start > 0.0005 || outPoint() < duration() - 0.0005)

// Theme preference: auto -> light -> dark
const themeModes = ['auto', 'light', 'dark']
const themeLabels = { auto: '主题：跟随系统', light: '主题：浅色', dark: '主题：深色' }
function applyTheme(mode) {
  const valid = themeModes.includes(mode) ? mode : 'auto'
  if (valid === 'auto') delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = valid
  $('themeToggle').title = themeLabels[valid]
  $('themeToggle').dataset.mode = valid
}
applyTheme(localStorage.getItem('theme') || 'auto')
$('themeToggle').onclick = () => {
  const current = $('themeToggle').dataset.mode || 'auto'
  const next = themeModes[(themeModes.indexOf(current) + 1) % themeModes.length]
  localStorage.setItem('theme', next)
  applyTheme(next)
}

let feedbackTimer
function updateFeedbackLifetime() {
  clearTimeout(feedbackTimer)
  if (!busy && !$('dismiss').hidden) return
  if (!busy) feedbackTimer = setTimeout(() => { $('feedback').hidden = true }, 5000)
}
$('dismiss').onclick = () => { $('feedback').hidden = true }

function status(message, error = false) {
  $('feedback').hidden = false
  $('dismiss').hidden = !error
  $('status').textContent = message
  $('status').classList.toggle('error', error)
  updateFeedbackLifetime()
}
function fail(error) {
  status(String(error.message || error).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), true)
}

const thumbs = new ThumbManager($('items'), id => clips.some(c => c.id === id))

// Sidebar resizer
const divider = $('divider')
function setSidebarWidth(px) {
  const width = Math.round(clamp(px, 212, window.innerWidth - 400))
  document.documentElement.style.setProperty('--sidebar-width', width + 'px')
  divider.setAttribute('aria-valuenow', width)
}
const storedWidth = Number(localStorage.getItem('sidebarWidth'))
if (storedWidth > 0) setSidebarWidth(storedWidth)
new ResizeObserver(() => {
  divider.setAttribute('aria-valuemin', 212)
  divider.setAttribute('aria-valuemax', window.innerWidth - 400)
  divider.setAttribute('aria-valuenow', $('library').offsetWidth)
}).observe($('library'))
divider.onpointerdown = event => {
  if (event.button !== 0 || !event.isPrimary) return
  event.preventDefault()
  divider.setPointerCapture(event.pointerId)
  divider.classList.add('dragging')
}
divider.onpointermove = event => {
  if (divider.hasPointerCapture(event.pointerId)) setSidebarWidth(event.clientX)
}
divider.onlostpointercapture = () => {
  divider.classList.remove('dragging')
  localStorage.setItem('sidebarWidth', $('library').offsetWidth)
}
divider.ondblclick = () => {
  document.documentElement.style.removeProperty('--sidebar-width')
  localStorage.removeItem('sidebarWidth')
}
divider.onkeydown = event => {
  if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return
  event.preventDefault()
  setSidebarWidth($('library').offsetWidth + (event.key === 'ArrowLeft' ? -16 : 16))
  localStorage.setItem('sidebarWidth', $('library').offsetWidth)
}

// Undo history per clip
function pushUndo(clip) {
  if (!clip) return
  const stack = undoStacks.get(clip.id) || []
  const snapshot = { start: clip.start, end: clip.end, cuts: [...(clip.cuts || [])] }
  const prev = stack[stack.length - 1]
  if (prev && prev.start === snapshot.start && prev.end === snapshot.end &&
      prev.cuts.length === snapshot.cuts.length && prev.cuts.every((v, i) => v === snapshot.cuts[i])) return
  stack.push(snapshot)
  if (stack.length > 30) stack.shift()
  undoStacks.set(clip.id, stack)
}
function undoEdit() {
  if (!selected) return
  const stack = undoStacks.get(selected.id)
  if (!stack?.length) return
  const prev = stack.pop()
  video.pause()
  video.currentTime = prev.start
  edit(prev, { immediate: true, recordUndo: false })
  status('已撤销上一步调整')
}

// Trackpad pinch zoom selection (debounced persistence)
const trimTrack = $('trimTrack')
let trimDrag
function pinchSelection(event) {
  if (!event.ctrlKey || !selected || !duration()) return
  event.preventDefault()
  if (busy || trimDrag || video.error || !event.deltaY) return
  const total = duration(), start = selected.start, end = outPoint()
  const factor = Math.exp(-event.deltaY * (event.deltaMode === 1 ? 0.12 : 0.012))
  const length = clamp((end - start) * factor, Math.min(0.001, total), total)
  const left = clamp((start + end - length) / 2, 0, total - length)
  const right = Math.min(total, left + length)
  if (left === start && right === end) return
  video.pause()
  if (video.currentTime < left || video.currentTime > right) video.currentTime = left
  edit({ start: left, end: right >= total ? null : right }, { immediate: false, recordUndo: false })
}
for (const target of [$('ruler'), $('segments')]) target.addEventListener('wheel', pinchSelection, { passive: false })

async function showMetadata(clip, version) {
  const list = $('metadata')
  list.replaceChildren()
  try {
    const data = await api.metadata(clip.id)
    if (version !== generation) return
    const size = formatSize(data.size)
    const timeLabel = data.recordedSource === 'file' ? '文件时间' : '拍摄时间'
    const timeText = formatDateTime(data.recordedAt)
    const timeFull = formatDateTime(data.recordedAt, { seconds: true })
    for (const [label, value, tip] of [
      ['分辨率', data.resolution],
      ['帧率', data.fps && data.fps + ' fps'],
      ['格式', [data.format, data.codec].filter(Boolean).join(' / ')],
      ['文件大小', size],
      [timeLabel, timeText, timeFull],
      ['拍摄设备', data.device]
    ]) {
      if (!value) continue
      const item = document.createElement('span')
      item.textContent = value
      item.title = label + '：' + (tip || value)
      list.append(item)
    }
    if (data.hdr) {
      const badge = document.createElement('span')
      badge.className = 'badge-hdr'
      badge.textContent = 'HDR'
      badge.title = '检测到 HDR 素材，导出重编码为 H.264 8-bit 时建议另存为新文件或使用快速无损切分'
      list.append(badge)
    }
  } catch {
    if (version === generation) list.textContent = '无法读取原文件信息'
  }
}

// Trim track pointer drag
function pointTime(clientX) {
  const box = trimTrack.getBoundingClientRect()
  return clamp((clientX - box.left) / box.width, 0, 1) * duration()
}
trimTrack.onpointerdown = event => {
  if (event.button !== 0 || !event.isPrimary || trimDrag || busy || !selected || !duration() || video.error) return
  event.preventDefault()
  const start = selected.start, end = outPoint(), anchor = pointTime(event.clientX)
  const whole = start === 0 && end === duration()
  const mode = event.shiftKey ? 'draw' : event.target.dataset.edge ||
    (event.target === $('trimBand') && !whole ? 'move' : 'draw')
  trimDrag = { id: event.pointerId, mode, anchor, clientX: event.clientX, start, end, moved: false, previousTime: video.currentTime }
  video.pause()
  trimTrack.setPointerCapture(event.pointerId)
}
function updateDrag(event) {
  const drag = trimDrag
  if (!drag || drag.id !== event.pointerId) return
  if (!drag.moved && Math.abs(event.clientX - drag.clientX) < 2) return
  drag.moved = true
  const time = pointTime(event.clientX), total = duration()
  const box = trimTrack.getBoundingClientRect()
  const delta = (event.clientX - drag.clientX) * total / box.width
  const start = selected.start, end = outPoint()
  const gap = Math.min(0.001, end - start)
  let preview
  switch (drag.mode) {
    case 'start':
      drag.start = clamp(start + delta, 0, end - gap)
      preview = drag.start
      break
    case 'end':
      drag.end = clamp(end + delta, start + gap, total)
      preview = drag.end
      break
    case 'move': {
      const shift = clamp(delta, -start, total - end)
      drag.start = start + shift
      drag.end = end + shift
      preview = clamp(drag.anchor + shift, 0, total)
      break
    }
    case 'draw':
      drag.start = Math.min(time, drag.anchor)
      drag.end = Math.max(time, drag.anchor)
      preview = time
      break
  }
  if (video.currentTime !== preview) video.currentTime = preview
  controls()
}
trimTrack.onpointermove = updateDrag

function finishDrag(commit) {
  const drag = trimDrag
  if (!drag) return
  trimDrag = null
  if (trimTrack.hasPointerCapture(drag.id)) trimTrack.releasePointerCapture(drag.id)
  if (commit && drag.moved && drag.end > drag.start) {
    edit({ start: drag.start, end: drag.end === duration() ? null : drag.end })
  } else {
    if (drag.moved && duration()) video.currentTime = drag.previousTime
    controls()
  }
}
trimTrack.onpointerup = event => {
  if (event.pointerId !== trimDrag?.id) return
  updateDrag(event)
  finishDrag(true)
}
trimTrack.onlostpointercapture = trimTrack.onpointercancel = event => {
  if (event.pointerId === trimDrag?.id) finishDrag(false)
}
window.addEventListener('blur', () => finishDrag(false))

// Sidebar rendering (structural rebuild vs lightweight state sync)
function clipRow(clip) {
  const row = document.createElement('button')
  row.className = 'item' + (clip.id === selected?.id ? ' active' : '')
  row.dataset.id = clip.id
  row.disabled = busy
  const format = document.createElement('span')
  format.className = 'format'
  format.textContent = clip.name.split('.').pop().toUpperCase()
  const info = document.createElement('span')
  info.className = 'item-text'
  const name = document.createElement('strong')
  name.textContent = clip.name
  info.append(name)
  const tags = extractNoteTags(clip.note)
  if (tags.length) {
    const tagRow = document.createElement('span')
    tagRow.className = 'item-tags'
    for (const tag of tags) {
      const pill = document.createElement('small')
      pill.textContent = tag
      tagRow.append(pill)
    }
    info.append(tagRow)
  }
  thumbs.observe(format, clip.id)
  row.append(format, info)
  row.title = clip.path
  row.onclick = () => { if (clip !== selected) select(clip) }
  return row
}

const collapsed = new Set()
const searchCollapsed = new Set()
const folderOrder = new Intl.Collator('zh-CN', { numeric: true })
const sortLabels = { name: '文件名', updatedAt: '编辑时间', tag: '标签名' }
const defaultSortDir = { name: 'asc', updatedAt: 'desc', tag: 'asc' }
let sortBy = sortLabels[localStorage.getItem('sortBy')] ? localStorage.getItem('sortBy') : 'name'
let sortDir = ['asc', 'desc'].includes(localStorage.getItem('sortDir')) ? localStorage.getItem('sortDir') : defaultSortDir[sortBy]

function closeSortPopover({ restoreFocus = false } = {}) {
  const popover = $('sortPopover')
  if (popover.hidden) return
  popover.hidden = true
  $('sortToggle').setAttribute('aria-expanded', 'false')
  if (restoreFocus) $('sortToggle').focus()
}

function syncSortUI() {
  const arrow = sortDir === 'asc' ? '↑' : '↓'
  $('sortToggle').title = '排序：' + sortLabels[sortBy] + ' ' + arrow
  $('sortToggle').classList.toggle('active', sortBy !== 'name' || sortDir !== 'asc')
  for (const btn of $('sortPopover').querySelectorAll('[data-sort]')) {
    const active = btn.dataset.sort === sortBy
    btn.setAttribute('aria-checked', String(active))
    btn.querySelector('.sort-dir').textContent = active ? arrow : ''
  }
}

$('sortToggle').onclick = () => {
  const popover = $('sortPopover')
  if (popover.hidden) {
    syncSortUI()
    popover.hidden = false
    $('sortToggle').setAttribute('aria-expanded', 'true')
  } else closeSortPopover()
}
for (const btn of $('sortPopover').querySelectorAll('[data-sort]')) {
  btn.onclick = () => {
    const next = btn.dataset.sort
    if (next === sortBy) sortDir = sortDir === 'asc' ? 'desc' : 'asc'
    else { sortBy = next; sortDir = defaultSortDir[next] }
    localStorage.setItem('sortBy', sortBy)
    localStorage.setItem('sortDir', sortDir)
    syncSortUI()
    closeSortPopover()
    renderList()
  }
}
syncSortUI()

function compareClips(a, b) {
  const dir = sortDir === 'asc' ? 1 : -1
  if (sortBy === 'updatedAt') {
    const diff = (a.updatedAt || 0) - (b.updatedAt || 0)
    return diff ? diff * dir : folderOrder.compare(a.name, b.name)
  }
  if (sortBy === 'tag') {
    const ta = extractNoteTags(a.note)[0] || ''
    const tb = extractNoteTags(b.note)[0] || ''
    if (ta && !tb) return -1
    if (!ta && tb) return 1
    if (ta && tb) {
      const cmp = folderOrder.compare(ta, tb)
      if (cmp) return cmp * dir
    }
    return folderOrder.compare(a.name, b.name)
  }
  return folderOrder.compare(a.name, b.name) * dir
}

const UNTAGGED_FILTER = '__untagged__'
let activeNoteFilter = ''
let cachedNoteStats = { counts: new Map(), untagged: 0 }

function closeNoteFilterPopover({ restoreFocus = false } = {}) {
  const popover = $('noteFilterPopover')
  if (popover.hidden) return
  popover.hidden = true
  $('noteFilterToggle').setAttribute('aria-expanded', 'false')
  if (restoreFocus) $('noteFilterToggle').focus()
}

function openNoteFilterPopover() {
  if ($('noteFilters').hidden) return
  $('noteFilterSearch').value = ''
  renderNoteFilterOptions()
  $('noteFilterPopover').hidden = false
  $('noteFilterToggle').setAttribute('aria-expanded', 'true')
  $('noteFilterSearch').focus()
}

function noteFilterOption(label, count, value) {
  const button = document.createElement('button')
  button.type = 'button'
  button.role = 'option'
  button.className = 'filter-option'
  button.dataset.tag = value
  button.setAttribute('aria-selected', String(activeNoteFilter === value))
  button.title = label + '（' + count + '）'
  button.innerHTML = '<svg class="opt-check" viewBox="0 0 20 20" aria-hidden="true"><path d="m4.5 10.5 3.5 3.5 7.5-8"/></svg>'
  const text = document.createElement('span')
  text.className = 'opt-label'
  text.textContent = label
  const badge = document.createElement('small')
  badge.textContent = count
  button.append(text, badge)
  button.onclick = () => {
    activeNoteFilter = (value === '' || activeNoteFilter === value) ? '' : value
    closeNoteFilterPopover()
    searchCollapsed.clear()
    renderList()
  }
  return button
}

function renderNoteFilterOptions() {
  const list = $('noteFilterList')
  const { counts, untagged } = cachedNoteStats
  const q = $('noteFilterSearch').value.trim().toLowerCase()
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || folderOrder.compare(a[0], b[0]))
  const nodes = []
  if (!q) {
    nodes.push(noteFilterOption('全部素材', clips.length, ''))
    if (untagged) nodes.push(noteFilterOption('未打标签', untagged, UNTAGGED_FILTER))
    const sep = document.createElement('div')
    sep.className = 'filter-sep'
    sep.setAttribute('aria-hidden', 'true')
    nodes.push(sep)
    for (const [tag, count] of sorted) nodes.push(noteFilterOption(tag, count, tag))
  } else {
    for (const [tag, count] of sorted) {
      if (tag.toLowerCase().includes(q)) nodes.push(noteFilterOption(tag, count, tag))
    }
    if (untagged && '未打标签'.includes(q)) nodes.push(noteFilterOption('未打标签', untagged, UNTAGGED_FILTER))
    if (!nodes.length) {
      const empty = document.createElement('p')
      empty.className = 'filter-empty'
      empty.textContent = '没有匹配的标签'
      nodes.push(empty)
    }
  }
  list.replaceChildren(...nodes)
}

function renderNoteFilters() {
  const bar = $('noteFilters')
  const counts = new Map()
  let untagged = 0
  for (const clip of clips) {
    const tags = extractNoteTags(clip.note)
    if (!tags.length) { untagged++; continue }
    for (const tag of tags) counts.set(tag, (counts.get(tag) || 0) + 1)
  }
  cachedNoteStats = { counts, untagged }
  if (!counts.size) {
    activeNoteFilter = ''
    closeNoteFilterPopover()
    bar.hidden = true
    return
  }
  if (activeNoteFilter === UNTAGGED_FILTER && !untagged) activeNoteFilter = ''
  else if (activeNoteFilter && activeNoteFilter !== UNTAGGED_FILTER && !counts.has(activeNoteFilter)) activeNoteFilter = ''

  const trigger = $('noteFilterToggle')
  const active = Boolean(activeNoteFilter)
  trigger.classList.toggle('active', active)
  $('noteFilterClear').hidden = !active
  if (!active) {
    $('noteFilterLabel').textContent = '按标签筛选'
    $('noteFilterCount').textContent = counts.size + ' 项'
  } else if (activeNoteFilter === UNTAGGED_FILTER) {
    $('noteFilterLabel').textContent = '未打标签'
    $('noteFilterCount').textContent = untagged
  } else {
    $('noteFilterLabel').textContent = activeNoteFilter
    $('noteFilterCount').textContent = counts.get(activeNoteFilter)
  }
  bar.hidden = false
  if (!$('noteFilterPopover').hidden) renderNoteFilterOptions()
}

$('noteFilterToggle').onclick = () => {
  if ($('noteFilterPopover').hidden) openNoteFilterPopover()
  else closeNoteFilterPopover()
}
$('noteFilterClear').onclick = () => {
  activeNoteFilter = ''
  closeNoteFilterPopover()
  searchCollapsed.clear()
  renderList()
}
$('noteFilterSearch').oninput = renderNoteFilterOptions
$('noteFilterSearch').onkeydown = event => {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Enter') {
    const first = $('noteFilterList').querySelector('.filter-option')
    if (first) { event.preventDefault(); first.click() }
  } else if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    closeNoteFilterPopover({ restoreFocus: true })
  }
}

function renderFolders(parent, branch, closed) {
  const dir = sortDir === 'asc' ? 1 : -1
  const groups = [...branch.children.values()].sort((a, b) => {
    if (sortBy === 'updatedAt') {
      const diff = (a.latest || 0) - (b.latest || 0)
      if (diff) return diff * dir
    }
    return folderOrder.compare(a.name, b.name)
  })
  for (const group of groups) {
    const details = document.createElement('details')
    details.className = 'folder'
    details.dataset.folder = group.path
    details.open = !closed.has(group.path)
    const summary = document.createElement('summary')
    summary.title = group.path
    const label = document.createElement('span')
    label.textContent = group.name
    const count = document.createElement('small')
    count.textContent = group.count
    summary.append(label, count)
    summary.onclick = () => {
      if (details.open) closed.add(group.path)
      else closed.delete(group.path)
    }
    const children = document.createElement('div')
    children.className = 'folder-contents'
    renderFolders(children, group, closed)
    details.append(summary, children)
    parent.append(details)
  }
  for (const clip of [...branch.clips].sort(compareClips)) parent.append(clipRow(clip))
}

function renderList() {
  renderNoteFilters()
  const query = $('search').value.trim().toLowerCase()
  const filtering = Boolean(query || activeNoteFilter)
  const tree = { children: new Map(), clips: [] }
  let matches = 0
  for (const clip of clips) {
    if (activeNoteFilter) {
      const tags = extractNoteTags(clip.note)
      if (activeNoteFilter === UNTAGGED_FILTER ? tags.length > 0 : !tags.includes(activeNoteFilter)) continue
    }
    const folderName = clip.folders.map(f => f.name).join('/')
    if (query && !(folderName + '/' + clip.name + ' ' + clip.note).toLowerCase().includes(query)) continue
    matches++
    let branch = tree
    for (const folder of clip.folders) {
      if (!branch.children.has(folder.path)) {
        branch.children.set(folder.path, { ...folder, count: 0, latest: 0, children: new Map(), clips: [] })
      }
      branch = branch.children.get(folder.path)
      branch.count++
      branch.latest = Math.max(branch.latest, clip.updatedAt || 0)
    }
    branch.clips.push(clip)
  }
  thumbs.disconnect()
  $('items').replaceChildren()
  renderFolders($('items'), tree, filtering ? searchCollapsed : collapsed)
  if (!matches && filtering) {
    const hint = document.createElement('p')
    hint.textContent = '没有匹配的素材'
    $('items').append(hint)
  }
  $('total').textContent = clips.length
}

function syncSidebarState() {
  const activeId = selected?.id
  for (const row of $('items').querySelectorAll('.item')) {
    row.classList.toggle('active', row.dataset.id === activeId)
    row.disabled = busy
  }
  if (selected?.folders) {
    for (const folder of selected.folders) {
      const details = $('items').querySelector('details[data-folder="' + CSS.escape(folder.path) + '"]')
      if (details && !details.open) details.open = true
    }
  }
}

function syncActiveNote(clip) {
  const row = $('items').querySelector('.item[data-id="' + CSS.escape(clip.id) + '"]')
  if (!row) return
  const info = row.querySelector('.item-text')
  let tagRow = info.querySelector('.item-tags')
  const tags = extractNoteTags(clip.note)
  if (tags.length) {
    if (!tagRow) {
      tagRow = document.createElement('span')
      tagRow.className = 'item-tags'
      info.append(tagRow)
    }
    tagRow.replaceChildren(...tags.map(tag => {
      const pill = document.createElement('small')
      pill.textContent = tag
      return pill
    }))
  } else if (tagRow) {
    tagRow.remove()
  }
}

function renderClipTags(clip) {
  const container = $('clipTags')
  const tags = extractNoteTags(clip?.note)
  container.replaceChildren(...tags.map(tag => {
    const token = document.createElement('span')
    token.className = 'tag-token'
    const label = document.createElement('span')
    label.textContent = tag
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.textContent = '×'
    remove.title = '移除标签「' + tag + '」'
    remove.setAttribute('aria-label', '移除标签 ' + tag)
    remove.disabled = busy
    remove.onclick = () => removeClipTag(tag)
    token.append(label, remove)
    return token
  }))
  $('clipNote').placeholder = tags.length ? '继续添加标签…' : '添加标签，按回车或空格分隔…'
}

function saveClipTags(tags) {
  if (!selected) return
  const next = joinTags(tags)
  edit({ note: next }, { immediate: true, recordUndo: false })
  renderClipTags(selected)
  syncActiveNote(selected)
  if (activeNoteFilter || sortBy === 'tag' || sortBy === 'updatedAt') renderList()
  else renderNoteFilters()
}

function addClipTags(raw) {
  if (!selected) return false
  const incoming = extractNoteTags(raw)
  if (!incoming.length) return false
  const current = extractNoteTags(selected.note)
  const merged = [...current]
  for (const tag of incoming) {
    if (!merged.includes(tag)) merged.push(tag)
  }
  saveClipTags(merged)
  return true
}

function removeClipTag(tag) {
  if (!selected || busy) return
  const next = extractNoteTags(selected.note).filter(t => t !== tag)
  saveClipTags(next)
}

// Segments & cut markers
function segmentIndex() {
  if (!selected?.cuts?.length) return -1
  const boundaries = [0, ...selected.cuts, duration()]
  const index = boundaries.indexOf(selected.start)
  return boundaries[index + 1] === outPoint() ? index : -1
}

function chooseSegment(index, cuts = selected.cuts) {
  video.pause()
  const start = index === 0 ? 0 : cuts[index - 1]
  video.currentTime = start
  edit({ cuts, start, end: cuts[index] ?? null })
}

function renderCutMarkers() {
  const container = $('cutMarkers')
  container.replaceChildren()
  const total = duration()
  if (!total || !selected?.cuts?.length) return
  for (const cut of selected.cuts) {
    const line = document.createElement('i')
    line.className = 'cut-line'
    line.style.left = clamp(100 * cut / total, 0, 100) + '%'
    container.append(line)
  }
}

function renderSegments() {
  const group = $('segments')
  group.replaceChildren()
  renderCutMarkers()
  group.hidden = !duration() || !selected?.cuts?.length
  if (group.hidden) return
  const active = segmentIndex()
  for (const [i, start] of [0, ...selected.cuts].entries()) {
    const button = document.createElement('button')
    button.textContent = '片段 ' + (i + 1)
    button.title = clock(start) + ' – ' + clock(selected.cuts[i] ?? duration())
    button.setAttribute('aria-pressed', String(i === active))
    button.disabled = busy
    button.onclick = () => {
      chooseSegment(i)
      group.querySelector('[aria-pressed="true"]')?.focus()
    }
    if (i !== active) {
      group.append(button)
      continue
    }
    const chip = document.createElement('span')
    chip.className = 'selected-segment'
    const undo = document.createElement('button')
    undo.className = 'undo-split'
    undo.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m7 3.5-4 4 4 4M3.5 7.5H11a4.5 4.5 0 0 1 0 9H9"/></svg>'
    undo.title = '取消切分，' + (i === 0 ? '与后一段合并' : '与前一段合并')
    undo.setAttribute('aria-label', button.textContent + '：' + undo.title)
    undo.disabled = busy
    undo.onclick = () => {
      const boundary = Math.max(0, i - 1)
      const cuts = selected.cuts.filter((_, index) => index !== boundary)
      chooseSegment(boundary, cuts)
      const focusTarget = group.querySelector('[aria-pressed="true"]') || $('play')
      focusTarget.focus()
    }
    chip.append(button, undo)
    group.append(chip)
  }
}

function controls() {
  const ready = !!selected && duration() > 0 && !video.error
  for (const id of ['play', 'seek', 'newFile', 'mute', 'rate']) $(id).disabled = busy || !ready
  const time = video.currentTime
  $('split').disabled = busy || !ready || time < 0.001 || duration() - time < 0.001 ||
    !!selected?.cuts?.some(cut => Math.abs(cut - time) < 0.001)
  $('capture').disabled = busy || !ready || video.seeking || video.readyState < 2
  $('overwrite').disabled = busy || !ready || !/\.(mp4|m4v|mov)$/i.test(selected?.name || '')
  for (const id of ['renameBtn', 'remove', 'trash', 'reveal', 'importFiles', 'importFolder', 'firstImport', 'makeProxy']) $(id).disabled = busy
  $('renameBtn').disabled = busy || !selected
  $('clipNote').disabled = busy || !selected
  for (const btn of $('clipTags').querySelectorAll('button')) btn.disabled = busy
  const total = duration() || 1
  $('seek').max = total
  $('seek').value = video.currentTime || 0
  $('position').textContent = clock(video.currentTime)
  $('duration').textContent = clock(duration())
  const start = trimDrag?.start ?? selected?.start ?? 0, end = trimDrag?.end ?? outPoint()
  const fullRange = start === 0 && end === total
  $('rangeLabel').hidden = !ready || fullRange
  $('rangeLabel').textContent = '选区  ' + clock(start) + ' – ' + clock(end)
  $('resetRange').hidden = !ready || fullRange
  $('resetRange').disabled = busy
  const band = $('trimBand')
  band.hidden = !ready
  band.style.left = (100 * start / total) + '%'
  band.style.right = (100 * (1 - end / total)) + '%'
  band.classList.toggle('full', fullRange)
  const playhead = $('playhead')
  playhead.hidden = !ready
  if (ready) playhead.style.left = clamp(100 * (video.currentTime || 0) / total, 0, 100) + '%'
  $('play').textContent = video.paused ? '▶' : 'Ⅱ'
  $('mute').classList.toggle('muted', video.muted)
  $('rate').textContent = rates[rateIndex] + '×'
}

function select(clip, { rebuild = false } = {}) {
  endRename()
  flushEdit()
  finishDrag(false)
  video.pause()
  $('more').open = false
  selected = clip
  for (const folder of clip?.folders || []) collapsed.delete(folder.path)
  generation++
  $('empty').hidden = !!clip
  $('editor').hidden = !clip
  $('viewerMessage').hidden = true
  if (clip) {
    showMetadata(clip, generation)
    $('name').textContent = clip.name
    $('filePath').textContent = clip.path
    $('clipNote').value = ''
    renderClipTags(clip)
    video.src = 'clip://' + (compatible.has(clip.id) ? 'proxy/' : 'source/') + clip.id + '?v=' + generation
    video.playbackRate = rates[rateIndex]
  } else {
    video.removeAttribute('src')
    $('clipNote').value = ''
    renderClipTags(null)
  }
  video.load()
  renderSegments()
  if (rebuild) renderList()
  else syncSidebarState()
  controls()
}

// Debounced latest-wins persistence
function commitPending(entry) {
  if (!entry) return
  const { id, snapshot } = entry
  pendingWrite = pendingWrite.then(async () => {
    try {
      await api.edit(id, snapshot)
      writeError = undefined
    } catch (error) {
      writeError = error
      fail(error)
    }
  })
}

function flushEdit() {
  if (!pendingEdit) return
  clearTimeout(editTimer)
  const entry = pendingEdit
  pendingEdit = null
  commitPending(entry)
}
window.addEventListener('beforeunload', flushEdit)

function edit(values, { immediate = true, recordUndo = true } = {}) {
  if (!selected) return
  const clip = selected
  if (recordUndo && ('start' in values || 'end' in values || 'cuts' in values)) pushUndo(clip)
  Object.assign(clip, values, { updatedAt: Date.now() })
  const snapshot = { start: clip.start, end: clip.end, cuts: clip.cuts, note: clip.note }
  renderSegments()
  controls()
  if (immediate) {
    if (pendingEdit && pendingEdit.id !== clip.id) flushEdit()
    clearTimeout(editTimer)
    pendingEdit = null
    commitPending({ id: clip.id, snapshot })
  } else {
    if (pendingEdit && pendingEdit.id !== clip.id) flushEdit()
    pendingEdit = { id: clip.id, snapshot }
    clearTimeout(editTimer)
    editTimer = setTimeout(flushEdit, 180)
  }
}

async function task(fn, cancellable = false) {
  if (busy) return
  flushEdit()
  finishDrag(false)
  busy = true
  $('cancel').hidden = !cancellable
  renderSegments()
  syncSidebarState()
  controls()
  try {
    await pendingWrite
    if (writeError) throw writeError
    await fn()
  } catch (error) { fail(error) }
  finally {
    busy = false
    renderSegments()
    $('cancel').hidden = true
    updateFeedbackLifetime()
    syncSidebarState()
    controls()
  }
}

function applyImportResult(result) {
  if (!result) { status('已取消导入'); return }
  clips = result.clips
  $('search').value = ''
  activeNoteFilter = ''
  select(clips.find(c => c.id === (result.first || selected?.id)) || clips[0], { rebuild: true })
  status('已导入 ' + result.added + ' 条，重复 ' + result.duplicate + ' 条' + (result.skipped ? '，无法读取 ' + result.skipped + ' 项' : ''))
}

function pick(kind) {
  task(async () => {
    status('正在导入…')
    applyImportResult(await api.import(kind))
  })
}

// Drag & drop import
let dragDepth = 0
window.addEventListener('dragenter', event => {
  if (!event.dataTransfer?.types?.includes('Files')) return
  event.preventDefault()
  dragDepth++
  if (!busy) $('dropOverlay').hidden = false
})
window.addEventListener('dragover', event => {
  if (!event.dataTransfer?.types?.includes('Files')) return
  event.preventDefault()
  event.dataTransfer.dropEffect = 'copy'
})
window.addEventListener('dragleave', event => {
  if (!event.dataTransfer?.types?.includes('Files')) return
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) $('dropOverlay').hidden = true
})
window.addEventListener('drop', event => {
  dragDepth = 0
  $('dropOverlay').hidden = true
  if (!event.dataTransfer?.files?.length) return
  event.preventDefault()
  const paths = [...event.dataTransfer.files].map(file => api.getPathForFile(file)).filter(Boolean)
  if (!paths.length) return
  task(async () => {
    status('正在导入…')
    applyImportResult(await api.importPaths(paths))
  })
})

$('search').oninput = () => { searchCollapsed.clear(); renderList() }
$('importFiles').onclick = $('firstImport').onclick = () => pick('files')
$('importFolder').onclick = () => pick('folder')
$('tagEditor').onclick = event => {
  if (!event.target.closest('button') && !busy && selected) $('clipNote').focus()
}
$('clipNote').onkeydown = event => {
  if (!selected || event.isComposing || event.keyCode === 229) return
  const val = $('clipNote').value
  if (['Enter', ',', '，', '、', ';', '；', ' '].includes(event.key)) {
    if (val.trim()) {
      event.preventDefault()
      addClipTags(val)
      $('clipNote').value = ''
    } else if (event.key === 'Enter') {
      event.preventDefault()
    }
  } else if (event.key === 'Backspace' && !val) {
    const tags = extractNoteTags(selected.note)
    if (tags.length) {
      event.preventDefault()
      saveClipTags(tags.slice(0, -1))
    }
  }
}
$('clipNote').oninput = () => {
  if (!selected) return
  const val = $('clipNote').value
  if (/[,，、;；\r\n]/.test(val)) {
    const parts = val.split(/[,，、;；\r\n]+/)
    const tail = parts.pop() || ''
    if (parts.some(p => p.trim())) {
      addClipTags(parts.join(','))
      $('clipNote').value = tail
    }
  }
}
$('clipNote').onblur = () => {
  if (selected && $('clipNote').value.trim()) {
    addClipTags($('clipNote').value)
    $('clipNote').value = ''
  }
  flushEdit()
}
$('seek').oninput = () => {
  if (hasSelection()) video.pause()
  video.currentTime = Number($('seek').value)
}
$('mute').onclick = () => {
  video.muted = !video.muted
  controls()
}
$('rate').onclick = () => {
  rateIndex = (rateIndex + 1) % rates.length
  video.playbackRate = rates[rateIndex]
  controls()
}
$('resetRange').onclick = () => {
  if (!selected || !duration()) return
  edit({ start: 0, end: null })
}
$('split').onclick = () => {
  video.pause()
  const time = video.currentTime
  const cuts = [...(selected.cuts || []), time].sort((a, b) => a - b)
  edit({ cuts, start: time, end: cuts[cuts.indexOf(time) + 1] ?? null })
}
$('capture').onclick = () => {
  video.pause()
  const time = video.currentTime, id = selected.id
  task(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    canvas.getContext('2d').drawImage(video, 0, 0)
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
    if (!blob) throw new Error('无法读取当前视频帧')
    const target = await api.capture(id, time, await blob.arrayBuffer())
    status(target ? '截图已保存到 ' + target : '已取消截图')
  })
}
$('play').onclick = () => {
  if (!video.paused) { video.pause(); return }
  if (hasSelection() && (video.currentTime < selected.start || video.currentTime >= outPoint() - 0.001)) {
    video.currentTime = selected.start
  }
  video.playbackRate = rates[rateIndex]
  video.play().catch(fail)
}
video.ontimeupdate = controls
let playbackFrame
function stopAtSegmentEnd() {
  if (video.paused) return
  if (hasSelection() && video.currentTime >= outPoint()) {
    video.pause()
    video.currentTime = outPoint()
  } else playbackFrame = requestAnimationFrame(stopAtSegmentEnd)
}
video.onplay = () => { controls(); stopAtSegmentEnd() }
video.onpause = () => { cancelAnimationFrame(playbackFrame); controls() }
video.onseeking = video.onseeked = video.onloadeddata = controls
video.ondurationchange = controls
video.onloadedmetadata = () => {
  if (selected && duration()) {
    video.playbackRate = rates[rateIndex]
    if (selected.start >= duration() || (selected.end !== null && selected.end > duration() + 0.001)) edit({ start: 0, end: null }, { recordUndo: false })
    if (selected.cuts?.some(cut => cut >= duration())) edit({ cuts: selected.cuts.filter(cut => cut < duration()) }, { recordUndo: false })
    renderSegments()
    video.currentTime = selected.start
    $('viewerMessage').hidden = true
  }
  controls()
}
video.onerror = () => {
  if (!selected) return
  $('viewerMessage').hidden = false
  $('mediaError').textContent = '无法直接播放，请确认文件仍在原位置，或生成兼容预览。'
  controls()
}
$('makeProxy').onclick = () => task(async () => {
  const clip = selected
  status('正在生成兼容预览…')
  await api.proxy(clip.id)
  compatible.add(clip.id)
  select(clip)
  status('兼容预览已就绪')
}, true)

document.addEventListener('pointerdown', event => {
  const target = event.target
  if ($('more').open && !$('more').contains(target)) $('more').open = false
  if (!$('noteFilterPopover').hidden && !$('noteFilters').contains(target)) closeNoteFilterPopover()
  if (!$('sortPopover').hidden && !$('sortMenu').contains(target)) closeSortPopover()
  if (renaming && !$('renameBox').contains(target)) commitRename()
  if (document.activeElement === $('clipNote') && !$('tagEditor').contains(target)) {
    if (selected && $('clipNote').value.trim()) {
      addClipTags($('clipNote').value)
      $('clipNote').value = ''
    }
    $('clipNote').blur()
  }
}, true)
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && $('more').open) {
    $('more').open = false
    $('more').querySelector('summary').focus()
  } else if (event.key === 'Escape' && !$('noteFilterPopover').hidden) {
    closeNoteFilterPopover({ restoreFocus: true })
  } else if (event.key === 'Escape' && !$('sortPopover').hidden) {
    closeSortPopover({ restoreFocus: true })
  }
})
// Inline file rename (preserves original file extension)
let renaming = false
function splitFileName(name) {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? { base: name.slice(0, dot), ext: name.slice(dot) } : { base: name, ext: '' }
}
function endRename() {
  renaming = false
  $('renameBox').hidden = true
  $('name').hidden = false
  $('renameBtn').hidden = false
}
function startRename() {
  if (busy || !selected || renaming) return
  $('more').open = false
  const { base, ext } = splitFileName(selected.name)
  renaming = true
  $('name').hidden = true
  $('renameBtn').hidden = true
  $('renameBox').hidden = false
  $('renameInput').value = base
  $('renameExt').textContent = ext
  $('renameInput').focus()
  $('renameInput').select()
}
function commitRename() {
  if (!renaming || !selected) return
  const clip = selected
  const { base } = splitFileName(clip.name)
  const nextBase = $('renameInput').value.trim()
  endRename()
  if (nextBase === base) return
  if (!nextBase) {
    fail(new Error('文件名不能为空'))
    return
  }
  task(async () => {
    const result = await api.rename(clip.id, nextBase)
    clips = result.clips
    selected = clips.find(c => c.id === result.id) || selected
    if (selected) {
      $('name').textContent = selected.name
      $('filePath').textContent = selected.path
    }
    renderList()
    syncSidebarState()
    status('已重命名为 ' + selected.name)
  })
}
$('name').ondblclick = startRename
$('renameBtn').onclick = startRename
$('renameInput').onkeydown = event => {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Enter') {
    event.preventDefault()
    commitRename()
  } else if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    endRename()
  }
}
$('renameInput').onblur = () => { if (renaming) commitRename() }

$('reveal').onclick = () => {
  $('more').open = false
  const id = selected.id
  task(() => api.reveal(id))
}
const SHEET_ICONS = {
  export: '<svg viewBox="0 0 24 24"><path d="M12 3v12m0-12 4.5 4.5M12 3 7.5 7.5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/></svg>',
  overwrite: '<svg viewBox="0 0 24 24"><path d="M12 9v4m0 4h.01M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"/></svg>',
  remove: '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/><path d="M9 13h6"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>'
}

for (const dlg of [$('noteDialog'), $('confirmDialog')]) {
  dlg.addEventListener('click', event => {
    if (event.target === dlg) dlg.close('cancel')
  })
}

function confirmSheet({ title, detail, confirmText, tone = 'default', icon = 'remove' }) {
  return new Promise(resolve => {
    const dialog = $('confirmDialog')
    $('confirmTitle').textContent = title
    $('confirmDetail').textContent = detail
    $('confirmIcon').className = 'sheet-icon' + (tone === 'danger' ? ' danger' : tone === 'warn' ? ' warn' : '')
    $('confirmIcon').innerHTML = SHEET_ICONS[icon] || SHEET_ICONS.remove
    const ok = $('confirmOk')
    ok.textContent = confirmText
    ok.className = tone === 'danger' ? 'danger-filled' : 'filled'
    dialog.returnValue = ''
    dialog.onclose = () => resolve(dialog.returnValue === 'ok')
    dialog.showModal()
  })
}

$('remove').onclick = async () => {
  $('more').open = false
  if (busy || !selected) return
  const clip = selected
  const confirmed = await confirmSheet({
    title: '移出素材库？',
    detail: '「' + clip.name + '」将移动到「已移出素材」临时目录，便于与留在素材库的文件区分；素材库中的标签和切点将被移除。',
    confirmText: '移出素材库',
    tone: 'warn',
    icon: 'remove'
  })
  if (!confirmed) return
  task(async () => {
    const result = await api.remove(clip.id)
    if (!result) return
    clips = result.clips
    compatible.delete(clip.id)
    undoStacks.delete(clip.id)
    thumbs.invalidate(clip.id)
    select(clips[0], { rebuild: true })
    status(result.movedTo ? '已移出素材库，文件已移至「已移出素材」目录' : '已移出素材库')
  })
}
$('trash').onclick = async () => {
  $('more').open = false
  if (busy || !selected) return
  const clip = selected
  const confirmed = await confirmSheet({
    title: '将文件移到废纸篓？',
    detail: '「' + clip.name + '」将被移到系统废纸篓，并同时从素材库中移除。',
    confirmText: '移到废纸篓',
    tone: 'danger',
    icon: 'trash'
  })
  if (!confirmed) return
  task(async () => {
    const remaining = await api.trash(clip.id)
    if (!remaining) return
    clips = remaining
    compatible.delete(clip.id)
    undoStacks.delete(clip.id)
    thumbs.invalidate(clip.id)
    select(clips[0], { rebuild: true })
    status('已将文件移到废纸篓')
  })
}

function updateOverwriteNotice() {
  const fast = $('fastCopy').checked
  $('overwriteWarningText').textContent = fast
    ? '保留原画质与 HDR，起止点可能偏移 1~2 秒；覆盖后无法撤销。'
    : '逐帧精确裁切，但会重编码为 H.264（HDR 信息将丢失）；覆盖后无法撤销。'
}
$('fastCopy').onchange = updateOverwriteNotice

function output(mode) {
  if (!selected || !duration()) return
  flushEdit()
  video.pause()
  const dialog = $('noteDialog')
  const overwrite = mode === 'overwrite'
  $('noteTitle').textContent = overwrite ? '覆盖原片' : '导出为新文件'
  $('noteSubtitle').textContent = selected.name
  $('noteIcon').className = 'sheet-icon' + (overwrite ? ' warn' : '')
  $('noteIcon').innerHTML = overwrite ? SHEET_ICONS.overwrite : SHEET_ICONS.export
  $('note').value = selected.note || ''
  const canFastCopy = /\.(mp4|m4v|mov)$/i.test(selected.name || '')
  $('fastCopyRow').hidden = !canFastCopy
  $('fastCopy').checked = false
  $('overwriteWarning').hidden = !overwrite
  if (overwrite) updateOverwriteNotice()
  const submit = $('noteSubmit')
  submit.textContent = overwrite ? '覆盖原片' : '继续'
  submit.className = overwrite ? 'danger-filled' : 'filled'
  dialog.returnValue = ''
  dialog.onclose = () => {
    if (dialog.returnValue === 'continue') saveVideo(mode, $('note').value, { fastCopy: canFastCopy && $('fastCopy').checked })
  }
  dialog.showModal()
}
function saveVideo(mode, note, options) {
  const id = selected.id, range = { start: selected.start, end: outPoint() }
  task(async () => {
    status('等待导出选择…')
    const result = await api.export(id, range, mode, note, options)
    if (!result) { status('已取消导出'); return }
    clips = result.clips
    compatible.delete(result.id)
    undoStacks.delete(result.id)
    thumbs.invalidate(result.id)
    $('search').value = ''
    activeNoteFilter = ''
    select(clips.find(c => c.id === result.id), { rebuild: true })
    status('已保存到 ' + result.file)
  }, true)
}
$('overwrite').onclick = () => output('overwrite')
$('newFile').onclick = () => output('new')
$('cancel').onclick = () => api.cancel().catch(fail)
api.onProgress(({ label, percent }) => status(label + ' · ' + percent + '%'))

// Keyboard shortcuts
document.addEventListener('keydown', event => {
  if (trimDrag) {
    if (event.key === 'Escape') finishDrag(false)
    return
  }
  if ($('noteDialog').open || $('confirmDialog').open || busy || !selected || !duration() ||
      event.target.closest('aside,textarea,input,[contenteditable]')) return

  if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'z') {
    event.preventDefault()
    undoEdit()
    return
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return

  if (event.code === 'Space') {
    event.preventDefault()
    $('play').click()
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault()
    const step = event.shiftKey ? 1 / 30 : 0.5
    video.pause()
    video.currentTime = clamp(video.currentTime + (event.key === 'ArrowLeft' ? -step : step), 0, duration())
    controls()
  } else if (event.key.toLowerCase() === 'i') {
    event.preventDefault()
    const t = clamp(video.currentTime, 0, Math.max(0, outPoint() - 0.001))
    if (t < outPoint()) edit({ start: t })
  } else if (event.key.toLowerCase() === 'o') {
    event.preventDefault()
    const t = clamp(video.currentTime, selected.start + 0.001, duration())
    if (t > selected.start) edit({ end: t >= duration() - 0.0005 ? null : t })
  } else if (event.key.toLowerCase() === 's') {
    if (!$('split').disabled) {
      event.preventDefault()
      $('split').click()
    }
  } else if (event.key.toLowerCase() === 'm') {
    event.preventDefault()
    $('mute').click()
  } else if (event.key === '[' || event.key === ']') {
    event.preventDefault()
    const ordered = [0.5, 1, 1.5, 2]
    const idx = ordered.indexOf(rates[rateIndex])
    const nextRate = ordered[clamp(idx + (event.key === '[' ? -1 : 1), 0, ordered.length - 1)]
    rateIndex = rates.indexOf(nextRate)
    video.playbackRate = nextRate
    controls()
  }
})

api.list().then(items => { clips = items; select(items[0], { rebuild: true }) }).catch(fail)
