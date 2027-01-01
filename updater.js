const { app, dialog, ipcMain, net, shell } = require('electron');
const { spawn } = require('child_process');
const fsSync = require('fs');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { stripVTControlCharacters } = require('util');

const REPO = 'Fudy0910/draw-web-000';
const BRANCH = 'master';
const ZIP_NAME_REGEX = /^draw-web-000.*\.zip$/i;
const LOG_LINES = 200;
const BUSY_PHASES = ['checking', 'building', 'installing'];

async function api(endpoint) {
  const response = await net.fetch(`https://api.github.com/repos/${REPO}${endpoint}`, {
    headers: { Accept: 'application/vnd.github+json' },
    cache: 'no-store'
  });
  if (!response.ok) {
    const error = new Error(response.status === 403 || response.status === 429
      ? 'GitHub 查詢次數已達上限，請稍後再試。'
      : `GitHub 回應錯誤（${response.status}）。`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

function readLocalCommit() {
  try {
    const { commit } = JSON.parse(fsSync.readFileSync(path.join(__dirname, 'build-info.json'), 'utf8'));
    return /^[0-9a-f]{40}$/.test(commit) ? commit : null;
  } catch (_) {
    return null;
  }
}

// GitHub 下載的 ZIP 以 commit 編號作為註解；尚未下載完整的檔案回傳 null。
async function readZipCommit(file) {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const tail = Buffer.alloc(Math.min(size, 65557));
    await handle.read(tail, 0, tail.length, size - tail.length);
    const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (end < 0 || end + 22 > tail.length || end + 22 + tail.readUInt16LE(end + 20) !== tail.length) return null;
    return tail.toString('ascii', end + 22);
  } finally {
    await handle.close();
  }
}

module.exports = function registerUpdater({ getSettingsWindow, openSettings, killProcessTree }) {
  const workDir = path.join(os.tmpdir(), 'iwb3-update');
  const localCommit = readLocalCommit();
  let phase = 'idle';
  let message = '';
  let log = [];
  let targetCommit = null;
  let watchTimer = null;
  let scanning = false;
  let rejectedZips = new Set();
  let child = null;
  let installerPath = null;
  let cancelled = false;

  function getState() {
    return {
      phase,
      message,
      log: log.join('\n'),
      version: app.getVersion(),
      commit: localCommit ? localCommit.slice(0, 7) : ''
    };
  }

  function notify() {
    const win = getSettingsWindow();
    if (win && !win.isDestroyed()) win.webContents.send('app:update-state', getState());
  }

  function setState(nextPhase, nextMessage) {
    phase = nextPhase;
    message = nextMessage;
    notify();
  }

  function stopWatching() {
    clearInterval(watchTimer);
    watchTimer = null;
  }

  async function matchesLatest(commit) {
    if (commit === targetCommit) return true;
    // 等待下載期間 GitHub 可能又有新的 commit。
    const latest = (await api(`/commits/${BRANCH}`)).sha;
    if (commit !== latest) return false;
    targetCommit = latest;
    return true;
  }

  async function check() {
    if (BUSY_PHASES.includes(phase)) return;
    stopWatching();
    installerPath = null;
    log = [];
    setState('checking', '正在連線到 github.com 檢查版本…');
    try {
      const latest = await api(`/commits/${BRANCH}`);
      let status = 'ahead';
      if (localCommit === latest.sha) {
        status = 'identical';
      } else if (localCommit) {
        try {
          status = (await api(`/compare/${localCommit}...${latest.sha}?per_page=1`)).status;
        } catch (error) {
          if (error.status !== 404) throw error;
          status = 'unknown';
        }
      }
      if (status === 'identical') return setState('idle', '目前已是最新版本。');
      if (status === 'behind') return setState('idle', '目前版本比 GitHub 上的版本新，不需更新。');
      if (status === 'unknown') {
        return setState('idle', '目前版本的 commit 不在 GitHub 上（可能尚未 push），無法比對，未進行更新。');
      }

      const title = latest.commit.message.split('\n')[0].replace(/^\uFEFF/, '');
      const summary = `GitHub 有新版本（${latest.sha.slice(0, 7)}：${title}）。`;
      if (!app.isPackaged) return setState('idle', `${summary}開發模式不會自動更新，請使用安裝版。`);

      targetCommit = latest.sha;
      rejectedZips = new Set();
      await shell.openExternal(`https://github.com/${REPO}`);
      setState('waiting', `${summary}已開啟網站，請按「Code → Download ZIP」下載，完成後會自動建置並安裝。`);
      watchTimer = setInterval(scanDownloads, 2000);
    } catch (error) {
      console.error('無法檢查更新。', error);
      setState('error', `無法檢查更新：${error.message || '請確認網路連線。'}`);
    }
  }

  async function scanDownloads() {
    if (scanning) return;
    scanning = true;
    try {
      const downloads = app.getPath('downloads');
      for (const name of await fs.readdir(downloads)) {
        if (!ZIP_NAME_REGEX.test(name)) continue;
        const file = path.join(downloads, name);
        const { size, mtimeMs } = await fs.stat(file);
        const key = `${file}|${size}|${mtimeMs}`;
        if (rejectedZips.has(key)) continue;
        const commit = await readZipCommit(file);
        if (commit === null) continue;
        const matched = await matchesLatest(commit);
        if (phase !== 'waiting') return;
        if (matched) {
          buildAndInstall(file);
          return;
        }
        rejectedZips.add(key);
      }
    } catch (error) {
      console.error('無法檢查下載資料夾。', error);
    } finally {
      scanning = false;
    }
  }

  async function pickZip() {
    if (phase !== 'waiting') return;
    const { canceled, filePaths } = await dialog.showOpenDialog(getSettingsWindow(), {
      title: '選擇從 GitHub 下載的 ZIP',
      defaultPath: app.getPath('downloads'),
      filters: [{ name: 'ZIP 壓縮檔', extensions: ['zip'] }],
      properties: ['openFile']
    });
    if (canceled || phase !== 'waiting') return;
    try {
      const commit = await readZipCommit(filePaths[0]);
      const matched = !!commit && await matchesLatest(commit);
      if (phase !== 'waiting') return;
      if (matched) buildAndInstall(filePaths[0]);
      else setState('waiting', '所選的 ZIP 不是 GitHub 上的最新版本，請重新下載。');
    } catch (error) {
      console.error('無法讀取下載的 ZIP。', error);
      setState('waiting', `無法讀取 ZIP：${error.message}`);
    }
  }

  function run(command, args, cwd) {
    return new Promise((resolve, reject) => {
      if (cancelled) {
        reject(new Error('已取消更新。'));
        return;
      }
      const current = spawn(command, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      child = current;
      const logStream = fsSync.createWriteStream(path.join(app.getPath('userData'), 'update.log'), { flags: 'a' });
      logStream.on('error', error => console.error('無法寫入更新紀錄。', error));
      const collect = chunk => {
        logStream.write(chunk);
        const lines = stripVTControlCharacters(chunk.toString('utf8')).split(/\r?\n/).filter(Boolean);
        log = log.concat(lines).slice(-LOG_LINES);
        notify();
      };
      current.stdout.on('data', collect);
      current.stderr.on('data', collect);
      current.on('error', reject);
      current.on('close', code => {
        child = null;
        logStream.end();
        if (code === 0) resolve();
        else reject(new Error(`執行失敗（代碼 ${code}）。`));
      });
    });
  }

  async function buildAndInstall(zipPath) {
    stopWatching();
    cancelled = false;
    setState('building', '已取得下載檔案，正在解壓縮…');
    try {
      await fs.rm(path.join(app.getPath('userData'), 'update.log'), { force: true });
      await fs.rm(workDir, { recursive: true, force: true });
      await fs.mkdir(workDir, { recursive: true });
      await run(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', zipPath, '-C', workDir], workDir);

      const [rootName] = await fs.readdir(workDir);
      const root = path.join(workDir, rootName);
      const metadata = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
      if (metadata.name !== require('./package.json').name) throw new Error('下載的內容不是 IWB 3。');

      setState('building', '正在執行 build.bat 建置新版本，可能需要數分鐘，請勿關閉程式…');
      await run(process.env.ComSpec, ['/d', '/c', 'call build.bat'], root);

      const dist = path.join(root, 'dist');
      const installer = (await fs.readdir(dist)).find(name => /_Setup_.*\.exe$/i.test(name));
      if (!installer) throw new Error('建置完成但找不到安裝檔。');
      installerPath = path.join(dist, installer);
      setState('ready', '新版本已建置完成，可以安裝。');
      await confirmAndInstall();
    } catch (error) {
      if (cancelled) {
        setState('idle', '已取消更新。');
        return;
      }
      console.error('無法更新版本。', error);
      setState('error', `更新失敗：${error.message} 詳細紀錄：${path.join(app.getPath('userData'), 'update.log')}`);
    }
  }

  async function confirmAndInstall() {
    if (phase !== 'ready') return;
    openSettings();
    const win = getSettingsWindow();
    if (!win.isVisible()) await new Promise(resolve => win.once('show', resolve));
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      title: 'IWB 3 版本同步',
      message: '新版本已準備好，是否立即安裝？',
      detail: '安裝時會關閉 IWB 3、移除舊版並換成新版，完成後自動重新啟動。白板上尚未儲存的內容會遺失，請先儲存。',
      buttons: ['立即安裝', '稍後'],
      defaultId: 0,
      cancelId: 1
    });
    if (response !== 0 || phase !== 'ready') return;

    setState('installing', '正在安裝新版本…');
    // NSIS 靜默升級：先解除安裝舊版，安裝新版後重新啟動。
    const installer = spawn(installerPath, ['/S', '--updated', '--force-run'], { detached: true, stdio: 'ignore' });
    installer.on('error', error => {
      console.error('無法啟動安裝程式。', error);
      setState('ready', `無法啟動安裝程式：${error.message}`);
    });
    installer.once('spawn', () => {
      installer.unref();
      app.quit();
    });
  }

  function cancel() {
    if (phase === 'waiting') {
      stopWatching();
      setState('idle', '已取消更新。');
    } else if (phase === 'building') {
      cancelled = true;
      if (child) killProcessTree(child);
    }
  }

  function handle(channel, action) {
    ipcMain.handle(channel, async event => {
      const win = getSettingsWindow();
      if (!win || win.isDestroyed() || event.sender !== win.webContents) return null;
      await action();
      return getState();
    });
  }

  handle('app:get-update-state', () => {});
  handle('app:check-update', check);
  handle('app:pick-update-zip', pickZip);
  handle('app:cancel-update', cancel);
  handle('app:install-update', confirmAndInstall);

  app.on('before-quit', () => {
    stopWatching();
    if (child) killProcessTree(child);
  });

  app.whenReady().then(() => {
    // 清除上次更新的暫存檔；安裝程式仍在執行時留到下次啟動再清除。
    if (app.hasSingleInstanceLock()) fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  });
};
