export const clamp = (value, min, max) => Math.max(min, Math.min(max, value))

export function clock(seconds) {
  const ms = Math.round(Math.max(0, seconds || 0) * 1000)
  return String(Math.floor(ms / 60000)).padStart(2, '0') + ':' +
    String(Math.floor(ms / 1000) % 60).padStart(2, '0') + '.' +
    String(ms % 1000).padStart(3, '0')
}

export function formatShortTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return ''
  const total = Math.round(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h
    ? h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0')
    : String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0')
}

export function formatSize(bytes) {
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(2) + ' GB'
  if (bytes >= 1e6) return (bytes / 1e6).toFixed(1) + ' MB'
  return (bytes / 1e3).toFixed(1) + ' KB'
}

export function extractNoteTags(note) {
  const text = (note || '').trim()
  if (!text) return []
  const tags = []
  const seen = new Set()
  for (const token of text.split(/[,，、;；\s]+/)) {
    const clean = token.replace(/^#+/, '').trim()
    if (clean && !seen.has(clean)) { seen.add(clean); tags.push(clean) }
  }
  return tags
}

export function joinTags(tags) {
  return tags.join(', ')
}

export function formatDateTime(iso, { seconds = false } = {}) {
  if (!iso) return ''
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return ''
  const pad = n => String(n).padStart(2, '0')
  const base = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
    ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
  return seconds ? base + ':' + pad(d.getSeconds()) : base
}
