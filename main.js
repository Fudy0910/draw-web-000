const { app, BrowserWindow, desktopCapturer, dialog, ipcMain, Menu, screen, shell, Tray } = require('electron');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const fs = require('fs/promises');
const { promisify } = require('util');
const { gunzip } = require('zlib');
const packageMetadata = require('./package.json');
const registerUpdater = require('./updater');
const gunzipAsync = promisify(gunzip);

let mainWindow = null;
let settingsWindow = null;
let activeSplash = null;
let tray = null;
let isQuitting = false;
let restoreMainAfterSettings = false;
let restoreMiniAfterSettings = false;
let restoreMiniBounds = null;
let lastMiniBounds = null;
let miniModeActive = false;
let ghostModeActive = false;
// 書寫時視窗暫時放大為全螢幕，此處保留工具列原本的位置。
let ghostToolbarBounds = null;
let pendingOpenFiles = [];
let rendererReady = false;
let miniBoundsSaveTimer = null;
let isFirstMinimize = true;
let nextPageRequestId = 0;
const pendingPageRequests = new Map();
const launchedHidden = process.argv.includes('--hidden');
// 改名後沿用原本的資料夾存放設定，避免既有的設定遺失；須在取得單一執行個體鎖定前設定。
app.setPath('userData', path.join(app.getPath('appData'), 'digital-whiteboard'));
app.setName('IWB 3');
const hasSingleInstanceLock = app.requestSingleInstanceLock();
const MINI_WIDTH = 52;
const MINI_HEIGHT = 96;
const MINI_MARGIN = 12;
const MINI_PRESENTATION_HEIGHT = 210;
const MINI_MAX_HEIGHT = 240;
const GHOST_WIDTH = 44;
// 透明工具列全部按鈕顯示時的高度；實際高度依工具列設定由白板頁面提供。
const GHOST_HEIGHT = 424;
// 全螢幕書寫時的透明度需低於 100%，後方的 Chrome／Edge 才不會判定被完全遮住而停止繪製。
const GHOST_DRAW_OPACITY = 0.99;
const SPLASH_AREA_RATIO = 2 / 9;
const SPLASH_IMAGE_ASPECT = 1334 / 744;
const SPLASH_MARGIN = 48;
// 啟動畫面異常時每個階段最多等待的時間，避免白板因此無法開啟。
const SPLASH_PHASE_TIMEOUT_MS = 5000;
const PRESENTATION_KEYS = new Set(['prev', 'next', 'esc']);
// 常駐的 PowerShell 程序：偵測前景的放映視窗（PowerPoint 投影片放映、瀏覽器全螢幕簡報等），並送出翻頁／結束按鍵。
const PRESENTATION_HELPER_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class WinInfo { public string Cls; public string Title; public uint Pid; public bool Covers; public bool Zoomed; public bool Busy; }
public static class Win32 {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct MONITORINFO { public int cbSize; public RECT rcMonitor; public RECT rcWork; public int dwFlags; }
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr m, ref MONITORINFO i);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("shell32.dll")] static extern int SHQueryUserNotificationState(out int state);

  static string ClassOf(IntPtr h) { var sb = new StringBuilder(256); GetClassName(h, sb, 256); return sb.ToString(); }

  public static List<IntPtr> VisibleWindowsOfClass(string cls) {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => { if (IsWindowVisible(h) && ClassOf(h) == cls) list.Add(h); return true; }, IntPtr.Zero);
    return list;
  }

  public static WinInfo Info(IntPtr h) {
    RECT r;
    if (h == IntPtr.Zero || !GetWindowRect(h, out r)) return null;
    var title = new StringBuilder(512); GetWindowText(h, title, 512);
    uint pid; GetWindowThreadProcessId(h, out pid);
    bool covers = false;
    IntPtr mon = MonitorFromWindow(h, 2);
    var mi = new MONITORINFO(); mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
    if (mon != IntPtr.Zero && GetMonitorInfo(mon, ref mi)) {
      covers = r.Left <= mi.rcMonitor.Left + 4 && r.Top <= mi.rcMonitor.Top + 4 && r.Right >= mi.rcMonitor.Right - 4 && r.Bottom >= mi.rcMonitor.Bottom - 4;
    }
    int state;
    bool busy = SHQueryUserNotificationState(out state) == 0 && (state == 2 || state == 3 || state == 4);
    return new WinInfo { Cls = ClassOf(h), Title = title.ToString(), Pid = pid, Covers = covers, Zoomed = IsZoomed(h), Busy = busy };
  }

  public static void SendKey(IntPtr target, byte vk) {
    if (GetForegroundWindow() != target) {
      if (IsIconic(target)) ShowWindow(target, 9);
      keybd_event(0x12, 0, 0, UIntPtr.Zero);
      keybd_event(0x12, 0, 2, UIntPtr.Zero);
      SetForegroundWindow(target);
      System.Threading.Thread.Sleep(120);
    }
    keybd_event(vk, 0, 1, UIntPtr.Zero);
    keybd_event(vk, 0, 3, UIntPtr.Zero);
  }
}
'@

$browsers = 'chrome','msedge','firefox','brave','opera','vivaldi','iexplore'
$viewers = 'acrord32','acrobat','sumatrapdf','foxitreader','foxitpdfreader','wpp','wppt','soffice','soffice.bin'
$videoTitle = 'YouTube|Netflix|bilibili|Twitch|Disney|Prime Video'

function Test-Presentation($h) {
  $i = [Win32]::Info($h)
  if ($i -eq $null) { return $false }
  $name = ''
  try { $name = (Get-Process -Id $i.Pid).ProcessName.ToLower() } catch {}
  if ($name -eq 'powerpnt') {
    return ($i.Cls -eq 'screenClass') -or ($i.Title -match 'PowerPoint (Slide Show|投影片放映)')
  }
  $fullscreen = $i.Covers -and ((-not $i.Zoomed) -or $i.Busy)
  if (-not $fullscreen) { return $false }
  if ($browsers -contains $name) { return -not ($i.Title -match $videoTitle) }
  return ($viewers -contains $name)
}

function Find-Target {
  $fg = [Win32]::GetForegroundWindow()
  if (Test-Presentation $fg) { return $fg }
  foreach ($cls in 'screenClass','SALFRAME') {
    foreach ($h in [Win32]::VisibleWindowsOfClass($cls)) {
      if (Test-Presentation $h) { return $h }
    }
  }
  return [IntPtr]::Zero
}

