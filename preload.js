const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('whiteboardCapture', {
  listWindows: () => ipcRenderer.invoke('capture:list-windows'),
  captureWindow: sourceId => ipcRenderer.invoke('capture:window', sourceId),
  captureScreen: () => ipcRenderer.invoke('capture:screen')
});

contextBridge.exposeInMainWorld('whiteboardApp', {
  hideToTray: () => ipcRenderer.invoke('app:hide-to-tray'),
  confirmClose: () => ipcRenderer.invoke('app:confirm-close'),
  confirmOpenFile: () => ipcRenderer.invoke('app:confirm-open-file'),
  notifyRendererReady: () => ipcRenderer.invoke('app:renderer-ready'),
  onOpenFiles: callback => {
    const listener = (_event, files) => callback(files);
    ipcRenderer.on('app:open-files', listener);
    return () => ipcRenderer.removeListener('app:open-files', listener);
  },
  minimizeToCorner: () => ipcRenderer.invoke('app:minimize-to-corner'),
  restoreCanvas: () => ipcRenderer.invoke('app:restore-canvas'),
  enterGhost: (onLeft, toolbarHeight) => ipcRenderer.invoke('app:enter-ghost', onLeft, toolbarHeight),
  resizeGhost: toolbarHeight => ipcRenderer.invoke('app:ghost-resize', toolbarHeight),
  setGhostDrawing: drawing => ipcRenderer.invoke('app:ghost-draw', drawing),
  openSettings: () => ipcRenderer.invoke('app:open-settings'),
  onGhostLayout: callback => {
    const listener = (_event, layout) => callback(layout);
    ipcRenderer.on('app:ghost-layout', listener);
    return () => ipcRenderer.removeListener('app:ghost-layout', listener);
  },
  onGhostEnded: callback => {
    const listener = () => callback();
    ipcRenderer.on('app:ghost-ended', listener);
    return () => ipcRenderer.removeListener('app:ghost-ended', listener);
  },
  openWhiteboard: () => ipcRenderer.invoke('app:open-whiteboard'),
  onShowCanvas: callback => {
    const listener = () => callback();
    ipcRenderer.on('app:show-canvas', listener);
    return () => ipcRenderer.removeListener('app:show-canvas', listener);
  },
  onWhiteboardReopened: callback => {
    const listener = () => callback();
    ipcRenderer.on('app:whiteboard-reopened', listener);
    return () => ipcRenderer.removeListener('app:whiteboard-reopened', listener);
  },
  saveWhiteboardFile: content => ipcRenderer.invoke('file:save-whiteboard', content),
  convertOfficeToPdf: (name, data) => ipcRenderer.invoke('file:convert-office-to-pdf', name, data),
  getUpdateState: () => ipcRenderer.invoke('app:get-update-state'),
  checkForUpdate: () => ipcRenderer.invoke('app:check-update'),
  pickUpdateZip: () => ipcRenderer.invoke('app:pick-update-zip'),
  cancelUpdate: () => ipcRenderer.invoke('app:cancel-update'),
  installUpdate: () => ipcRenderer.invoke('app:install-update'),
  onUpdateState: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('app:update-state', listener);
    return () => ipcRenderer.removeListener('app:update-state', listener);
  },
  getToolbarSettings: () => ipcRenderer.invoke('app:get-toolbar-settings'),
  saveToolbarSettings: settings => ipcRenderer.invoke('app:save-toolbar-settings', settings),
  getZhuyinDictionary: () => ipcRenderer.invoke('app:get-zhuyin-dictionary'),
  getBoardAppearance: () => ipcRenderer.invoke('app:get-board-appearance'),
  saveBoardAppearance: appearance => ipcRenderer.invoke('app:save-board-appearance', appearance),
  getPickerSettings: () => ipcRenderer.invoke('app:get-picker-settings'),
  savePickerSettings: settings => ipcRenderer.invoke('app:save-picker-settings', settings),
  showTouchKeyboard: () => ipcRenderer.invoke('app:show-touch-keyboard'),
  onPickerSettingsUpdated: callback => {
    const listener = (_event, settings) => callback(settings);
    ipcRenderer.on('app:picker-settings-updated', listener);
    return () => ipcRenderer.removeListener('app:picker-settings-updated', listener);
  },
  onBoardAppearanceUpdated: callback => {
    const listener = (_event, appearance) => callback(appearance);
    ipcRenderer.on('app:board-appearance-updated', listener);
    return () => ipcRenderer.removeListener('app:board-appearance-updated', listener);
  },
  getPages: () => ipcRenderer.invoke('app:get-pages'),
  addPage: () => ipcRenderer.invoke('app:add-page'),
  deletePage: pageIndex => ipcRenderer.invoke('app:delete-page', pageIndex),
  jumpPage: pageIndex => ipcRenderer.invoke('app:jump-page', pageIndex),
  duplicatePage: pageIndex => ipcRenderer.invoke('app:duplicate-page', pageIndex),
  movePage: (fromIndex, toIndex) => ipcRenderer.invoke('app:move-page', fromIndex, toIndex),
  deletePageRange: (startIndex, endIndex) => ipcRenderer.invoke('app:delete-page-range', startIndex, endIndex),
  exportPage: pageIndex => ipcRenderer.invoke('app:export-page', pageIndex),
  exportPagesPdf: () => ipcRenderer.invoke('app:export-pages-pdf'),
  getPagePreview: pageIndex => ipcRenderer.invoke('app:get-page-preview', pageIndex),
  onMiniBackground: callback => {
    const listener = (_event, isDark) => callback(isDark);
    ipcRenderer.on('mini:background', listener);
    return () => ipcRenderer.removeListener('mini:background', listener);
  },
  sendPresentationKey: key => ipcRenderer.invoke('app:presentation-key', key),
  onMiniPresentation: callback => {
    const listener = (_event, isPresenting) => callback(isPresenting);
    ipcRenderer.on('mini:presentation', listener);
    return () => ipcRenderer.removeListener('mini:presentation', listener);
  },
  onToolbarSettingsUpdated: callback => {
    const listener = (_event, settings) => callback(settings);
    ipcRenderer.on('app:toolbar-settings-updated', listener);
    return () => ipcRenderer.removeListener('app:toolbar-settings-updated', listener);
  },
  onPageRequest: callback => {
    const listener = (_event, request) => callback(request);
    ipcRenderer.on('app:page-request', listener);
    return () => ipcRenderer.removeListener('app:page-request', listener);
  },
  respondToPageRequest: response => {
    ipcRenderer.send('app:page-request-response', response);
  }
});
