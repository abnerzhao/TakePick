const { app, BrowserWindow, dialog, ipcMain, protocol, shell, Menu, nativeImage, screen } = require('electron')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const { Readable } = require('node:stream')
const { pathToFileURL } = require('node:url')
const { randomUUID } = require('node:crypto')
const { Library } = require('./library')
const { metadata, discover, suggestName, exportCut, preview, writable, extension, formats } = require('./media')

protocol.registerSchemesAsPrivileged([{ scheme: 'clip', privileges: {
  standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true
} }])
const page = pathToFileURL(path.join(__dirname, 'ui', 'index.html')).href
let win, library, cacheDir, job
const proxies = new Map()

async function stream(request) {
  const url = new URL(request.url)
  const id = url.pathname.slice(1)
  const file = url.hostname === 'proxy' ? proxies.get(id) : library.findPath(id)
  if (!file) return new Response(null, { status: 404 })
  try {
    const { size } = await fsp.stat(file)
    const mime = { '.mov':'video/quicktime', '.webm':'video/webm', '.mkv':'video/x-matroska',
      '.avi':'video/x-msvideo', '.mpg':'video/mpeg', '.mpeg':'video/mpeg' }
    const headers = { 'Content-Type': mime[extension(file)] || 'video/mp4', 'Access-Control-Allow-Origin':'*', 'Accept-Ranges':'bytes', 'Cache-Control':'no-store' }
    let start = 0, end = size - 1
    const range = request.headers.get('range')
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range)
      if (!match || (!match[1] && !match[2])) return new Response(null, { status: 416 })
      start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
      end = match[1] && match[2] ? Math.min(end, Number(match[2])) : end
      if (start > end || start >= size) return new Response(null, { status: 416, headers: { 'Content-Range':'bytes */' + size } })
      headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size
    }
    headers['Content-Length'] = String(end - start + 1)
    let body = null
    if (request.method !== 'HEAD' && size) {
      const fileStream = fs.createReadStream(file, { start, end })
      request.signal?.addEventListener('abort', () => fileStream.destroy(), { once: true })
      body = Readable.toWeb(fileStream)
    }
    return new Response(body, { status: range ? 206 : 200, headers })
  } catch { return new Response(null, { status: 404 }) }
}

function loadWindowState() {
  const fallback = { width: 1240, height: 810 }
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'window-state.json'), 'utf8'))
    const width = Number.isFinite(raw.width) ? Math.max(880, Math.round(raw.width)) : fallback.width
    const height = Number.isFinite(raw.height) ? Math.max(650, Math.round(raw.height)) : fallback.height
    if (Number.isFinite(raw.x) && Number.isFinite(raw.y)) {
      const rect = { x: Math.round(raw.x), y: Math.round(raw.y), width, height }
      const area = screen.getDisplayMatching(rect).workArea
      if (rect.x + 120 <= area.x + area.width && rect.x + rect.width - 120 >= area.x &&
          rect.y + 80 <= area.y + area.height && rect.y + rect.height - 80 >= area.y) {
        return rect
      }
    }
    return { width, height }
  } catch { return fallback }
}

function openWindow() {
  const bounds = loadWindowState()
  win = new BrowserWindow({ ...bounds, minWidth: 880, minHeight: 650,
    backgroundColor: '#ffffff', title: app.name,
    ...(process.platform === 'darwin' ? { titleBarStyle:'hiddenInset', trafficLightPosition:{ x:20, y:19 } } : {}), webPreferences: {
      preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false
    } })
  let saveTimer
  function scheduleSaveBounds() {
    if (!win || win.isDestroyed() || win.isFullScreen() || win.isMaximized() || win.isMinimized()) return
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      if (!win || win.isDestroyed() || win.isFullScreen()) return
      const next = win.getBounds()
      fsp.writeFile(path.join(app.getPath('userData'), 'window-state.json'), JSON.stringify(next)).catch(() => {})
    }, 300)
  }
  win.on('resize', scheduleSaveBounds)
  win.on('move', scheduleSaveBounds)
  function syncFullscreen() {
    win.webContents.send('window-fullscreen', win.isFullScreen())
  }
  win.on('enter-full-screen', syncFullscreen)
  win.on('leave-full-screen', syncFullscreen)
  win.webContents.on('did-finish-load', syncFullscreen)
  win.webContents.setWindowOpenHandler(() => ({ action:'deny' }))
  win.webContents.on('will-navigate', event => event.preventDefault())
  win.on('close', e => {
    if (job) { e.preventDefault(); dialog.showMessageBoxSync(win, { message:'请先完成或取消当前任务，再关闭窗口。' }) }
  })
  win.on('closed', () => { win = null })
  win.loadFile(path.join(__dirname, 'ui', 'index.html'))
}