$keys = @{ prev = 0x25; next = 0x27; esc = 0x1B }
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($line -eq $null) { break }
  $parts = $line.Split(' ')
  $result = '0'
  try {
    $target = Find-Target
    if ($target.ToInt64() -ne 0) {
      $result = '1'
      if ($keys.ContainsKey($parts[1])) { [Win32]::SendKey($target, [byte]$keys[$parts[1]]) }
    }
  } catch {}
  [Console]::Out.WriteLine($parts[0] + '|' + $result)
  [Console]::Out.Flush()
}
`;
const toolbarSettingIds = [
  'close', 'select', 'pen', 'eraser', 'text', 'shape', 'color', 'zoom', 'undo', 'redo',
  'openFile', 'screenshot', 'timer', 'picker', 'classroom', 'pageNavigation', 'newPage', 'deletePage', 'clear',
  'save', 'minimize'
];
const ghostToolbarIds = [
  'mouse', 'select', 'pen', 'highlighter', 'eraser', 'color', 'capture', 'clear', 'settings', 'exit'
];

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const filePaths = findOpenableFileArgs(argv);
    if (filePaths.length > 0) {
      openFilesFromPaths(filePaths);
    } else {
      openWhiteboard();
    }
  });
}

const OPENABLE_FILE_REGEX = /\.(dwb|pdf|jpe?g|png|gif|webp|bmp|svg|ico|heic|heif|tiff?|odp|otp|odt|ods|odg|ppt|pptx|pps|ppsx|doc|docx|xls|xlsx)$/i;

function findOpenableFileArgs(argv) {
  return argv.slice(1).filter(arg => typeof arg === 'string' && OPENABLE_FILE_REGEX.test(arg));
}

async function readOpenableFiles(filePaths) {
  const files = [];
  for (const filePath of filePaths) {
    try {
      files.push({ name: path.basename(filePath), data: await fs.readFile(filePath) });
    } catch (error) {
      dialog.showErrorBox('IWB 3', `無法讀取檔案：${error.message}`);
    }
  }
  return files;
}

// 白板顯示後才送出待開啟的檔案，讓儲存詢問與載入提示不會出現在啟動畫面期間。
function deliverPendingOpenFiles() {
  if (
    pendingOpenFiles.length === 0 || !rendererReady ||
    !mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()
  ) return;
  const files = pendingOpenFiles;
  pendingOpenFiles = [];
  mainWindow.webContents.send('app:open-files', files);
}

// 從外部開啟白板支援的檔案時（包含迷你模式）直接在白板開啟，詢問是否繼續白板內容由白板頁面處理。
async function openFilesFromPaths(filePaths) {
  const files = await readOpenableFiles(filePaths);
  if (files.length === 0) return;
  pendingOpenFiles = pendingOpenFiles.concat(files);
  openWhiteboard(() => {
    restoreCanvasWindow(mainWindow);
    deliverPendingOpenFiles();
  });
}

function isMiniWindow(win) {
  if (!win || win.isDestroyed() || !win.isVisible()) return false;
  // 透明工具列按鈕較少時也很矮小，不可當成迷你面板。
  if (ghostModeActive && win === mainWindow) return false;
  const bounds = win.getBounds();
  return bounds.width <= 200 && bounds.height <= MINI_MAX_HEIGHT;
}

let presentationHelper = null;
let presentationHelperBuffer = '';
let presentationRequestId = 0;
let presentationActive = false;
let presentationPollBusy = false;
const presentationPending = new Map();
let touchKeyboardHelper = null;
let touchKeyboardHelperBuffer = '';
let touchKeyboardRequestId = 0;
const touchKeyboardPending = new Map();

const TOUCH_KEYBOARD_HELPER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class TouchKeyboardHelper {
  [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  public static extern IntPtr FindWindowW(string className, string windowName);
  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")]
  public static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int x, int y, int width, int height, uint flags);
  [ComImport, Guid("37C994E7-432B-4834-A2F7-DCE1F13B834B")]
  [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface ITipInvocation {
    void Toggle(IntPtr hwnd);
  }
  [ComImport, Guid("4CE576FA-83DC-4F88-951C-9D0782B4E376")]
  public class UIHostNoLaunch {}
  public static void Toggle(IntPtr hwnd) {
    ((ITipInvocation)new UIHostNoLaunch()).Toggle(hwnd);
  }
}
'@
[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($line -eq $null) { break }
  $parts = $line.Split(' ')
  $id = $parts[0]
  $result = '0'
  try {
    $handle = [TouchKeyboardHelper]::FindWindowW('IPTip_Main_Window', $null)
    if ($handle -ne [IntPtr]::Zero -and [TouchKeyboardHelper]::IsWindowVisible($handle)) {
      [TouchKeyboardHelper]::SetWindowPos($handle, [IntPtr]::new(-1), 0, 0, 0, 0, 0x53) | Out-Null
    } else {
      [TouchKeyboardHelper]::Toggle([IntPtr]::new([Int64]$parts[1]))
    }
    $result = '1'
  } catch {
    $tabTip = Join-Path $env:CommonProgramFiles 'microsoft shared\ink\TabTip.exe'
    if (Test-Path -LiteralPath $tabTip) {
      Start-Process -FilePath $tabTip
      $result = '1'
    }
  }
  [Console]::Out.WriteLine($id + '|' + $result)
  [Console]::Out.Flush()
}
`;

function stopTouchKeyboardHelper() {
  const child = touchKeyboardHelper;
  touchKeyboardHelper = null;
  touchKeyboardHelperBuffer = '';
  if (child) child.kill();
  touchKeyboardPending.forEach(resolve => resolve(false));
  touchKeyboardPending.clear();
}

function ensureTouchKeyboardHelper() {
  if (touchKeyboardHelper) return touchKeyboardHelper;
  const encoded = Buffer.from(TOUCH_KEYBOARD_HELPER_SCRIPT, 'utf16le').toString('base64');
  const child = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded
  ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => console.error('Windows 觸控式鍵盤程序錯誤。', chunk.trim()));
  child.stdout.on('data', chunk => {
    touchKeyboardHelperBuffer += chunk;
    const lines = touchKeyboardHelperBuffer.split(/\r?\n/);
    touchKeyboardHelperBuffer = lines.pop();
    lines.forEach(line => {
      if (line === 'READY') return;
      const [id, result] = line.split('|');
      const resolve = touchKeyboardPending.get(Number(id));
      if (resolve) {
        touchKeyboardPending.delete(Number(id));
        resolve(result === '1');
      }
    });
  });
  child.stdin.on('error', error => {
    console.error('觸控鍵盤程序無法接收指令。', error);
    if (touchKeyboardHelper === child) stopTouchKeyboardHelper();
  });
  child.on('error', error => {
    console.error('無法啟動 Windows 觸控式鍵盤程序。', error);
    if (touchKeyboardHelper === child) stopTouchKeyboardHelper();
  });
  child.on('exit', code => {
    if (touchKeyboardHelper === child) {
      if (code !== 0) console.error(`Windows 觸控式鍵盤程序已結束（${code}）。`);
      stopTouchKeyboardHelper();
    }
  });
  touchKeyboardHelper = child;
  return child;
}

