const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('manager', Object.freeze({
  getSnapshot: () => ipcRenderer.invoke('app:get-snapshot'),
  searchSite: term => ipcRenderer.invoke('app:search-site', term),
  reloadSite: () => ipcRenderer.invoke('app:reload-site'),
  goBackSite: () => ipcRenderer.invoke('app:go-back-site'),
  openMod: id => ipcRenderer.invoke('app:open-mod', id),
  pickGameFolder: () => ipcRenderer.invoke('app:pick-game-folder'),
  selectEdition: edition => ipcRenderer.invoke('app:select-edition', edition),
  retryInstall: () => ipcRenderer.invoke('app:retry-install'),
  undo: () => ipcRenderer.invoke('app:undo'),
  launchStory: () => ipcRenderer.invoke('app:launch-story'),
  openSupport: () => ipcRenderer.invoke('app:open-support'),
  openDownloads: () => ipcRenderer.invoke('app:open-downloads'),
  setSiteBounds: bounds => ipcRenderer.invoke('app:site-bounds', bounds),
  onSnapshot: callback => ipcRenderer.on('app:snapshot', (_event, snapshot) => callback(snapshot)),
  onResizeSite: callback => ipcRenderer.on('app:resize-site', () => callback()),
  onSiteState: callback => ipcRenderer.on('app:site-state', (_event, state) => callback(state))
}));
