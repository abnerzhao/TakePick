const { contextBridge, ipcRenderer, webUtils } = require('electron')
const api = {}
for (const name of ['list','metadata','import','importPaths','edit','rename','remove','trash','reveal','cancel','proxy','capture','export']) {
  api[name] = (...args) => ipcRenderer.invoke(name, ...args)
}
api.getPathForFile = file => webUtils.getPathForFile(file)
api.onFullscreen = fn => {
  const listener = (_event, active) => fn(active)
  ipcRenderer.on('window-fullscreen', listener)
  return () => ipcRenderer.removeListener('window-fullscreen', listener)
}
api.onProgress = fn => {
  const listener = (_event, data) => fn(data)
  ipcRenderer.on('progress', listener)
  return () => ipcRenderer.removeListener('progress', listener)
}
contextBridge.exposeInMainWorld('takepick', api)