function runTouchKeyboardHelper(windowHandle) {
  return new Promise(resolve => {
    try {
      const child = ensureTouchKeyboardHelper();
      const id = ++touchKeyboardRequestId;
      const timer = setTimeout(() => {
        if (touchKeyboardPending.delete(id)) {
          console.error('呼叫 Windows 觸控式鍵盤逾時。');
          resolve(false);
        }
      }, 5000);
      touchKeyboardPending.set(id, result => {
        clearTimeout(timer);
        resolve(result);
      });
      child.stdin.write(`${id} ${windowHandle}\n`, error => {
        if (error && touchKeyboardPending.delete(id)) {
          clearTimeout(timer);
          console.error('無法傳送觸控鍵盤指令。', error);
          resolve(false);
        }
      });
    } catch (error) {
      console.error('觸控鍵盤程序無法使用。', error);
      resolve(false);
    }
  });
}

function stopPresentationHelper() {
  const child = presentationHelper;
  presentationHelper = null;
  presentationHelperBuffer = '';
  if (child) child.kill();
  presentationPending.forEach(resolve => resolve('0'));
  presentationPending.clear();
}

function ensurePresentationHelper() {
  if (presentationHelper) return presentationHelper;
  const encoded = Buffer.from(PRESENTATION_HELPER_SCRIPT, 'utf16le').toString('base64');
  const child = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded
  ], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    presentationHelperBuffer += chunk;
    const lines = presentationHelperBuffer.split(/\r?\n/);
    presentationHelperBuffer = lines.pop();
    lines.forEach(line => {
      const [id, result] = line.split('|');
      const resolve = presentationPending.get(Number(id));
      if (resolve) {
        presentationPending.delete(Number(id));
        resolve(result);
      }
    });
  });
  child.stdin.on('error', () => {});
  child.on('error', error => {
    console.error('無法啟動簡報偵測程序。', error);
    if (presentationHelper === child) stopPresentationHelper();
  });
  child.on('exit', () => {
    if (presentationHelper === child) stopPresentationHelper();
  });
  presentationHelper = child;
  return child;
}

function runPresentationHelper(command) {
  return new Promise(resolve => {
    try {
      const child = ensurePresentationHelper();
      const id = ++presentationRequestId;
      const timer = setTimeout(() => {
        if (presentationPending.delete(id)) resolve('0');
      }, 8000);
      presentationPending.set(id, result => {
        clearTimeout(timer);
        resolve(result);
      });
      child.stdin.write(`${id} ${command}\n`);
    } catch (error) {
      console.error('簡報偵測程序無法使用。', error);
      resolve('0');
    }
  });
}

function applyMiniPresentation(win, active) {
  const bounds = win.getBounds();
  const height = active ? MINI_PRESENTATION_HEIGHT : MINI_HEIGHT;
  if (active !== presentationActive || bounds.height !== height) {
    // 以視窗底部為基準伸縮，讓迷你面板維持在角落。
    const { workArea } = screen.getDisplayMatching(bounds);
    const bottom = bounds.y + bounds.height;
    const y = Math.max(workArea.y, Math.min(bottom - height, workArea.y + workArea.height - height));
    lastMiniBounds = { x: bounds.x, y: y + height - MINI_HEIGHT, width: MINI_WIDTH, height: MINI_HEIGHT };
    win.webContents.send('mini:presentation', active);
    win.setBounds({ x: bounds.x, y, width: MINI_WIDTH, height });
  }
  presentationActive = active;
}

// 迷你面板顯示時才偵測是否正在放映簡報；離開迷你模式即停止偵測並釋放 PowerShell 程序。
async function pollPresentation() {
  if (presentationPollBusy) return;
  const win = mainWindow;
  if (!win || win.isDestroyed() || process.platform !== 'win32' || !isMiniWindow(win)) {
    if (presentationActive || presentationHelper) {
      presentationActive = false;
      stopPresentationHelper();
      if (win && !win.isDestroyed()) win.webContents.send('mini:presentation', false);
    }
    return;
  }
  presentationPollBusy = true;
  try {
    const active = (await runPresentationHelper('detect')) === '1';
    if (!win.isDestroyed() && isMiniWindow(win)) applyMiniPresentation(win, active);
  } finally {
    presentationPollBusy = false;
  }
}

ipcMain.handle('app:presentation-key', async (_event, key) => {
  if (!PRESENTATION_KEYS.has(key) || process.platform !== 'win32') return false;
  const result = await runPresentationHelper(key);
  setTimeout(() => pollPresentation().catch(() => {}), 400);
  return result === '1';
});

ipcMain.handle('app:show-touch-keyboard', async event => {
  if (process.platform !== 'win32') return false;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win !== mainWindow || win.isDestroyed()) return false;
  const nativeHandle = win.getNativeWindowHandle();
  const windowHandle = nativeHandle.length === 8
    ? nativeHandle.readBigUInt64LE().toString()
    : String(nativeHandle.readUInt32LE());
  const opened = await runTouchKeyboardHelper(windowHandle);
  if (!opened) console.error('無法顯示 Windows 觸控式鍵盤。');
  return opened;
});

function waitForPaint(win) {
  return win.webContents.executeJavaScript(
    'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'
  );
}

// 切換大小時先隱藏視窗，避免透明視窗閃出黑色或拉伸的畫面。
async function setGhostBounds(win, bounds, layout) {
  win.setOpacity(0);
  try {
    win.webContents.send('app:ghost-layout', layout);
    win.setBounds(bounds);
    await waitForPaint(win);
  } finally {
    // 有 layout 代表全螢幕書寫中
    if (!win.isDestroyed()) win.setOpacity(layout ? GHOST_DRAW_OPACITY : 1);
  }
}

// 在桌面上書寫時放大為全螢幕；滑鼠模式只保留工具列，讓其餘畫面可直接操作。
async function setGhostDrawing(win, drawing) {
  if (drawing === Boolean(ghostToolbarBounds)) return;
  if (!drawing) {
    const bounds = ghostToolbarBounds;
    ghostToolbarBounds = null;
    await setGhostBounds(win, bounds, null);
    return;
  }
  ghostToolbarBounds = win.getBounds();
  const display = screen.getDisplayMatching(ghostToolbarBounds).bounds;
  await setGhostBounds(win, display, ghostLayoutFor(ghostToolbarBounds));
}

