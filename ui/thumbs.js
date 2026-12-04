function openDb() {
  return new Promise(resolve => {
    try {
      const req = indexedDB.open('takepick-thumbs', 1)
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('thumbs')) req.result.createObjectStore('thumbs')
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
    } catch { resolve(null) }
  })
}

export class ThumbManager {
  constructor(root, hasClip) {
    this.hasClip = hasClip
    this.cache = new Map()
    this.attempted = new Set()
    this.queue = new Set()
    this.making = false
    this.dbPromise = openDb()
    this.observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const id = entry.target.dataset.clip
        if (entry.isIntersecting && !this.attempted.has(id)) this.queue.add(id)
        else if (!entry.isIntersecting) this.queue.delete(id)
      }
      this.pump()
    }, { root })
  }

  apply(tile, url) {
    const img = document.createElement('img')
    img.alt = ''
    img.src = url
    tile.replaceChildren(img)
  }

  observe(tile, id) {
    tile.dataset.clip = id
    if (this.cache.has(id)) {
      this.apply(tile, this.cache.get(id))
      return
    }
    this.observer.observe(tile)
  }

  disconnect() {
    this.observer.disconnect()
  }

  invalidate(id) {
    this.cache.delete(id)
    this.attempted.delete(id)
    this.queue.delete(id)
    this.dbPromise.then(db => {
      if (!db) return
      try { db.transaction('thumbs', 'readwrite').objectStore('thumbs').delete(id) } catch {}
    })
  }

  async readStore(id) {
    const db = await this.dbPromise
    if (!db) return null
    return new Promise(resolve => {
      try {
        const req = db.transaction('thumbs', 'readonly').objectStore('thumbs').get(id)
        req.onsuccess = () => resolve(typeof req.result === 'string' ? req.result : null)
        req.onerror = () => resolve(null)
      } catch { resolve(null) }
    })
  }

  async writeStore(id, data) {
    const db = await this.dbPromise
    if (!db) return
    try { db.transaction('thumbs', 'readwrite').objectStore('thumbs').put(data, id) } catch {}
  }

  async pump() {
    if (this.making) return
    this.making = true
    try {
      for (const id of this.queue) {
        this.queue.delete(id)
        if (this.attempted.has(id) || !this.hasClip(id)) continue
        this.attempted.add(id)
        let data = await this.readStore(id)
        if (!data) {
          data = await this.captureFrame(id)
          if (data) this.writeStore(id, data)
        }
        if (data) {
          this.cache.set(id, data)
          const tile = document.querySelector('[data-clip="' + CSS.escape(id) + '"]')
          if (tile) this.apply(tile, data)
        }
      }
    } finally { this.making = false }
  }

  async captureFrame(id) {
    const v = document.createElement('video')
    v.muted = true
    try {
      return await new Promise(resolve => {
        const timeout = setTimeout(() => finish(null), 3500)
        function finish(value) {
          clearTimeout(timeout)
          v.onloadeddata = v.onseeked = v.onerror = null
          resolve(value)
        }
        function capture() {
          const canvas = document.createElement('canvas')
          canvas.width = 120
          canvas.height = 76
          const ctx = canvas.getContext('2d')
          const scale = Math.max(120 / v.videoWidth, 76 / v.videoHeight)
          const w = v.videoWidth * scale, h = v.videoHeight * scale
          try {
            ctx.drawImage(v, (120 - w) / 2, (76 - h) / 2, w, h)
            finish(canvas.toDataURL('image/jpeg', 0.72))
          } catch { finish(null) }
        }
        v.onloadeddata = () => {
          if (v.duration > 0.12) { v.onseeked = capture; v.currentTime = Math.min(1, v.duration / 4) }
          else capture()
        }
        v.onerror = () => finish(null)
        v.crossOrigin = 'anonymous'
        v.src = 'clip://source/' + id
      })
    } finally { v.removeAttribute('src'); v.load() }
  }
}
