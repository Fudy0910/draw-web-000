const { app, BrowserWindow, desktopCapturer, dialog, ipcMain, Menu, screen, shell, Tray } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const { pathToFileURL } = require('url');
const packageMetadata = require('./package.json');

let mainWindow = null;
let settingsWindow = null;
let tray = null;
let isQuitting = false;
let restoreMainAfterSettings = false;
let restoreMiniAfterSettings = false;
let restoreMiniBounds = null;
let lastMiniBounds = null;
let miniBoundsSaveTimer = null;
let nextPageRequestId = 0;
const pendingPageRequests = new Map();
const launchedHidden = process.argv.includes('--hidden');
const hasSingleInstanceLock = app.requestSingleInstanceLock();
const MINI_WIDTH = 52;
const MINI_HEIGHT = 96;
const MINI_MARGIN = 12;
const toolbarSettingIds = [
  'close', 'select', 'pen', 'eraser', 'text', 'color', 'zoom', 'undo', 'redo',
  'openFile', 'screenshot', 'pageNavigation', 'newPage', 'deletePage', 'clear',
  'save', 'minimize'
];

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow(true);
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.setKiosk(true);
  mainWindow.setFullScreen(true);
  mainWindow.show();
  mainWindow.focus();
}

function openSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    return;
  }

  restoreMainAfterSettings = !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible();
  restoreMiniAfterSettings = false;
  restoreMiniBounds = null;
  if (restoreMainAfterSettings) {
    const bounds = mainWindow.getBounds();
    restoreMiniAfterSettings = bounds.width <= 200 && bounds.height <= 100;
    if (restoreMiniAfterSettings) {
      restoreMiniBounds = bounds;
      const { bounds: displayBounds } = screen.getDisplayMatching(bounds);
      mainWindow.setAlwaysOnTop(false);
      mainWindow.setFocusable(true);
      mainWindow.setBounds(displayBounds);
      mainWindow.setKiosk(true);
      mainWindow.setFullScreen(true);
    }
    mainWindow.hide();
  }

  const win = new BrowserWindow({
    width: 560,
    height: 760,
    minWidth: 480,
    minHeight: 520,
    title: '數位白板 - 系統設定',
    icon: path.join(__dirname, 'app-icon.png'),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  settingsWindow = win;
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    if (settingsWindow === win) settingsWindow = null;
    if (restoreMainAfterSettings && !isQuitting && mainWindow && !mainWindow.isDestroyed()) {
      if (restoreMiniAfterSettings && restoreMiniBounds) {
        mainWindow.setKiosk(false);
        mainWindow.setFullScreen(false);
        mainWindow.setMinimumSize(0, 0);
        mainWindow.setFocusable(false);
        mainWindow.setAlwaysOnTop(true, 'floating');
        mainWindow.setBounds(restoreMiniBounds);
        mainWindow.showInactive();
      } else {
        showMainWindow();
      }
    }
    restoreMainAfterSettings = false;
    restoreMiniAfterSettings = false;
    restoreMiniBounds = null;
  });
  win.loadFile(path.join(__dirname, 'settings.html'));
}

function createTray() {
  tray = new Tray(path.join(__dirname, 'app-icon.png'));
  tray.setToolTip('數位白板');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '開啟全螢幕白板', click: showMainWindow },
    { label: '系統設定', click: openSettingsWindow },
    { type: 'separator' },
    { label: '結束程式', click: () => app.quit() },
    { type: 'separator' },
    {
      label: `數位白板 v${app.getVersion()}｜${packageMetadata.author} 開發｜${new Date().getFullYear()} 年`,
      enabled: false
    }
  ]));
  tray.on('click', openSettingsWindow);
}

function normalizeToolbarSettings(settings) {
  if (!settings || !Array.isArray(settings.order) || !Array.isArray(settings.hidden)) {
    throw new Error('工具列設定格式無效。');
  }
  const validIds = new Set(toolbarSettingIds);
  const order = settings.order;
  const hidden = settings.hidden;
  if (
    order.length !== toolbarSettingIds.length ||
    order.some(id => !validIds.has(id)) ||
    new Set(order).size !== toolbarSettingIds.length ||
    hidden.some(id => !validIds.has(id)) ||
    new Set(hidden).size !== hidden.length
  ) {
    throw new Error('工具列設定包含無效或重複的工具。');
  }
  return { version: 1, order: order.slice(), hidden: hidden.slice() };
}

