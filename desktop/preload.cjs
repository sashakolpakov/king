const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kingrtHost', {
  state: () => ipcRenderer.invoke('kingrt:get-state'),
  start: settings => ipcRenderer.invoke('kingrt:start', settings),
  useFreePorts: () => ipcRenderer.invoke('kingrt:free-ports'),
  stop: () => ipcRenderer.invoke('kingrt:stop'),
  open: link => ipcRenderer.invoke('kingrt:open', link),
  copy: link => ipcRenderer.invoke('kingrt:copy', link),
  certificate: () => ipcRenderer.invoke('kingrt:certificate'),
  quit: () => ipcRenderer.invoke('kingrt:quit'),
  onState: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('kingrt:state', listener);
    return () => ipcRenderer.removeListener('kingrt:state', listener);
  },
});
