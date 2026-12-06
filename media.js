const fs = require('node:fs/promises')
const path = require('node:path')
const { spawn, execFile } = require('node:child_process')
const inspectFile = require('node:util').promisify(execFile)
const encoder = require('@ffmpeg-installer/ffmpeg').path.replace(/app\.asar([/\\])/, 'app.asar.unpacked$1')

const formats = new Set('.mp4 .mov .m4v .mkv .webm .avi .mts .m2ts .mpg .mpeg .wmv .3gp .mxf'.split(' '))
const writable = new Set(['.mp4', '.mov', '.m4v'])
const REMOVED_DIR_NAME = '已移出素材'
const extension = file => path.extname(file).toLowerCase()

async function discover(inputs) {
  const files = new Set()
  const visited = new Set()
  const roots = new Set()
  let skipped = 0
  async function visit(input, topLevel = false) {
    try {
      const file = await fs.realpath(input)
      const stat = await fs.stat(file)
      if (stat.isFile() && formats.has(extension(file))) files.add(file)
      if (!stat.isDirectory()) return
      if (topLevel) roots.add(file)
      if (visited.has(file)) return
      visited.add(file)
      const entries = await fs.readdir(file, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
        if (entry.isDirectory() && entry.name === REMOVED_DIR_NAME) continue
        if (entry.isDirectory() || formats.has(extension(entry.name))) await visit(path.join(file, entry.name))
      }
    } catch { skipped++ }
  }
  for (const input of inputs) await visit(input, true)
  return { roots: [...roots], files: [...files].sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true })), skipped }
}

