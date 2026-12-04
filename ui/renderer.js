import { clamp, clock, formatSize } from './utils.js'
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
    for (const [label, value] of [['分辨率', data.resolution], ['帧率', data.fps && data.fps + ' fps'],
      ['格式', [data.format, data.codec].filter(Boolean).join(' / ')], ['文件大小', size], ['拍摄设备', data.device]]) {
      if (!value) continue
      const item = document.createElement('span')
      item.textContent = value
      item.title = label + '：' + value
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
  if (clip.note?.trim()) {
    const note = document.createElement('small')
    note.textContent = clip.note
    info.append(note)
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

function renderFolders(parent, branch, closed) {
  const groups = [...branch.children.values()].sort((a, b) => folderOrder.compare(a.name, b.name))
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
  for (const clip of branch.clips) parent.append(clipRow(clip))
}

function renderList() {
  const query = $('search').value.trim().toLowerCase()
  const tree = { children: new Map(), clips: [] }
  let matches = 0
  for (const clip of clips) {
    const folderName = clip.folders.map(f => f.name).join('/')
    if (query && !(folderName + '/' + clip.name + ' ' + clip.note).toLowerCase().includes(query)) continue
    matches++
    let branch = tree
    for (const folder of clip.folders) {
      if (!branch.children.has(folder.path)) {
        branch.children.set(folder.path, { ...folder, count: 0, children: new Map(), clips: [] })
      }
      branch = branch.children.get(folder.path)
      branch.count++
    }
    branch.clips.push(clip)
  }
  thumbs.disconnect()
  $('items').replaceChildren()
  renderFolders($('items'), tree, query ? searchCollapsed : collapsed)
  if (!matches && query) {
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
  let noteEl = info.querySelector('small')
  const text = clip.note?.trim() || ''
  if (text) {
    if (!noteEl) {
      noteEl = document.createElement('small')
      info.append(noteEl)
    }
    noteEl.textContent = clip.note
  } else if (noteEl) {
    noteEl.remove()
  }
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
  for (const id of ['remove', 'reveal', 'importFiles', 'importFolder', 'firstImport', 'makeProxy']) $(id).disabled = busy
  $('clipNote').disabled = busy || !selected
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
    $('clipNote').value = clip.note || ''
    video.src = 'clip://' + (compatible.has(clip.id) ? 'proxy/' : 'source/') + clip.id + '?v=' + generation
    video.playbackRate = rates[rateIndex]
  } else {
    video.removeAttribute('src')
    $('clipNote').value = ''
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
  Object.assign(clip, values)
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
$('clipNote').oninput = () => {
  if (!selected) return
  edit({ note: $('clipNote').value }, { immediate: false, recordUndo: false })
  syncActiveNote(selected)
}
$('clipNote').onblur = flushEdit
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

document.addEventListener('click', event => {
  if (!$('more').contains(event.target)) $('more').open = false
})
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && $('more').open) {
    $('more').open = false
    $('more').querySelector('summary').focus()
  }
})
$('reveal').onclick = () => {
  $('more').open = false
  const id = selected.id
  task(() => api.reveal(id))
}
$('remove').onclick = () => {
  $('more').open = false
  const id = selected.id
  task(async () => {
    const remaining = await api.remove(id)
    if (!remaining) return
    clips = remaining
    compatible.delete(id)
    undoStacks.delete(id)
    thumbs.invalidate(id)
    select(clips[0], { rebuild: true })
    status('已移出素材库，磁盘文件保留')
  })
}

function output(mode) {
  if (!selected || !duration()) return
  flushEdit()
  video.pause()
  const dialog = $('noteDialog')
  $('noteTitle').textContent = mode === 'overwrite' ? '覆盖原片' : '导出为新文件'
  $('note').value = selected.note || ''
  const canFastCopy = /\.(mp4|m4v|mov)$/i.test(selected.name || '')
  $('fastCopyRow').hidden = !canFastCopy
  $('fastCopy').checked = false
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
  if ($('noteDialog').open || busy || !selected || !duration() ||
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