function leaveGhostMode(win) {
  if (!ghostModeActive || !win || win.isDestroyed()) return;
  ghostModeActive = false;
  ghostToolbarBounds = null;
  win.setOpacity(1);
  win.setAlwaysOnTop(false);
  win.setFocusable(true);
  win.setMinimumSize(720, 480);
  win.setBounds(screen.getDisplayMatching(win.getBounds()).bounds);
  win.webContents.send('app:ghost-ended');
}

function getGhostWindow(event) {
  const win = BrowserWindow.fromWebContents(event.sender);
  return ghostModeActive && win && win === mainWindow && !win.isDestroyed() ? win : null;
}

// 透明工具列固定在螢幕側邊並垂直置中。
function ghostBoundsAt(x, workArea, toolbarHeight) {
  const height = Math.min(Math.round(toolbarHeight) || GHOST_HEIGHT, workArea.height);
  return { x, y: workArea.y + Math.round((workArea.height - height) / 2), width: GHOST_WIDTH, height };
}

// 全螢幕書寫中時，以相對於螢幕的位置告知頁面工具列應放在哪裡。
function ghostLayoutFor(bounds) {
  const display = screen.getDisplayMatching(bounds).bounds;
  return { x: bounds.x - display.x, y: bounds.y - display.y, width: bounds.width, height: bounds.height };
}

ipcMain.handle('app:enter-ghost', async (event, onLeft, toolbarHeight) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (process.platform !== 'win32' || !win || win !== mainWindow || win.isDestroyed() || ghostModeActive) return false;

  const { workArea } = screen.getDisplayMatching(win.getBounds());
  const x = onLeft ? workArea.x : workArea.x + workArea.width - GHOST_WIDTH;
  const bounds = ghostBoundsAt(x, workArea, toolbarHeight);
  ghostModeActive = true;

  win.setOpacity(0);
  try {
    win.setKiosk(false);
    win.setFullScreen(false);
    win.setResizable(false);
    win.setMinimumSize(0, 0);
    win.setFocusable(false);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setBounds(bounds);
    win.blur();
    await waitForPaint(win);
  } finally {
    if (!win.isDestroyed()) win.setOpacity(1);
  }
  if (!ghostModeActive || win.isDestroyed()) return false;
  win.showInactive();
  raiseMiniWindow(win);
  return true;
});

ipcMain.handle('app:ghost-draw', async (event, drawing) => {
  const win = getGhostWindow(event);
  if (win) await setGhostDrawing(win, Boolean(drawing));
});

ipcMain.handle('app:ghost-resize', (event, toolbarHeight) => {
  const win = getGhostWindow(event);
  if (!win) return;
  const current = ghostToolbarBounds || win.getBounds();
  const { workArea } = screen.getDisplayMatching(current);
  const bounds = ghostBoundsAt(current.x, workArea, toolbarHeight);
  if (!ghostToolbarBounds) {
    win.setBounds(bounds);
    return;
  }
  ghostToolbarBounds = bounds;
  win.webContents.send('app:ghost-layout', ghostLayoutFor(bounds));
});

ipcMain.handle('app:open-settings', event => {
  if (getGhostWindow(event)) openSettingsWindow();
});

// 迷你面板與透明工具列必須永遠在最上層，包含蓋過其他置頂視窗與工作列。
function raiseMiniWindow(win) {
  // 擷取畫面時視窗暫時隱藏，此時不可重新置頂。
  const isGhostWindow = ghostModeActive && win && !win.isDestroyed() && win.isVisible();
  if (!isMiniWindow(win) && !isGhostWindow) return;
  win.setAlwaysOnTop(true, 'screen-saver');
  win.moveTop();
}

// Alt+Tab 切換到迷你面板時，Windows 可能還原成最大化／全螢幕狀態，因此在迷你模式下強制回到迷你尺寸。
function keepMiniCompact(win) {
  if (!miniModeActive || !win || win.isDestroyed() || !lastMiniBounds) return;
  const height = presentationActive ? MINI_PRESENTATION_HEIGHT : MINI_HEIGHT;
  const target = {
    x: lastMiniBounds.x,
    y: lastMiniBounds.y + MINI_HEIGHT - height,
    width: MINI_WIDTH,
    height
  };
  const bounds = win.getBounds();
  const needsFix = win.isFullScreen() || win.isKiosk() || win.isMaximized() || win.isMinimized() ||
    bounds.width > 200 || bounds.height > MINI_MAX_HEIGHT;
  if (!needsFix) return;
  if (win.isKiosk()) win.setKiosk(false);
  if (win.isFullScreen()) win.setFullScreen(false);
  if (win.isMaximized()) win.unmaximize();
  win.setResizable(false);
  win.setMinimumSize(0, 0);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setBounds(target);
  win.showInactive();
  raiseMiniWindow(win);
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow(true);
    return;
  }
  miniModeActive = false;
  leaveGhostMode(mainWindow);
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.setKiosk(true);
  mainWindow.setFullScreen(true);
  mainWindow.show();
  mainWindow.focus();
}

// 在白板所在螢幕的正中央播放啟動畫面，圖示約佔螢幕面積的 2/9；白板顯示後呼叫 finish() 淡出並關閉。
function startSplash() {
  if (activeSplash) return activeSplash;

  const { x, y, width, height } = screen.getDisplayMatching(mainWindow.getBounds()).bounds;
  const imageHeight = Math.sqrt(width * height * SPLASH_AREA_RATIO / SPLASH_IMAGE_ASPECT);
  const windowWidth = Math.round(imageHeight * SPLASH_IMAGE_ASPECT) + SPLASH_MARGIN * 2;
  const windowHeight = Math.round(imageHeight) + SPLASH_MARGIN * 2;
  const win = new BrowserWindow({
    x: Math.round(x + (width - windowWidth) / 2),
    y: Math.round(y + (height - windowHeight) / 2),
    width: windowWidth,
    height: windowHeight,
    title: 'IWB 3',
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setIgnoreMouseEvents(true);

  const play = phase => {
    if (win.isDestroyed()) return Promise.resolve();
    return Promise.race([
      win.webContents.executeJavaScript(`playSplash('${phase}')`),
      new Promise(resolve => setTimeout(resolve, SPLASH_PHASE_TIMEOUT_MS))
    ]).catch(error => console.error('無法播放啟動畫面動畫。', error));
  };
  const splash = {
    intro: win.loadFile(path.join(__dirname, 'splash.html'), { query: { margin: String(SPLASH_MARGIN) } })
      .then(() => {
        win.showInactive();
        return play('intro');
      })
      .catch(error => console.error('無法載入啟動畫面。', error)),
    finish: () => {
      splash.finish = () => {};
      play('outro').then(() => {
        if (!win.isDestroyed()) win.destroy();
      });
    }
  };
  win.once('closed', () => {
    if (activeSplash === splash) activeSplash = null;
  });
  activeSplash = splash;
  return splash;
}

// 先播放啟動畫面，待進場動畫（以及 ready，若有提供）完成後才以 reveal 顯示白板。
function revealAfterSplash(reveal, ready) {
  const splash = startSplash();
  Promise.all([splash.intro, ready]).then(() => {
    try {
      if (!isQuitting) reveal();
    } finally {
      splash.finish();
    }
  });
}

// 白板不在畫面上（已關閉到系統匣或尚未顯示）時先播放啟動畫面；已顯示的白板或迷你面板則直接切換。
function openWhiteboard(reveal = showMainWindow) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow(true);
  } else if (mainWindow.isVisible()) {
    reveal();
  } else {
    revealAfterSplash(() => {
      reveal();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('app:whiteboard-reopened');
      }
    });
  }
}

function openSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    return;
  }

  // 透明模式的工具列保留在畫面上，關閉設定後仍停留在透明模式。
  restoreMainAfterSettings = !ghostModeActive &&
    !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible();
  restoreMiniAfterSettings = false;
  restoreMiniBounds = null;
  if (restoreMainAfterSettings) {
    const bounds = mainWindow.getBounds();
    restoreMiniAfterSettings = bounds.width <= 200 && bounds.height <= MINI_MAX_HEIGHT;
    if (restoreMiniAfterSettings) {
      restoreMiniBounds = bounds;
      miniModeActive = false;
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
    width: 900,
    height: 900,
    minWidth: 720,
    minHeight: 600,
    title: 'IWB 3 - 系統設定',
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
  win.once('ready-to-show', () => {
    // 透明模式下前景是其他程式，需置頂才不會開在它後面。
    if (ghostModeActive) win.setAlwaysOnTop(true);
    win.show();
  });
  win.on('closed', () => {
    if (settingsWindow === win) settingsWindow = null;
    if (restoreMainAfterSettings && !isQuitting && mainWindow && !mainWindow.isDestroyed()) {
      if (restoreMiniAfterSettings && restoreMiniBounds) {
        mainWindow.setKiosk(false);
        mainWindow.setFullScreen(false);
        mainWindow.setMinimumSize(0, 0);
        mainWindow.setFocusable(false);
        mainWindow.setAlwaysOnTop(true, 'screen-saver');
        mainWindow.setBounds(restoreMiniBounds);
        miniModeActive = true;
        mainWindow.showInactive();
        raiseMiniWindow(mainWindow);
      } else {
        showMainWindow();
      }
    }
    restoreMainAfterSettings = false;
    restoreMiniAfterSettings = false;
    restoreMiniBounds = null;
  });
  // 從透明模式開啟時，直接顯示透明模式工具列設定。
  win.loadFile(path.join(__dirname, 'settings.html'), ghostModeActive ? { query: { toolbar: 'ghost' } } : {});
}

function createTray() {
  tray = new Tray(path.join(__dirname, 'app-icon.png'));
  tray.setToolTip('IWB 3');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '開啟全螢幕白板', click: () => openWhiteboard() },
    { label: '系統設定', click: openSettingsWindow },
    { type: 'separator' },
    { label: '結束程式', click: () => app.quit() },
    { type: 'separator' },
    {
      label: `IWB 3 v${app.getVersion()}｜${packageMetadata.author} 開發｜${new Date().getFullYear()} 年`,
      enabled: false
    }
  ]));
  tray.on('click', openSettingsWindow);
}

function normalizeToolbarProfile(settings, toolIds) {
  if (!settings || !Array.isArray(settings.order) || !Array.isArray(settings.hidden)) {
    throw new Error('工具列設定格式無效。');
  }
  const validIds = new Set(toolIds);
  const hidden = settings.hidden;
  // 舊版設定檔可能缺少後來新增的工具，補在預設順序中前一個工具之後
  const order = settings.order.slice();
  toolIds.forEach((id, index) => {
    if (order.includes(id)) return;
    const previousId = toolIds.slice(0, index).reverse().find(item => order.includes(item));
    const insertIndex = previousId ? order.indexOf(previousId) + 1 : order.length;
    order.splice(insertIndex, 0, id);
  });
  if (
    order.length !== toolIds.length ||
    order.some(id => !validIds.has(id)) ||
    new Set(order).size !== toolIds.length ||
    hidden.some(id => !validIds.has(id)) ||
    new Set(hidden).size !== hidden.length
  ) {
    throw new Error('工具列設定包含無效或重複的工具。');
  }
  return { order, hidden: hidden.slice() };
}