ipcMain.handle('app:get-toolbar-settings', async () => {
  try {
    const contents = await fs.readFile(path.join(app.getPath('userData'), 'toolbar-settings.json'), 'utf8');
    const savedSettings = JSON.parse(contents);
    const normalizedSettings = normalizeToolbarSettings(savedSettings);
    if (savedSettings.version === undefined) {
      normalizedSettings.order = normalizedSettings.order.filter(id => id !== 'minimize');
      normalizedSettings.order.push('minimize');
      await fs.writeFile(
        path.join(app.getPath('userData'), 'toolbar-settings.json'),
        JSON.stringify(normalizedSettings, null, 2),
        'utf8'
      );
    } else if (savedSettings.version !== 1) {
      throw new Error('不支援此版本的工具列設定。');
    }
    return normalizedSettings;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
});

ipcMain.handle('app:save-toolbar-settings', async (_event, settings) => {
  const normalizedSettings = normalizeToolbarSettings(settings);
  const settingsPath = path.join(app.getPath('userData'), 'toolbar-settings.json');
  await fs.writeFile(settingsPath, JSON.stringify(normalizedSettings, null, 2), 'utf8');
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:toolbar-settings-updated', normalizedSettings);
  }
  return normalizedSettings;
});

const DOWNLOADABLE_FONTS = [
  { id: 'noto-sans-tc', family: 'Noto Sans TC', cssUrl: 'https://fonts.googleapis.com/css2?family=Noto+Sans+TC:wght@400;700&display=swap' },
  { id: 'noto-serif-tc', family: 'Noto Serif TC', cssUrl: 'https://fonts.googleapis.com/css2?family=Noto+Serif+TC:wght@400;700&display=swap' },
  { id: 'lxgw-wenkai-tc', family: 'LXGW WenKai TC', cssUrl: 'https://fonts.googleapis.com/css2?family=LXGW+WenKai+TC:wght@400;700&display=swap' },
  { id: 'huninn', family: 'Huninn', cssUrl: 'https://fonts.googleapis.com/css2?family=Huninn&display=swap' }
];
const FONT_CSS_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const FONT_CSS_FILE_NAME = 'font.css';
const FONT_URL_PATTERN = /url\((https:\/\/[^)]+)\)/g;

function getDownloadedFontsDir() {
  return path.join(app.getPath('userData'), 'downloaded-fonts');
}

function getDownloadableFont(id) {
  const font = DOWNLOADABLE_FONTS.find(item => item.id === id);
  if (!font) throw new Error('無效的字體。');
  return font;
}

async function readInstalledFontCss(font) {
  try {
    return await fs.readFile(path.join(getDownloadedFontsDir(), font.id, FONT_CSS_FILE_NAME), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

ipcMain.handle('fonts:list', async () => Promise.all(DOWNLOADABLE_FONTS.map(async font => {
  const css = await readInstalledFontCss(font);
  return { id: font.id, family: font.family, installed: css !== null, css };
})));

ipcMain.handle('fonts:download', async (_event, id) => {
  const font = getDownloadableFont(id);
  const response = await fetch(font.cssUrl, { headers: { 'User-Agent': FONT_CSS_USER_AGENT } });
  if (!response.ok) throw new Error(`無法取得字體資訊（HTTP ${response.status}）。`);
  const css = await response.text();

  const fontUrls = [...new Set([...css.matchAll(FONT_URL_PATTERN)].map(match => match[1]))];
  const fontDir = path.join(getDownloadedFontsDir(), font.id);
  await fs.rm(fontDir, { recursive: true, force: true });
  await fs.mkdir(fontDir, { recursive: true });

  const localUrls = new Map();
  const concurrency = 8;
  for (let start = 0; start < fontUrls.length; start += concurrency) {
    await Promise.all(fontUrls.slice(start, start + concurrency).map(async (url, offset) => {
      const fileResponse = await fetch(url);
      if (!fileResponse.ok) throw new Error(`字體檔案下載失敗（HTTP ${fileResponse.status}）。`);
      const filePath = path.join(fontDir, `${start + offset}.woff2`);
      await fs.writeFile(filePath, Buffer.from(await fileResponse.arrayBuffer()));
      localUrls.set(url, pathToFileURL(filePath).href);
    }));
  }

  const localCss = css.replace(FONT_URL_PATTERN, (_match, url) => `url(${localUrls.get(url)})`);
  await fs.writeFile(path.join(fontDir, FONT_CSS_FILE_NAME), localCss, 'utf8');
  return { id: font.id, family: font.family, installed: true };
});

function requestPageRenderer(action, data = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    throw new Error('白板尚未啟動，無法管理頁面。');
  }

  const win = mainWindow;
  const requestId = ++nextPageRequestId;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pendingPageRequests.delete(requestId);
      reject(new Error('白板頁面管理逾時，請重試。'));
    }, 30000);
    pendingPageRequests.set(requestId, { resolve, reject, timeout });

    const sendRequest = () => {
      if (win.isDestroyed()) {
        clearTimeout(timeout);
        pendingPageRequests.delete(requestId);
        reject(new Error('白板視窗已關閉，無法管理頁面。'));
        return;
      }
      win.webContents.send('app:page-request', { requestId, action, ...data });
    };
    if (win.webContents.isLoadingMainFrame()) {
      win.webContents.once('did-finish-load', sendRequest);
    } else {
      sendRequest();
    }
  });
}

