'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hippoComposer', {
  engine: 'Electron '+process.versions.electron+' · Chromium '+process.versions.chrome,
  chooseDirectory: () => ipcRenderer.invoke('hippo:choose-directory'),
  addLocal: (kind, count) => ipcRenderer.invoke('hippo:add-local', kind, count),
  attachmentWindows: () => ipcRenderer.invoke('hippo:attachment-windows'),
  captureAttachment: id => ipcRenderer.invoke('hippo:capture-attachment', id),
  openResult: (taskId, file) => ipcRenderer.invoke('hippo:open-result', taskId, file),
  openTerminal: taskId => ipcRenderer.invoke('hippo:open-result',taskId,undefined,'terminal'),
  externalFile: (taskId,file) => ipcRenderer.invoke('hippo:open-result',taskId,file,'external'),
  openArtifact: (ref,name,scope) => ipcRenderer.invoke('hippo:open-artifact',ref,name,scope),
  readPreferences: () => ipcRenderer.invoke('hippo:read-preferences'),
  savePreferences: preferences => ipcRenderer.invoke('hippo:save-preferences', preferences),
  copyReply: text => ipcRenderer.invoke('hippo:copy-reply', text),
  saveHandoff: selection => ipcRenderer.invoke('hippo:save-handoff', selection),
  exportPortablePreferences: () => ipcRenderer.invoke('hippo:export-preferences'),
  openCatalogLink: (id,kind) => ipcRenderer.invoke('hippo:catalog-link',id,kind),
  setWindowTheme: theme => ipcRenderer.send('hippo:window-theme', theme),
  setWindowLanguage: language => ipcRenderer.send('hippo:window-language', language),
  presentWorkspace: composer => ipcRenderer.send('hippo:workspace-presented', composer),
  onStartupTide: listener => {
    ipcRenderer.once('hippo:startup-tide', (_event, handoff) => listener(handoff));
  },
});
