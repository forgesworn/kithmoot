const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('torRoom', {
  open: input => ipcRenderer.invoke('tor:open', input),
  send: text => ipcRenderer.invoke('tor:send', text),
  leave: () => ipcRenderer.invoke('tor:leave'),
  onUpdate: callback => ipcRenderer.on('tor:update', (_event, update) => callback(update)),
})