ipcMain.handle('app:get-pages', () => requestPageRenderer('list'));
ipcMain.handle('app:add-page', () => requestPageRenderer('add'));
ipcMain.handle('app:get-page-preview', (_event, pageIndex) => {
  if (!Number.isInteger(pageIndex) || pageIndex < 0) {
    throw new Error('無效的頁碼。');
  }
  return requestPageRenderer('preview', { pageIndex });
});
ipcMain.handle('app:delete-page', (_event, pageIndex) => {
  if (!Number.isInteger(pageIndex) || pageIndex < 0) {
    throw new Error('無效的頁碼。');
  }
  return requestPageRenderer('delete', { pageIndex });
});

ipcMain.on('app:page-request-response', (event, response) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  if (!response || !Number.isInteger(response.requestId)) return;

  const pendingRequest = pendingPageRequests.get(response.requestId);
  if (!pendingRequest) return;
  clearTimeout(pendingRequest.timeout);
  pendingPageRequests.delete(response.requestId);
  if (typeof response.error === 'string' && response.error) {
    pendingRequest.reject(new Error(response.error));
  } else {
    pendingRequest.resolve(response.result);
  }
});

ipcMain.handle('app:confirm-close', async event => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) throw new Error('白板視窗已關閉。');

  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    title: '數位白板',
    message: '即將關閉白板，是否儲存？',
    buttons: ['是', '否'],
    defaultId: 0,
    cancelId: 1
  });
  return response === 0;
});

ipcMain.handle('app:confirm-open-file', async event => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) throw new Error('白板視窗已關閉。');

  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    title: '開啟檔案',
    message: '要先儲存目前白板嗎？',
    buttons: ['儲存並開啟', '不儲存直接開啟', '取消'],
    defaultId: 0,
    cancelId: 2
  });
  return response;
});

function getOwnWindowHandle(win) {
  const handle = win.getNativeWindowHandle();
  const value = handle.length >= 8
    ? handle.readBigUInt64LE(0)
    : BigInt(handle.readUInt32LE(0));
  return value.toString();
}

function getWindowHandleFromSourceId(sourceId) {
  const match = /^window:(\d+)(?::\d+)?$/.exec(sourceId);
  return match ? BigInt(match[1]).toString() : null;
}

function isOwnWindowSource(source, win) {
  return getWindowHandleFromSourceId(source.id) === getOwnWindowHandle(win);
}

function getCaptureSize(display = null) {
  const displays = display ? [display] : screen.getAllDisplays();
  return {
    width: Math.round(Math.max(...displays.map(item => item.bounds.width * item.scaleFactor))),
    height: Math.round(Math.max(...displays.map(item => item.bounds.height * item.scaleFactor)))
  };
}