function normalizeToolbarSettings(settings) {
  const normalized = { version: 1, ...normalizeToolbarProfile(settings, toolbarSettingIds) };
  // 課堂與透明模式工具列未自訂前不寫入，沿用各自的預設。
  if (settings.classroom) normalized.classroom = normalizeToolbarProfile(settings.classroom, toolbarSettingIds);
  if (settings.ghost) normalized.ghost = normalizeToolbarProfile(settings.ghost, ghostToolbarIds);
  return normalized;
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

let zhuyinDictionaryContent;
ipcMain.handle('app:get-zhuyin-dictionary', async () => {
  if (!zhuyinDictionaryContent) {
    const compressed = await fs.readFile(path.join(__dirname, 'zhuyin-dictionary.json.gz'));
    zhuyinDictionaryContent = (await gunzipAsync(compressed)).toString('utf8');
  }
  return zhuyinDictionaryContent;
});

function normalizeBoardAppearance(appearance) {
  if (!appearance || !['whiteboard', 'blackboard'].includes(appearance.surface) ||
      !['dots', 'grid', 'none'].includes(appearance.pattern)) {
    throw new Error('白板外觀設定格式無效。');
  }
  const allowedSpacing = [18, 30, 48];
  const spacing = allowedSpacing.includes(appearance.spacing) ? appearance.spacing : 18;
  return { surface: appearance.surface, pattern: appearance.pattern, spacing };
}

function normalizePickerSettings(settings) {
  if (!settings || (!Array.isArray(settings.classes) && !Array.isArray(settings.groups))) {
    throw new Error('挑人設定格式無效。');
  }
  const sourceClasses = Array.isArray(settings.classes)
    ? settings.classes
    : [{ id: 'class-1', name: '班級 1', groups: settings.groups }];
  const entityIds = new Set();
  let totalGroups = 0;
  const classes = sourceClasses.slice(0, 20).map((pickerClass, classIndex) => {
    if (!pickerClass || typeof pickerClass.name !== 'string') {
      throw new Error('挑人班級格式無效。');
    }
    const classId = typeof pickerClass.id === 'string' && pickerClass.id ? pickerClass.id : `class-${classIndex + 1}`;
    if (entityIds.has(classId)) throw new Error('挑人班級或組別編號重複。');
    entityIds.add(classId);
    const groups = (Array.isArray(pickerClass.groups) ? pickerClass.groups : []).slice(0, 20 - totalGroups).map((group, groupIndex) => {
      if (!group || typeof group.name !== 'string') {
        throw new Error('挑人組別格式無效。');
      }
      const id = typeof group.id === 'string' && group.id ? group.id : `${classId}-group-${groupIndex + 1}`;
      if (entityIds.has(id)) throw new Error('挑人組別編號重複。');
      entityIds.add(id);
      const memberIds = new Set();
      const members = (Array.isArray(group.members) ? group.members : []).slice(0, 100).map((member, memberIndex) => {
        if (!member || typeof member.name !== 'string') {
          throw new Error('挑人成員格式無效。');
        }
        const memberId = typeof member.id === 'string' && member.id ? member.id : `${id}-member-${memberIndex + 1}`;
        if (memberIds.has(memberId)) throw new Error('挑人成員編號重複。');
        memberIds.add(memberId);
        const image = typeof member.image === 'string' && /^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(member.image)
          ? member.image
          : '';
        return {
          id: memberId,
          name: member.name.trim().slice(0, 40),
          number: typeof member.number === 'string' ? member.number.trim().slice(0, 40) : '',
          image
        };
      });
      totalGroups += 1;
      return {
        id,
        name: group.name.trim().slice(0, 40) || `第 ${groupIndex + 1} 組`,
        members
      };
    });
    return {
      id: classId,
      name: pickerClass.name.trim().slice(0, 40) || `班級 ${classIndex + 1}`,
      groups
    };
  });
  return { version: 1, classes };
}

function defaultPickerSettings() {
  return {
    version: 1,
    classes: [{
      id: 'class-1',
      name: '班級 1',
      groups: [{
        id: 'group-1',
        name: '第 1 組',
        members: []
      }]
    }]
  };
}

ipcMain.handle('app:get-picker-settings', async () => {
  try {
    const contents = await fs.readFile(path.join(app.getPath('userData'), 'picker-settings.json'), 'utf8');
    return normalizePickerSettings(JSON.parse(contents));
  } catch (error) {
    if (error.code === 'ENOENT') return defaultPickerSettings();
    throw error;
  }
});

let pickerSettingsWrite = Promise.resolve();

ipcMain.handle('app:save-picker-settings', async (_event, settings) => {
  const normalized = normalizePickerSettings(settings);
  // Overlapping writes to the same file can corrupt it, so run them in order.
  pickerSettingsWrite = pickerSettingsWrite.catch(() => {}).then(() => fs.writeFile(
    path.join(app.getPath('userData'), 'picker-settings.json'),
    JSON.stringify(normalized, null, 2),
    'utf8'
  ));
  await pickerSettingsWrite;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:picker-settings-updated', normalized);
  }
  return normalized;
});

ipcMain.handle('app:get-board-appearance', async () => {
  try {
    const contents = await fs.readFile(path.join(app.getPath('userData'), 'board-appearance.json'), 'utf8');
    return normalizeBoardAppearance(JSON.parse(contents));
  } catch (error) {
    if (error.code === 'ENOENT') return { surface: 'whiteboard', pattern: 'dots', spacing: 18 };
    throw error;
  }
});

ipcMain.handle('app:save-board-appearance', async (_event, appearance) => {
  const normalized = normalizeBoardAppearance(appearance);
  await fs.writeFile(
    path.join(app.getPath('userData'), 'board-appearance.json'),
    JSON.stringify(normalized, null, 2),
    'utf8'
  );
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:board-appearance-updated', normalized);
  }
  return normalized;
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
ipcMain.handle('app:jump-page', (_event, pageIndex) => {
  if (!Number.isInteger(pageIndex) || pageIndex < 0) throw new Error('無效的頁碼。');
  return requestPageRenderer('jump', { pageIndex });
});
ipcMain.handle('app:duplicate-page', (_event, pageIndex) => {
  if (!Number.isInteger(pageIndex) || pageIndex < 0) throw new Error('無效的頁碼。');
  return requestPageRenderer('duplicate', { pageIndex });
});
ipcMain.handle('app:move-page', (_event, fromIndex, toIndex) => {
  if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex) || fromIndex < 0 || toIndex < 0) {
    throw new Error('無效的頁碼。');
  }
  return requestPageRenderer('move', { fromIndex, toIndex });
});
ipcMain.handle('app:delete-page-range', (_event, startIndex, endIndex) => {
  if (!Number.isInteger(startIndex) || !Number.isInteger(endIndex) || startIndex < 0 || endIndex < startIndex) {
    throw new Error('無效的頁面範圍。');
  }
  return requestPageRenderer('deleteRange', { startIndex, endIndex });
});
ipcMain.handle('app:export-page', (_event, pageIndex) => {
  if (!Number.isInteger(pageIndex) || pageIndex < 0) throw new Error('無效的頁碼。');
  return requestPageRenderer('export', { pageIndex });
});
ipcMain.handle('app:export-pages-pdf', () => requestPageRenderer('exportPdf'));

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
    title: 'IWB 3',
    message: '即將關閉白板，是否儲存？',
    buttons: ['是', '否', '取消'],
    defaultId: 0,
    cancelId: 2
  });
  return response;
});

ipcMain.handle('app:confirm-open-file', async event => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) throw new Error('白板視窗已關閉。');

  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    title: 'IWB 3',
    message: '是否繼續白板內容？',
    buttons: ['是', '否', '取消'],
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

  const lastSaveDirFile = path.join(app.getPath('userData'), 'last-save-dir.json');
  let defaultDir = app.getPath('desktop');
  try {
    const saved = JSON.parse(await fs.readFile(lastSaveDirFile, 'utf8'));
    if (saved && typeof saved.dir === 'string' && (await fs.stat(saved.dir)).isDirectory()) {
      defaultDir = saved.dir;
    }
  } catch (_) {}

  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: '儲存可續畫白板檔',
    defaultPath: path.join(defaultDir, 'IWB 3.dwb'),
    filters: [{ name: '可續畫白板檔', extensions: ['dwb'] }]
  });
  if (canceled || !filePath) return { canceled: true };

  const outputPath = filePath.toLowerCase().endsWith('.dwb')
    ? filePath
    : `${filePath}.dwb`;
  await fs.writeFile(outputPath, content, 'utf8');
  fs.writeFile(lastSaveDirFile, JSON.stringify({ dir: path.dirname(outputPath) }), 'utf8')
    .catch(error => console.error('無法儲存上次儲存位置。', error));
  return { canceled: false, filePath: outputPath };
});