function suggestName(file, note) {
  const clean = note.trim().replace(/[\x00-\x1f\\/:*?"<>|]+/g, ' ').replace(/\s+/g, '_')
  const base = Array.from(path.parse(file).name).slice(0, 45).join('')
  return base + '_' + (Array.from(clean).slice(0, 18).join('') || '粗剪') + '.mp4'
}

function encode(args, signal, onProgress) {
  return new Promise((resolve, reject) => {
    const proc = spawn(encoder, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-nostats',
      '-progress', 'pipe:1', ...args], { signal, windowsHide: true })
    let stderr = '', lines = '', failure
    proc.on('error', error => { failure = error })
    proc.stderr.on('data', data => { stderr = (stderr + data).slice(-1800) })
    proc.stdout.on('data', data => {
      const parts = (lines + data).split(/\r?\n/)
      lines = parts.pop()
      for (const line of parts) {
        if (line.startsWith('out_time_ms=')) {
          const seconds = Number(line.slice(12)) / 1000000
          if (Number.isFinite(seconds)) onProgress?.(seconds)
        }
      }
    })
    proc.on('close', code => {
      if (signal?.aborted) reject(new Error('操作已取消'))
      else if (failure || code !== 0) reject(failure || new Error('视频处理失败：' + stderr.trim()))
      else resolve()
    })
  })
}

const inputArgs = file => ['-protocol_whitelist', 'file,pipe', '-i', file]
const tracks = ['-map', '0:V:0', '-map', '0:a:0?']
const codecs = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart']

function parseMetadataDate(raw) {
  if (!raw) return null
  const iso = raw.trim().replace(/([+-]\d{2})(\d{2})$/, '$1:$2')
  const ms = Date.parse(iso)
  return Number.isFinite(ms) && ms > 86400000 ? new Date(ms).toISOString() : null
}

async function metadata(file) {
  const stat = await fs.stat(file)
  const info = { size: stat.size, format: extension(file).slice(1).toUpperCase() }
  // Read the input header and container tags with the bundled FFmpeg, without transcoding.
  const { stderr } = await inspectFile(encoder, ['-nostdin', '-hide_banner', ...inputArgs(file),
    '-f', 'ffmetadata', '-'], { timeout:8000, maxBuffer:1024 * 1024 }).catch(() => ({ stderr:'' }))
  const header = stderr.split(/^Output #/m)[0]
  const dur = header.match(/Duration:\s*(\d+):(\d+):([\d.]+)/)
  if (dur) info.duration = Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3])
  const stream = header.split(/\r?\n/).find(line => /^\s*Stream #.*Video:/.test(line) && !line.includes('(attached pic)')) || ''
  const resolution = stream.match(/,\s*(\d{1,5})x(\d{1,5})\b/)
  if (resolution) info.resolution = resolution[1] + ' × ' + resolution[2]
  info.codec = stream.match(/Video:\s*([\w-]+)/)?.[1]?.toUpperCase()
  info.fps = stream.match(/([\d.]+) fps\b/)?.[1]
  info.hdr = /bt2020|arib-std-b67|smpte2084|10le|p010|dolby vision/i.test(stream)
  const make = header.match(/^\s*(?:com\.apple\.quicktime\.make|com\.android\.manufacturer|make)\s*:\s*(.+)$/im)?.[1]?.trim()
  const model = header.match(/^\s*(?:com\.apple\.quicktime\.model|com\.xiaomi\.product\.marketname|com\.android\.model|model)\s*:\s*(.+)$/im)?.[1]?.trim()
  if (make && model && model.toLowerCase().includes(make.toLowerCase())) info.device = model
  else info.device = [...new Set([make, model].filter(Boolean))].join(' ')
  const rawDate = header.match(/^\s*com\.apple\.quicktime\.creationdate\s*:\s*(.+)$/im)?.[1] ||
    header.match(/^\s*creation_time\s*:\s*(.+)$/im)?.[1] ||
    header.match(/^\s*date\s*:\s*(.+)$/im)?.[1]
  const metaDate = parseMetadataDate(rawDate)
  if (metaDate) {
    info.recordedAt = metaDate
    info.recordedSource = 'metadata'
  } else {
    const fallback = stat.birthtimeMs > 86400000 ? stat.birthtime : stat.mtime
    info.recordedAt = fallback.toISOString()
    info.recordedSource = 'file'
  }
  return info
}

async function preview(source, output, signal) {
  await encode([...inputArgs(source), ...tracks, '-vf', "scale=w='min(1280,iw)':h=-2,pad=ceil(iw/2)*2:ceil(ih/2)*2",
    ...codecs, '-preset', 'veryfast', '-crf', '24', '-f', 'mp4', output], signal)
}

async function exportCut({ source, target, start, end, overwrite, fastCopy = false, signal, onProgress }) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start)
    throw new Error('请选择有效的入点和出点')
  if (!writable.has(extension(target))) throw new Error('仅支持导出 MP4、MOV 和 M4V')
  if ((source === target) !== overwrite) throw new Error('另存需要使用新的文件名')
  if (!overwrite) {
    try { await fs.lstat(target); throw new Error('同名文件已存在，请另选文件名') }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  const before = await fs.lstat(source, { bigint: true })
  if (!before.isFile()) throw new Error('原片已移动或替换，请重新导入')
  const dir = await fs.mkdtemp(path.join(path.dirname(target), '.takepick-'))
  const temp = path.join(dir, 'cut' + extension(target))
  const muxer = extension(target) === '.mov' ? 'mov' : 'mp4'
  const streamCopy = Boolean(fastCopy) && writable.has(extension(source)) && extension(source) === extension(target)
  const args = streamCopy
    ? ['-abort_on', 'empty_output', '-ss', String(start), ...inputArgs(source), '-t', String(end - start), ...tracks,
      '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', '-f', muxer, temp]
    : ['-abort_on', 'empty_output', '-ss', String(start), ...inputArgs(source), '-t', String(end - start), ...tracks,
      '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', ...codecs, '-preset', 'veryfast', '-crf', '18', '-f', muxer, temp]
  try {
    await encode(args, signal, onProgress)
    const after = await fs.lstat(source, { bigint: true })
    if (before.ino !== after.ino || before.mtimeNs !== after.mtimeNs || before.size !== after.size)
      throw new Error('原片在导出时发生变化，请重新预览')
    signal?.throwIfAborted()
    if (overwrite) {
      await fs.chmod(temp, Number(before.mode & 0o777n))
      await fs.rename(temp, target)
    } else {
      try { await fs.link(temp, target) }
      catch (error) {
        if (!['ENOTSUP','EOPNOTSUPP','EPERM','ENOSYS'].includes(error.code)) throw error
        await fs.copyFile(temp, target, fs.constants.COPYFILE_EXCL)
      }
    }
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('同名文件已存在，请另选文件名')
    throw error
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
}

async function renameFile(source, nextBaseName) {
  if (typeof nextBaseName !== 'string') throw new Error('文件名无效')
  const base = nextBaseName.trim()
  if (!base) throw new Error('文件名不能为空')
  if (base === '.' || base === '..' || base.startsWith('.')) throw new Error('文件名不能以点开头')
  if (/[\x00-\x1f\\/:*?"<>|]/.test(base)) throw new Error('文件名不能包含 \\ / : * ? " < > | 等特殊字符')
  const ext = path.extname(source)
  const nextName = base + ext
  if (Buffer.byteLength(nextName, 'utf8') > 255) throw new Error('文件名过长')
  const target = path.join(path.dirname(source), nextName)
  let before
  try { before = await fs.lstat(source, { bigint: true }) }
  catch { throw new Error('原文件不存在，无法重命名') }
  if (!before.isFile()) throw new Error('原文件不存在，无法重命名')
  if (target === source) return { path: await fs.realpath(source), name: path.basename(source) }
  try {
    const existing = await fs.lstat(target, { bigint: true })
    if (existing.ino !== before.ino || existing.dev !== before.dev) throw new Error('同名文件已存在，请使用其他名称')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  await fs.rename(source, target)
  const nextPath = await fs.realpath(target)
  return { path: nextPath, name: path.basename(nextPath) }
}

async function moveToRemovedDir(source, rootDir) {
  let stat
  try { stat = await fs.lstat(source) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
  if (!stat.isFile()) return null
  const parent = path.dirname(source)
  if (path.basename(parent) === REMOVED_DIR_NAME) return source
  const baseDir = rootDir || parent
  const removedDir = path.join(baseDir, REMOVED_DIR_NAME)
  await fs.mkdir(removedDir, { recursive: true })
  const parsed = path.parse(source)
  let target = path.join(removedDir, parsed.base)
  for (let i = 1; ; i++) {
    try { await fs.lstat(target) }
    catch (error) { if (error.code === 'ENOENT') break; throw error }
    target = path.join(removedDir, parsed.name + '_' + i + parsed.ext)
  }
  await fs.rename(source, target)
  return await fs.realpath(target)
}

module.exports = { metadata, discover, suggestName, exportCut, preview, renameFile, moveToRemovedDir, REMOVED_DIR_NAME, writable, extension, formats }