async function updateMiniBackground(win) {
  if (win.isDestroyed()) return;
  const bounds = win.getBounds();
  if (bounds.width > 200 || bounds.height > 100) return;

  const display = screen.getDisplayMatching(bounds);
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: 320, height: 180 }
  });
  const source = sources.find(item => item.display_id === String(display.id)) || sources[0];
  if (!source || source.thumbnail.isEmpty()) {
    throw new Error('無法讀取迷你面板周圍的螢幕亮度。');
  }

  const { width, height } = source.thumbnail.getSize();
  const bitmap = source.thumbnail.toBitmap();
  const left = (bounds.x - display.bounds.x) * width / display.bounds.width;
  const top = (bounds.y - display.bounds.y) * height / display.bounds.height;
  const boxWidth = bounds.width * width / display.bounds.width;
  const boxHeight = bounds.height * height / display.bounds.height;
  const padding = 20 * width / display.bounds.width;
  const samples = [];

  [0.2, 0.5, 0.8].forEach(ratio => {
    samples.push([left - padding, top + boxHeight * ratio]);
    samples.push([left + boxWidth + padding, top + boxHeight * ratio]);
    samples.push([left + boxWidth * ratio, top - padding]);
    samples.push([left + boxWidth * ratio, top + boxHeight + padding]);
  });

  const luminance = samples.reduce((total, point) => {
    const x = Math.round(point[0]);
    const y = Math.round(point[1]);
    if (x < 0 || y < 0 || x >= width || y >= height) return total;
    const offset = (y * width + x) * 4;
    const blue = bitmap[offset];
    const green = bitmap[offset + 1];
    const red = bitmap[offset + 2];
    return total + (0.2126 * red + 0.7152 * green + 0.0722 * blue);
  }, 0) / samples.filter(point =>
    point[0] >= 0 && point[1] >= 0 && point[0] < width && point[1] < height
  ).length;

  if (Number.isFinite(luminance)) {
    win.webContents.send('mini:background', luminance < 105);
  }
}

ipcMain.handle('capture:screen', async event => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const display = win && !win.isDestroyed()
    ? screen.getDisplayMatching(win.getBounds())
    : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const wasVisible = !!win && !win.isDestroyed() && win.isVisible();

  if (wasVisible) win.hide();
  try {
    await new Promise(resolve => setTimeout(resolve, 150));
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: getCaptureSize(display)
    });
    const source = sources.find(item => item.display_id === String(display.id));
    if (!source || source.thumbnail.isEmpty()) {
      throw new Error('無法擷取目前螢幕，請重試。');
    }
    return source.thumbnail.toDataURL();
  } finally {
    if (wasVisible && !win.isDestroyed()) win.showInactive();
  }
});

ipcMain.handle('capture:list-windows', async () => {
  const sources = await desktopCapturer.getSources({
    types: ['window'],
    thumbnailSize: { width: 640, height: 360 },
    fetchWindowIcons: true
  });
  return sources
    .filter(source => !mainWindow || !isOwnWindowSource(source, mainWindow))
    .map(source => ({
      id: source.id,
      name: source.name.trim() || `未命名視窗 (${source.id})`,
      thumbnail: source.thumbnail.toDataURL()
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-TW'));
});

ipcMain.handle('capture:window', async (_event, sourceId) => {
  if (typeof sourceId !== 'string' || !sourceId.startsWith('window:')) {
    throw new Error('無效的視窗來源。');
  }

  const sources = await desktopCapturer.getSources({
    types: ['window'],
    thumbnailSize: getCaptureSize()
  });
  const source = sources.find(item =>
    item.id === sourceId && (!mainWindow || !isOwnWindowSource(item, mainWindow))
  );

  if (!source || source.thumbnail.isEmpty()) {
    throw new Error('無法擷取所選視窗，請重新選取。');
  }
  return source.thumbnail.toDataURL();
});

ipcMain.handle('file:save-whiteboard', async (event, content) => {
  if (typeof content !== 'string') {
    throw new Error('無效的白板檔案內容。');
  }

  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) {
    throw new Error('白板視窗已關閉，無法儲存。');
  }

  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: '儲存可續畫白板檔',
    defaultPath: path.join(app.getPath('downloads'), '數位白板.dwb'),
    filters: [{ name: '可續畫白板檔', extensions: ['dwb'] }]
  });
  if (canceled || !filePath) return { canceled: true };

  const outputPath = filePath.toLowerCase().endsWith('.dwb')
    ? filePath
    : `${filePath}.dwb`;
  await fs.writeFile(outputPath, content, 'utf8');
  return { canceled: false, filePath: outputPath };
});

ipcMain.handle('app:hide-to-tray', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
});