const OFFICE_EXT_REGEX = /\.(odp|otp|odt|ods|odg|ppt|pptx|pps|ppsx|doc|docx|xls|xlsx)$/i;

async function findOfficeExecutable() {
  const candidates = [];
  if (process.env.SOFFICE_PATH) candidates.push(process.env.SOFFICE_PATH);
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432]
    .filter(Boolean);
  for (const root of new Set(roots)) {
    let names = [];
    try { names = await fs.readdir(root); } catch (_) {}
    for (const name of names) {
      if (/^(OpenOffice|LibreOffice)/i.test(name)) {
        candidates.push(path.join(root, name, 'program', 'soffice.exe'));
      }
    }
  }
  if (process.platform !== 'win32') {
    candidates.push('/usr/bin/soffice', '/usr/bin/libreoffice', '/Applications/OpenOffice.app/Contents/MacOS/soffice',
      '/Applications/LibreOffice.app/Contents/MacOS/soffice');
  }
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch (_) {}
  }
  return null;
}

const OFFICE_TIMEOUT_MS = 180000;
const PYUNO_CONVERT_SCRIPT = String.raw`
import sys, time, uno
from com.sun.star.beans import PropertyValue

def pv(n, v):
    p = PropertyValue()
    p.Name = n
    p.Value = v
    return p

pipe, src, dst = sys.argv[1:4]
local = uno.getComponentContext()
resolver = local.ServiceManager.createInstanceWithContext("com.sun.star.bridge.UnoUrlResolver", local)
ctx = None
for _ in range(240):
    try:
        ctx = resolver.resolve("uno:pipe,name=%s;urp;StarOffice.ComponentContext" % pipe)
        break
    except Exception:
        time.sleep(0.5)
if ctx is None:
    sys.exit(2)
desktop = ctx.ServiceManager.createInstanceWithContext("com.sun.star.frame.Desktop", ctx)
doc = desktop.loadComponentFromURL(uno.systemPathToFileUrl(src), "_blank", 0, (pv("Hidden", True),))
if doc is None:
    sys.exit(3)
if doc.supportsService("com.sun.star.presentation.PresentationDocument"):
    flt = "impress_pdf_Export"
elif doc.supportsService("com.sun.star.sheet.SpreadsheetDocument"):
    flt = "calc_pdf_Export"
elif doc.supportsService("com.sun.star.drawing.DrawingDocument"):
    flt = "draw_pdf_Export"
else:
    flt = "writer_pdf_Export"
doc.storeToURL(uno.systemPathToFileUrl(dst), (pv("FilterName", flt),))
doc.close(True)
try:
    desktop.terminate()
except Exception:
    pass
`;

const OFFICE_FIRST_START_REGISTRY = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<item oor:path="/org.openoffice.Setup/Office"><prop oor:name="FirstStartWizardCompleted" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Misc"><prop oor:name="FirstRun" oor:op="fuse"><value>false</value></prop></item>
</oor:items>
`;

function killProcessTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
  } else {
    child.kill();
  }
}

function runOfficeProcess(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: 'ignore', ...options });
    const timer = setTimeout(() => {
      killProcessTree(child);
      reject(new Error('轉換文件逾時。'));
    }, OFFICE_TIMEOUT_MS);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('exit', () => { clearTimeout(timer); resolve(child); });
  });
}

async function convertWithPyUno(soffice, workDir, profileDir, profileUrl, inputPath, outputPath) {
  const programDir = path.dirname(soffice);
  let pythonCore;
  try {
    pythonCore = (await fs.readdir(programDir)).find(name => /^python-core/i.test(name));
  } catch (_) {}
  const pythonExe = path.join(programDir, 'python.exe');
  if (!pythonCore || process.platform !== 'win32') return;
  try { await fs.access(pythonExe); } catch (_) { return; }

  const scriptPath = path.join(workDir, 'convert.py');
  await fs.writeFile(scriptPath, PYUNO_CONVERT_SCRIPT, 'ascii');
  // 全新設定檔會先跳出首次啟動精靈而不開放連線，預先標記為已完成。
  const userDir = path.join(profileDir, 'user');
  await fs.mkdir(userDir, { recursive: true });
  await fs.writeFile(path.join(userDir, 'registrymodifications.xcu'), OFFICE_FIRST_START_REGISTRY, { flag: 'wx' }).catch(() => {});
  const pipeName = `whiteboard_${process.pid}_${Date.now()}`;
  let server = null;
  let stopped = false;
  let restarts = 0;
  // 全新的設定檔第一次啟動時 OpenOffice 會初始化後自行結束，需要重新啟動才會開始接受連線。
  const startServer = () => {
    server = spawn(soffice, [
      `-env:UserInstallation=${profileUrl}`,
      '-headless', '-nologo', '-norestore', '-nolockcheck',
      `-accept=pipe,name=${pipeName};urp;`
    ], { windowsHide: true, stdio: 'ignore' });
    const child = server;
    child.on('error', () => {});
    child.on('exit', () => {
      if (!stopped && server === child && restarts++ < 3) startServer();
    });
  };
  startServer();
  const coreDir = path.join(programDir, pythonCore);
  try {
    await runOfficeProcess(pythonExe, [scriptPath, pipeName, inputPath, outputPath], {
      env: {
        ...process.env,
        PYTHONHOME: coreDir,
        PYTHONPATH: [programDir, path.join(coreDir, 'lib'), path.join(coreDir, 'lib', 'site-packages')].join(path.delimiter),
        PATH: `${programDir}${path.delimiter}${process.env.PATH || ''}`
      }
    });
  } finally {
    stopped = true;
    killProcessTree(server);
  }
}

let officeConversionQueue = Promise.resolve();

// 以 OpenOffice／LibreOffice 無介面模式把文件轉成 PDF，讓白板用既有的 PDF 匯入流程開啟。
ipcMain.handle('file:convert-office-to-pdf', (_event, name, data) => {
  const task = officeConversionQueue.then(() => convertOfficeToPdf(name, data));
  officeConversionQueue = task.catch(() => {});
  return task;
});

async function convertOfficeToPdf(name, data) {
  if (typeof name !== 'string' || !OFFICE_EXT_REGEX.test(name) || !data) {
    throw new Error('不支援的文件格式。');
  }
  const soffice = await findOfficeExecutable();
  if (!soffice) {
    throw new Error('找不到 OpenOffice 或 LibreOffice，請先安裝後再開啟此文件。');
  }

  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'whiteboard-office-'));
  try {
    const inputPath = path.join(workDir, `input${path.extname(name).toLowerCase()}`);
    await fs.writeFile(inputPath, Buffer.from(data));
    const profileDir = path.join(app.getPath('userData'), 'office-profile');
    const profileUrl = `file:///${profileDir.replace(/\\/g, '/').replace(/^\//, '')}`;

    const outputPath = path.join(workDir, 'input.pdf');
    const readOutput = () => fs.readFile(outputPath).catch(() => null);

    // OpenOffice 沒有 --convert-to（會一直掛著不退出），必須走內建 Python-UNO；LibreOffice 則先用 --convert-to，失敗再退回 UNO。
    if (!/OpenOffice/i.test(soffice)) {
      await runOfficeProcess(soffice, [
        `-env:UserInstallation=${profileUrl}`,
        '--headless', '--norestore', '--nolockcheck',
        '--convert-to', 'pdf', '--outdir', workDir, inputPath
      ]);
    }
    let pdf = await readOutput();
    if (!pdf) {
      await convertWithPyUno(soffice, workDir, profileDir, profileUrl, inputPath, outputPath);
      pdf = await readOutput();
    }
    if (!pdf) throw new Error('OpenOffice 無法轉換此文件。');
    return pdf;
  } finally {
    fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

ipcMain.handle('app:hide-to-tray', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
});