function handle(name, fn) {
  ipcMain.handle(name, (event, ...args) => {
    if (!win || event.sender !== win.webContents || event.senderFrame?.url !== page)
      throw new Error('未知窗口')
    return fn(...args)
  })
}
function tick(label, percent) {
  win?.webContents.send('progress', { label, percent })
}

async function runJob(fn) {
  if (job) throw new Error('请等待当前任务完成')
  job = new AbortController()
  try { return await fn(job.signal) }
  finally { job = null }
}

function bind() {
  handle('list', () => library.rows())
  handle('metadata', id => metadata(library.get(id).path))
  handle('import', async kind => {
    const folder = kind === 'folder'
    const pick = await dialog.showOpenDialog(win, {
      title: folder ? '导入素材文件夹' : '批量导入视频',
      properties: ['multiSelections', folder ? 'openDirectory' : 'openFile'],
      filters: folder ? [] : [{ name:'视频素材', extensions:[...formats].map(x => x.slice(1)) }]
    })
    if (pick.canceled) return null
    const { files, skipped, roots } = await discover(pick.filePaths)
    const fresh = library.add(files, '', roots)
    return { clips:library.rows(), first:fresh[0]?.id, added:fresh.length, duplicate:files.length - fresh.length, skipped }
  })
  handle('importPaths', async paths => {
    if (!Array.isArray(paths) || !paths.every(p => typeof p === 'string' && p.length > 0))
      throw new Error('无效的导入路径')
    const { files, skipped, roots } = await discover(paths)
    const fresh = library.add(files, '', roots)
    return { clips:library.rows(), first:fresh[0]?.id, added:fresh.length, duplicate:files.length - fresh.length, skipped }
  })
  handle('edit', (id, changes) => {
    const valid = {}
    if (typeof changes.note === 'string') valid.note = changes.note.slice(0, 4000)
    if (Number.isFinite(changes.start) && changes.start >= 0 &&
      (changes.end === null || Number.isFinite(changes.end) && changes.end > changes.start)) {
      valid.start = changes.start; valid.end = changes.end
    }
    if (changes.cuts !== undefined) {
      if (!Array.isArray(changes.cuts) || !changes.cuts.every((t, i, cuts) =>
        Number.isFinite(t) && t > (i ? cuts[i - 1] : 0))) throw new Error('切分时间无效')
      valid.cuts = changes.cuts
    }
    return library.update(id, valid)
  })
  handle('remove', async id => {
    const subject = '「' + library.get(id).name + '」'
    const answer = await dialog.showMessageBox(win, { type:'question', message:'将' + subject + '移出素材库？',
      detail:'磁盘上的文件会保留，素材库中的备注和切点将被移除。',
      buttons:['取消','移出素材库'], defaultId:0, cancelId:0 })
    if (answer.response !== 1) return null
    library.remove(id)
    proxies.delete(id)
    return library.rows()
  })
  handle('reveal', id => shell.showItemInFolder(library.get(id).path))
  handle('cancel', () => job?.abort())
  handle('proxy', id => runJob(async signal => {
    const file = library.get(id).path
    const temp = path.join(cacheDir, randomUUID() + '.mp4')
    try {
      await preview(file, temp, signal)
      proxies.set(id, temp)
    } catch (error) { await fsp.rm(temp, { force:true }); throw error }
  }))
  handle('capture', async (id, seconds, bytes) => {
    const clip = library.get(id)
    if (!Number.isFinite(seconds) || seconds < 0 || !(bytes instanceof ArrayBuffer)) throw new Error('截图数据无效')
    const png = Buffer.from(bytes)
    if (!png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw new Error('截图格式无效')
    const stamp = Math.round(seconds * 1000)
    const result = await dialog.showSaveDialog(win, { title:'保存当前帧',
      defaultPath:path.join(path.dirname(clip.path), path.parse(clip.name).name + '_' + stamp + 'ms.png'),
      filters:[{ name:'PNG 图片', extensions:['png'] }] })
    if (result.canceled) return null
    const target = result.filePath
    if (extension(target) !== '.png') throw new Error('截图请保存为 PNG 文件')
    const temp = path.join(path.dirname(target), '.' + randomUUID() + '.png')
    try {
      await fsp.writeFile(temp, png, { flag:'wx' })
      await fsp.rename(temp, target)
    } finally { await fsp.rm(temp, { force:true }) }
    return target
  })
  handle('export', (id, range, mode, draftNote, options = {}) => runJob(async signal => {
    const clip = library.get(id)
    const note = typeof draftNote === 'string' ? draftNote.trim().slice(0, 4000) : clip.note
    const overwrite = mode === 'overwrite'
    const fastCopy = Boolean(options?.fastCopy)
    if (!overwrite && mode !== 'new') throw new Error('未知导出模式')
    let target
    if (overwrite) {
      if (!writable.has(extension(clip.path))) throw new Error('该格式请另存为 MP4')
      const detail = fastCopy
        ? '将用所选区间快速无损切分（按关键帧对齐）替换原片。覆盖后其余片段和切点将被移除。此操作无法撤销。'
        : '将用所选区间替换原片。覆盖后其余片段和切点将被移除。仅导出主视频和第一条音轨（H.264 8-bit / AAC），其他轨道和原始编码信息可能丢失。此操作无法撤销。'
      const answer = await dialog.showMessageBox(win, { type:'warning', message:'覆盖「' + clip.name + '」？',
        detail,
        buttons:['取消','覆盖原片'], defaultId:0, cancelId:0 })
      if (answer.response !== 1) return null
      target = clip.path
    } else {
      const cuts = clip.cuts || []
      const index = [0, ...cuts].indexOf(range.start)
      const segment = cuts.length && index >= 0 && (range.end === cuts[index] || index === cuts.length && clip.end === null)
      const name = suggestName(clip.path, note)
      const filename = segment ? path.parse(name).name + '_片段' + (index + 1) + '.mp4' : name
      const result = await dialog.showSaveDialog(win, { title:'导出为新视频',
        defaultPath:path.join(path.dirname(clip.path), filename),
        filters:[{ name:'MP4 视频', extensions:['mp4'] }, { name:'QuickTime 视频', extensions:['mov'] }] })
      if (result.canceled) return null
      target = result.filePath
    }
    tick('正在导出', 0)
    await exportCut({ source:clip.path, target, ...range, overwrite, fastCopy, signal,
      onProgress: seconds => tick('正在导出', Math.min(99, Math.round(seconds * 100 / (range.end - range.start)))) })
    try {
      const outputPath = await fsp.realpath(target)
      const existing = library.clips.find(item => item.path === outputPath)
      const output = existing ? library.update(existing.id, { start:0, end:null, cuts:[], note }) : library.add([outputPath], note)[0]
      proxies.delete(output.id)
      return { clips:library.rows(), id:output.id, file:target }
    } catch (e) { throw new Error('视频已保存到 ' + target + '，素材库更新失败：' + e.message) }
  }))
}

// Keep the profile independent of the localized display name.
if (!app.commandLine.hasSwitch('user-data-dir')) {
  const profile = path.join(app.getPath('appData'), 'TakePick')
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => { if (win) { win.restore(); win.focus() } })
  app.whenReady().then(async () => {
    if (app.dock) {
      const icon = fs.readFileSync(path.join(__dirname, 'ui', 'assets', 'dock.png'))
      app.dock.setIcon(nativeImage.createFromBuffer(icon))
    }
    library = new Library(app.getPath('userData'))
    cacheDir = await fsp.mkdtemp(path.join(app.getPath('temp'), 'takepick-preview-'))
    protocol.handle('clip', stream)
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{ role:'appMenu' }] : []),
      { role:'editMenu', label:'编辑' }, { role:'windowMenu', label:'窗口' }
    ]))
    bind(); openWindow()
  }).catch(error => { dialog.showErrorBox(app.name + ' 启动失败', error.message); app.quit() })
  app.on('window-all-closed', () => app.quit())
  app.on('quit', () => { if (cacheDir) fs.rmSync(cacheDir, { recursive:true, force:true }) })
}
