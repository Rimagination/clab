const { contextBridge, ipcRenderer } = require('electron');

// No general Clab bridge, API token or arbitrary IPC channel in this window.
const send = (action, value) => ipcRenderer.send('clab:monitor-action', action, value);
contextBridge.exposeInMainWorld('clabMonitor', {
  subscribe(listener) {
    const receive = (_event, state) => listener(state);
    ipcRenderer.on('clab:monitor-state', receive);
    send('ready');
    return () => ipcRenderer.removeListener('clab:monitor-state', receive);
  },
  layout(mode, height) { send('layout', { mode, height }); },
  dragStart() { send('drag-start'); },
  dragMove() { send('drag-move'); },
  dragEnd() { send('drag-end'); },
  open(sessionId) { send('open', sessionId); },
  disable() { send('disable'); },
});