ipcMain.handle('app:minimize-to-corner', async event => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return;

  const { workArea } = screen.getDisplayMatching(win.getBounds());
  const requestedBounds = !isFirstMinimize && lastMiniBounds ? lastMiniBounds : {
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

  // 視窗保持透明度 0，直到迷你面板已在小視窗內繪製完成，避免全螢幕透明視窗顯示黑色。
  win.setOpacity(0);
  presentationActive = false;
  try {
    await win.webContents.executeJavaScript("document.body.classList.add('compact')");
    await waitForPaint(win);
    win.setKiosk(false);
    win.setFullScreen(false);
    win.setResizable(false);
    win.setMinimumSize(0, 0);
    win.setFocusable(false);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setBounds(bounds);
    lastMiniBounds = bounds;
    isFirstMinimize = false;
    miniModeActive = true;
    fs.writeFile(
      path.join(app.getPath('userData'), 'mini-bounds.json'),
      JSON.stringify(bounds),
      'utf8'
    ).catch(error => console.error('無法儲存迷你面板位置。', error));
    await waitForPaint(win);
  } finally {
    if (!win.isDestroyed()) {
      win.setOpacity(1);
      win.showInactive();
      raiseMiniWindow(win);
    }
  }
  if (win.isDestroyed()) return;
  pollPresentation().catch(error => console.error('無法偵測簡報放映狀態。', error));
  updateMiniBackground(win).catch(error => {
    console.error('無法判斷迷你面板周圍的亮度。', error);
  });
});

ipcMain.handle('app:restore-canvas', event => {
  restoreCanvasWindow(BrowserWindow.fromWebContents(event.sender));
});

ipcMain.handle('app:open-whiteboard', event => {
  if (!settingsWindow || settingsWindow.isDestroyed() || event.sender !== settingsWindow.webContents) return;

  restoreMainAfterSettings = false;
  restoreMiniAfterSettings = false;
  restoreMiniBounds = null;
  openWhiteboard(() => {
    restoreCanvasWindow(mainWindow);
    mainWindow.webContents.send('app:show-canvas');
  });
  settingsWindow.close();
});

ipcMain.handle('app:renderer-ready', () => {
  rendererReady = true;
  deliverPendingOpenFiles();
});

function restoreCanvasWindow(win) {
  if (!win || win.isDestroyed()) return;

  miniModeActive = false;
  leaveGhostMode(win);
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
}

function createWindow(showOnReady = true) {
  rendererReady = false;
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    resizable: false,
    minWidth: 720,
    minHeight: 480,
    title: 'IWB 3',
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
  if (showOnReady) {
    revealAfterSplash(() => {
      showMainWindow();
      deliverPendingOpenFiles();
    }, new Promise(resolve => win.once('ready-to-show', resolve)));
  }
  win.on('close', event => {
    if (isQuitting) return;
    event.preventDefault();
    win.hide();
  });
  // 其他程式可能隨時把自己提到最上層，因此定期重新置頂迷你面板。
  const keepOnTopTimer = setInterval(() => raiseMiniWindow(win), 1000);
  const presentationPollTimer = setInterval(() => {
    pollPresentation().catch(error => console.error('無法偵測簡報放映狀態。', error));
  }, 1500);
  win.on('show', () => raiseMiniWindow(win));
  ['restore', 'maximize', 'enter-full-screen', 'resize', 'focus', 'minimize'].forEach(eventName => {
    win.on(eventName, () => keepMiniCompact(win));
  });
  let backgroundCheckTimer = null;
  win.on('move', () => {
    if (win.isDestroyed() || ghostModeActive) return;
    const bounds = win.getBounds();
    if (bounds.width > 200 || bounds.height > MINI_MAX_HEIGHT) return;

    const { workArea } = screen.getDisplayMatching(bounds);
    const x = Math.max(workArea.x, Math.min(bounds.x, workArea.x + workArea.width - bounds.width));
    const y = Math.max(workArea.y, Math.min(bounds.y, workArea.y + workArea.height - bounds.height));
    if (x !== bounds.x || y !== bounds.y) win.setPosition(x, y);
    // 儲存以一般高度（底部對齊）計算的位置，避免放映模式的較高面板影響下次最小化位置。
    lastMiniBounds = { x, y: y + bounds.height - MINI_HEIGHT, width: MINI_WIDTH, height: MINI_HEIGHT };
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
    clearInterval(keepOnTopTimer);
    clearInterval(presentationPollTimer);
    stopPresentationHelper();
    clearTimeout(backgroundCheckTimer);
    if (mainWindow === win) mainWindow = null;
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

registerUpdater({
  getSettingsWindow: () => settingsWindow,
  openSettings: openSettingsWindow,
  killProcessTree
});

if (hasSingleInstanceLock) {
  app.on('before-quit', () => {
    isQuitting = true;
    stopTouchKeyboardHelper();
  });

  app.whenReady().then(() => {
    if (process.platform === 'win32') {
      try {
        ensureTouchKeyboardHelper();
      } catch (error) {
        console.error('無法預先啟動 Windows 觸控式鍵盤程序。', error);
      }
    }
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
        const initialFilePaths = findOpenableFileArgs(process.argv);
        if (initialFilePaths.length > 0) {
          readOpenableFiles(initialFilePaths).then(files => {
            pendingOpenFiles = files;
            createWindow(!launchedHidden || files.length > 0);
          });
        } else {
          createWindow(!launchedHidden);
        }
      });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow(true);
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