ipcMain.handle('app:minimize-to-corner', async event => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return;

  const { workArea } = screen.getDisplayMatching(win.getBounds());
  const requestedBounds = lastMiniBounds || {
    x: workArea.x + workArea.width - MINI_WIDTH - MINI_MARGIN,
    y: workArea.y + workArea.height - MINI_HEIGHT - MINI_MARGIN,
    width: MINI_WIDTH,
    height: MINI_HEIGHT
  };
  const bounds = {
    x: Math.max(workArea.x, Math.min(requestedBounds.x, workArea.x + workArea.width - MINI_WIDTH)),
    y: Math.max(workArea.y, Math.min(requestedBounds.y, workArea.y + workArea.height - MINI_HEIGHT)),
    width: MINI_WIDTH,
    height: MINI_HEIGHT
  };

  const waitForPaint = () => win.webContents.executeJavaScript(
    'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'
  );

  // 視窗保持透明度 0，直到迷你面板已在小視窗內繪製完成，避免全螢幕透明視窗顯示黑色。
  win.setOpacity(0);
  try {
    await win.webContents.executeJavaScript("document.body.classList.add('compact')");
    await waitForPaint();
    win.setKiosk(false);
    win.setFullScreen(false);
    win.setResizable(false);
    win.setMinimumSize(0, 0);
    win.setFocusable(false);
    win.setAlwaysOnTop(true, 'floating');
    win.setBounds(bounds);
    lastMiniBounds = bounds;
    fs.writeFile(
      path.join(app.getPath('userData'), 'mini-bounds.json'),
      JSON.stringify(bounds),
      'utf8'
    ).catch(error => console.error('無法儲存迷你面板位置。', error));
    await waitForPaint();
  } finally {
    if (!win.isDestroyed()) {
      win.setOpacity(1);
      win.showInactive();
    }
  }
  if (win.isDestroyed()) return;
  updateMiniBackground(win).catch(error => {
    console.error('無法判斷迷你面板周圍的亮度。', error);
  });
});

ipcMain.handle('app:restore-canvas', event => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return;

  const { bounds } = screen.getDisplayMatching(win.getBounds());
  win.setAlwaysOnTop(false);
  win.setFocusable(true);
  win.setResizable(false);
  win.setMinimumSize(720, 480);
  win.setBounds(bounds);
  win.setKiosk(true);
  win.setFullScreen(true);
  win.show();
  win.focus();
});

function createWindow(showOnReady = true) {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    resizable: false,
    minWidth: 720,
    minHeight: 480,
    title: '數位白板',
    icon: path.join(__dirname, 'app-icon.png'),
    backgroundColor: '#00000000',
    frame: false,
    transparent: true,
    fullscreen: true,
    kiosk: true,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow = win;
  win.once('ready-to-show', () => {
    if (showOnReady) showMainWindow();
  });
  win.on('close', event => {
    if (isQuitting) return;
    event.preventDefault();
    win.hide();
  });
  let backgroundCheckTimer = null;
  win.on('move', () => {
    if (win.isDestroyed()) return;
    const bounds = win.getBounds();
    if (bounds.width > 200 || bounds.height > 100) return;

    const { workArea } = screen.getDisplayMatching(bounds);
    const x = Math.max(workArea.x, Math.min(bounds.x, workArea.x + workArea.width - bounds.width));
    const y = Math.max(workArea.y, Math.min(bounds.y, workArea.y + workArea.height - bounds.height));
    if (x !== bounds.x || y !== bounds.y) win.setPosition(x, y);
    lastMiniBounds = { x, y, width: bounds.width, height: bounds.height };
    clearTimeout(miniBoundsSaveTimer);
    miniBoundsSaveTimer = setTimeout(() => {
      fs.writeFile(
        path.join(app.getPath('userData'), 'mini-bounds.json'),
        JSON.stringify(lastMiniBounds),
        'utf8'
      ).catch(error => console.error('無法儲存迷你面板位置。', error));
    }, 250);

    clearTimeout(backgroundCheckTimer);
    backgroundCheckTimer = setTimeout(() => {
      updateMiniBackground(win).catch(error => {
        console.error('無法判斷迷你面板周圍的亮度。', error);
      });
    }, 500);
  });
  win.on('closed', () => {
    clearTimeout(backgroundCheckTimer);
    if (mainWindow === win) mainWindow = null;
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

if (hasSingleInstanceLock) {
  app.on('before-quit', () => {
    isQuitting = true;
  });

  app.whenReady().then(() => {
    fs.readFile(path.join(app.getPath('userData'), 'mini-bounds.json'), 'utf8')
      .then(contents => {
        const bounds = JSON.parse(contents);
        if (
          bounds &&
          ['x', 'y', 'width', 'height'].every(key =>
            typeof bounds[key] === 'number' && Number.isFinite(bounds[key])
          ) &&
          bounds.width > 0 &&
          bounds.height > 0
        ) {
          lastMiniBounds = bounds;
        }
      })
      .catch(error => {
        if (error.code !== 'ENOENT') console.error('無法載入迷你面板位置。', error);
      })
      .finally(() => {
        if (app.isPackaged) {
          app.setLoginItemSettings({
            openAtLogin: true,
            args: ['--hidden']
          });
        }
        createTray();
        createWindow(!launchedHidden);
      });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow(true);
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
