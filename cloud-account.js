'use strict';

const fs = require('fs/promises');
const path = require('path');

const SESSION_FILE = 'account-session.json';
const CACHE_FILE = 'account-picker-settings.json';
const TABLE_PATH = '/rest/v1/picker_settings';
const AUTH_TIMEOUT_MS = 20000;
const DATA_TIMEOUT_MS = 60000;
const RETRY_DELAY_MS = 30000;
const TOKEN_REFRESH_MARGIN_MS = 60000;
const MIN_PASSWORD_LENGTH = 6;
const MAX_PASSWORD_LENGTH = 72;
const MAX_SYNC_RACES = 3;
const USER_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// kind：input（輸入或帳密有誤）、network（可稍後重試）、auth（需重新登入）、conflict（兩邊都有變更）、server（設定或伺服器問題）。
class CloudError extends Error {
  constructor(message, kind) {
    super(message);
    this.name = 'CloudError';
    this.kind = kind;
  }
}

function parseBaseUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  let url;
  try {
    url = new URL(value.trim());
  } catch (_) {
    return '';
  }
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  // 帳號密碼會經由這個網址傳送，除了本機測試以外一律要求 HTTPS。
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal)) return '';
  return url.origin;
}

async function readJson(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

// 同一個檔案的寫入依序進行，且每次都寫入執行當下的最新內容。
function createFileStore(filePath) {
  let pending = Promise.resolve();
  return {
    read: () => readJson(filePath),
    write(getValue) {
      pending = pending.catch(() => {}).then(async () => {
        const value = getValue();
        if (value === null) {
          await fs.rm(filePath, { force: true });
          return;
        }
        const tempPath = `${filePath}.tmp`;
        await fs.writeFile(tempPath, JSON.stringify(value), 'utf8');
        await fs.rename(tempPath, filePath);
      });
      return pending;
    }
  };
}

function authError(result) {
  const payload = result.payload || {};
  const code = String(payload.error_code || payload.error || '');
  const detail = String(payload.msg || payload.error_description || payload.message || '');
  if (code === 'email_not_confirmed' || /not confirmed/i.test(detail)) {
    return new CloudError('這個 Email 尚未完成驗證，請先點選確認信裡的連結。', 'input');
  }
  if (code === 'invalid_credentials' || code === 'invalid_grant') {
    return new CloudError('Email 或密碼不正確。', 'input');
  }
  if (code === 'user_already_exists' || code === 'email_exists' || /already registered/i.test(detail)) {
    return new CloudError('這個 Email 已經註冊，請直接登入。', 'input');
  }
  if (code === 'weak_password') {
    return new CloudError('密碼強度不足，請改用更長的密碼。', 'input');
  }
  if (code === 'email_address_invalid' || code === 'email_address_not_authorized') {
    return new CloudError('這個 Email 無法使用，請確認是否輸入正確。', 'input');
  }
  if (code === 'signup_disabled' || code === 'email_provider_disabled') {
    return new CloudError('雲端服務目前未開放以 Email 註冊。', 'server');
  }
  if (result.status === 429 || /rate_limit/.test(code)) {
    return new CloudError('嘗試次數過多，請稍後再試。', 'input');
  }
  if (result.status === 401 || /api key/i.test(detail)) {
    return new CloudError('雲端服務金鑰無效，請檢查 cloud-config.json。', 'server');
  }
  if (result.status >= 500) {
    return new CloudError('雲端服務暫時無法使用，請稍後再試。', 'network');
  }
  return new CloudError(`雲端服務回應錯誤（${result.status}）${detail ? `：${detail}` : '。'}`, 'server');
}

function dataError(result) {
  const payload = result.payload || {};
  const code = String(payload.code || '');
  const detail = String(payload.message || '');
  if (result.status === 404 || code === '42P01' || code === 'PGRST205') {
    return new CloudError('雲端尚未建立班級資料表，請先在 Supabase 執行 supabase-setup.sql。', 'server');
  }
  if (result.status === 403 || code === '42501') {
    return new CloudError('雲端資料表的權限設定不正確，請重新執行 supabase-setup.sql。', 'server');
  }
  if (result.status === 413) {
    return new CloudError('班級資料太大，無法上傳到雲端。請減少成員照片後再試。', 'server');
  }
  if (result.status === 429 || result.status >= 500) {
    return new CloudError('雲端服務暫時無法使用，稍後會自動重試。', 'network');
  }
  return new CloudError(`雲端服務回應錯誤（${result.status}）${detail ? `：${detail}` : '。'}`, 'server');
}

function sessionFromPayload(payload) {
  const user = payload && payload.user;
  if (
    !payload || typeof payload.access_token !== 'string' || !payload.access_token ||
    typeof payload.refresh_token !== 'string' || !payload.refresh_token ||
    !user || typeof user.id !== 'string' || !USER_ID_PATTERN.test(user.id)
  ) {
    throw new CloudError('雲端服務回應的登入資料格式無效。', 'server');
  }
  const lifetime = Number(payload.expires_in);
  return {
    userId: user.id,
    email: typeof user.email === 'string' ? user.email : '',
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    expiresAt: Date.now() + (Number.isFinite(lifetime) && lifetime > 0 ? lifetime : 3600) * 1000
  };
}

function isSession(value) {
  return Boolean(
    value && typeof value.userId === 'string' && USER_ID_PATTERN.test(value.userId) &&
    typeof value.email === 'string' && typeof value.accessToken === 'string' &&
    typeof value.refreshToken === 'string' && value.refreshToken &&
    Number.isFinite(value.expiresAt)
  );
}

function readCredentials(email, password) {
  const address = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (address.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
    throw new CloudError('請輸入有效的 Email。', 'input');
  }
  if (
    typeof password !== 'string' ||
    password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH
  ) {
    throw new CloudError(`密碼長度需介於 ${MIN_PASSWORD_LENGTH} 到 ${MAX_PASSWORD_LENGTH} 個字元。`, 'input');
  }
  return { email: address, password };
}

/**
 * 以 Supabase 帳號保存挑人班級。班級會快取在本機，離線時仍可使用，連線後再與雲端同步。
 *
 * @param {object} options
 * @param {{supabaseUrl?: string, supabaseAnonKey?: string}} options.config
 * @param {string} options.dataDir 存放登入狀態與班級快取的資料夾
 * @param {Function} options.fetchImpl 與 fetch 相容的函式
 * @param {{encrypt: Function, decrypt: Function}} options.cipher 用來加密保存登入狀態；encrypt 回傳 null 表示不保存
 * @param {Function} options.normalize 驗證並整理挑人設定
 * @param {Function} options.loadSeed 帳號在雲端還沒有資料時，取得要複製過去的班級
 * @param {Function} options.onStateChange 帳號或同步狀態改變時呼叫
 * @param {Function} options.onSettingsChange 目前可用的班級改變時呼叫（未登入時為 null）
 */
function createCloudAccount({
  config, dataDir, fetchImpl, cipher, normalize, loadSeed, onStateChange, onSettingsChange
}) {
  const rawUrl = config && typeof config.supabaseUrl === 'string' ? config.supabaseUrl.trim() : '';
  const baseUrl = parseBaseUrl(rawUrl);
  const apiKey = config && typeof config.supabaseAnonKey === 'string' ? config.supabaseAnonKey.trim() : '';
  const configured = Boolean(baseUrl && apiKey);
  let configMessage = '';
  if (!configured) {
    configMessage = rawUrl && !baseUrl
      ? 'cloud-config.json 的 supabaseUrl 必須是 https:// 開頭的專案網址。'
      : '尚未設定雲端服務，請在 cloud-config.json 填入 Supabase 專案網址與公開金鑰。';
  }
  const sessionStore = createFileStore(path.join(dataDir, SESSION_FILE));
  const cacheStore = createFileStore(path.join(dataDir, CACHE_FILE));

  let session = null;
  // { userId, revision, dirty, settings }：revision 是上次與雲端一致時的版本，dirty 表示本機有尚未上傳的變更。
  let cache = null;
  let status = 'signedOut';
  let message = '';
  let localVersion = 0;
  let lastSyncedAt = null;
  let lastSyncAttempt = 0;
  let queue = Promise.resolve();
  let queuedSync = null;
  let retryTimer = null;
  let signingOut = false;
  const activeRequests = new Set();

  function getState() {
    return {
      configured,
      signedIn: Boolean(session),
      email: session ? session.email : '',
      status: session ? status : 'signedOut',
      message: configured ? message : configMessage,
      ready: Boolean(session && cache),
      pendingChanges: Boolean(session && cache && cache.dirty),
      syncedAt: session ? lastSyncedAt : null
    };
  }

  function getSettings() {
    if (!session) return null;
    return cache ? cache.settings : { version: 1, classes: [] };
  }

  function emitState() {
    onStateChange(getState());
  }

  function emitSettings() {
    onSettingsChange(getSettings());
  }

  function setStatus(nextStatus, text = '') {
    status = nextStatus;
    message = text;
    emitState();
  }

  function sessionFileValue() {
    if (!session) return null;
    let encrypted = null;
    try {
      encrypted = cipher.encrypt(JSON.stringify(session));
    } catch (_) {
      encrypted = null;
    }
    // 無法加密時不把登入狀態寫入磁碟，下次啟動需重新登入。
    return encrypted ? { version: 1, data: Buffer.from(encrypted).toString('base64') } : null;
  }

  function cacheFileValue() {
    return cache ? { version: 1, ...cache } : null;
  }

  async function loadSession() {
    const saved = await sessionStore.read();
    if (!saved || saved.version !== 1 || typeof saved.data !== 'string') return null;
    try {
      const value = JSON.parse(cipher.decrypt(Buffer.from(saved.data, 'base64')));
      return isSession(value) ? value : null;
    } catch (_) {
      return null;
    }
  }

  async function loadCache(userId) {
    const saved = await cacheStore.read();
    if (!saved || saved.version !== 1 || saved.userId !== userId) return null;
    try {
      return {
        userId,
        revision: Number.isSafeInteger(saved.revision) ? saved.revision : null,
        dirty: saved.dirty === true,
        settings: normalize(saved.settings)
      };
    } catch (_) {
      return null;
    }
  }

  function enqueue(task) {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  }

  function clearRetry() {
    clearTimeout(retryTimer);
    retryTimer = null;
  }

  function scheduleRetry() {
    clearRetry();
    retryTimer = setTimeout(() => {
      retryTimer = null;
      requestSync();
    }, RETRY_DELAY_MS);
    if (typeof retryTimer.unref === 'function') retryTimer.unref();
  }

  function assertConfigured() {
    if (!configured) throw new CloudError(configMessage, 'server');
  }

  async function request(method, urlPath, { token, body, prefer, timeout = AUTH_TIMEOUT_MS } = {}) {
    if (signingOut) throw new CloudError('正在登出。', 'network');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    activeRequests.add(controller);
    try {
      const headers = { apikey: apiKey, Accept: 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (prefer) headers.Prefer = prefer;
      const response = await fetchImpl(`${baseUrl}${urlPath}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal
      });
      const text = await response.text();
      let payload = null;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch (_) {
        payload = null;
      }
      return { status: response.status, ok: response.ok, payload };
    } catch (_) {
      throw new CloudError('無法連線到雲端服務，請檢查網路連線。', 'network');
    } finally {
      clearTimeout(timer);
      activeRequests.delete(controller);
    }
  }

  async function refreshSession() {
    const result = await request('POST', '/auth/v1/token?grant_type=refresh_token', {
      body: { refresh_token: session.refreshToken }
    });
    if (!result.ok) {
      if (result.status === 429 || result.status >= 500) {
        throw new CloudError('雲端服務暫時無法使用，稍後會自動重試。', 'network');
      }
      throw new CloudError('登入已過期，請重新登入。', 'auth');
    }
    const refreshed = sessionFromPayload(result.payload);
    if (refreshed.userId !== session.userId) {
      throw new CloudError('登入已過期，請重新登入。', 'auth');
    }
    session = { ...refreshed, email: refreshed.email || session.email };
    await sessionStore.write(sessionFileValue);
  }

  async function accessToken(forceRefresh) {
    if (!session) throw new CloudError('請先登入帳號。', 'auth');
    if (forceRefresh || session.expiresAt - Date.now() < TOKEN_REFRESH_MARGIN_MS) {
      await refreshSession();
    }
    return session.accessToken;
  }

  async function dataRequest(method, query, options = {}) {
    const send = async forceRefresh => request(method, `${TABLE_PATH}${query}`, {
      ...options,
      token: await accessToken(forceRefresh),
      timeout: DATA_TIMEOUT_MS
    });
    let result = await send(false);
    if (result.status === 401) {
      result = await send(true);
      if (result.status === 401) throw new CloudError('登入已失效，請重新登入。', 'auth');
    }
    return result;
  }

  function userFilter() {
    return `user_id=eq.${encodeURIComponent(session.userId)}`;
  }

  function readRevision(row) {
    if (!Number.isSafeInteger(row.revision)) {
      throw new CloudError('雲端的班級資料格式無效。', 'server');
    }
    return row.revision;
  }

  async function fetchRemoteRevision() {
    const result = await dataRequest('GET', `?select=revision&${userFilter()}`);
    if (!result.ok) throw dataError(result);
    const row = Array.isArray(result.payload) ? result.payload[0] : null;
    return row ? readRevision(row) : null;
  }

  async function fetchRemote() {
    const result = await dataRequest('GET', `?select=revision,data&${userFilter()}`);
    if (!result.ok) throw dataError(result);
    const row = Array.isArray(result.payload) ? result.payload[0] : null;
    if (!row) return null;
    const revision = readRevision(row);
    try {
      return { revision, settings: normalize(row.data) };
    } catch (_) {
      throw new CloudError('雲端的班級資料格式無效。', 'server');
    }
  }

  async function insertRemote(settings) {
    const result = await dataRequest('POST', '', {
      body: { user_id: session.userId, revision: 1, data: settings },
      prefer: 'return=minimal'
    });
    if (result.status === 409) return false;
    if (!result.ok) throw dataError(result);
    return true;
  }

  // 只有雲端仍停留在 baseRevision 時才覆寫，避免蓋掉其他電腦剛上傳的變更。
  async function updateRemote(settings, baseRevision) {
    const result = await dataRequest(
      'PATCH',
      `?${userFilter()}&revision=eq.${baseRevision}&select=revision`,
      {
        body: { revision: baseRevision + 1, data: settings, updated_at: new Date().toISOString() },
        prefer: 'return=representation'
      }
    );
    if (!result.ok) throw dataError(result);
    return Array.isArray(result.payload) && result.payload.length === 1;
  }

  function conflictError() {
    return new CloudError('這台電腦與雲端的班級都有變更，請選擇要保留哪一份。', 'conflict');
  }

  async function syncOnce() {
    for (let race = 0; race < MAX_SYNC_RACES; race += 1) {
      const remoteRevision = await fetchRemoteRevision();

      if (remoteRevision === null) {
        // 雲端還沒有這個帳號的資料：上傳本機快取，沒有快取時複製這台電腦原有的班級。
        const seeded = cache ? null : normalize(await loadSeed());
        const version = localVersion;
        if (!await insertRemote(cache ? cache.settings : seeded)) continue;
        cache = cache
          ? { ...cache, revision: 1, dirty: localVersion !== version }
          : { userId: session.userId, revision: 1, dirty: false, settings: seeded };
        await cacheStore.write(cacheFileValue);
        if (seeded) emitSettings();
        return;
      }

      if (cache && cache.revision === remoteRevision) {
        if (!cache.dirty) return;
        const version = localVersion;
        if (!await updateRemote(cache.settings, remoteRevision)) continue;
        cache = { ...cache, revision: remoteRevision + 1, dirty: localVersion !== version };
        await cacheStore.write(cacheFileValue);
        return;
      }

      if (cache && cache.dirty) throw conflictError();
      const remote = await fetchRemote();
      if (!remote) continue;
      // 下載期間使用者又修改了本機名單。
      if (cache && cache.dirty) throw conflictError();
      cache = { userId: session.userId, revision: remote.revision, dirty: false, settings: remote.settings };
      await cacheStore.write(cacheFileValue);
      emitSettings();
      return;
    }
    throw new CloudError('雲端資料正在變動，稍後會自動重試。', 'network');
  }

  function applySyncError(error) {
    if (!session) return;
    const kind = error instanceof CloudError ? error.kind : 'server';
    const text = error && error.message ? error.message : '同步失敗，請稍後再試。';
    if (kind === 'network') {
      setStatus('offline', text);
      scheduleRetry();
    } else if (kind === 'auth') {
      setStatus('reauth', text);
    } else if (kind === 'conflict') {
      setStatus('conflict', text);
    } else {
      setStatus('error', text);
    }
  }

  async function runSync() {
    if (!session) return;
    clearRetry();
    lastSyncAttempt = Date.now();
    // 衝突需由使用者決定保留哪一份，在此之前不自動同步。
    if (status === 'conflict') return;
    setStatus('syncing');
    try {
      await syncOnce();
      if (cache && cache.dirty) {
        // 上傳期間又有新的修改，接著再上傳一次。
        requestSync();
        return;
      }
      lastSyncedAt = new Date().toISOString();
      setStatus('synced');
    } catch (error) {
      applySyncError(error);
    }
  }

  function requestSync() {
    if (!queuedSync) {
      queuedSync = enqueue(() => {
        queuedSync = null;
        return runSync();
      });
    }
    return queuedSync;
  }

  async function openSession(nextSession) {
    const sameUser = Boolean(cache && cache.userId === nextSession.userId);
    session = nextSession;
    if (!sameUser) {
      cache = await loadCache(nextSession.userId);
      await cacheStore.write(cacheFileValue);
    }
    await sessionStore.write(sessionFileValue);
    status = 'syncing';
    message = '';
    lastSyncedAt = null;
    emitState();
    emitSettings();
    await runSync();
  }

  function signIn(email, password) {
    return enqueue(async () => {
      assertConfigured();
      const credentials = readCredentials(email, password);
      const result = await request('POST', '/auth/v1/token?grant_type=password', { body: credentials });
      if (!result.ok) throw authError(result);
      await openSession(sessionFromPayload(result.payload));
    });
  }

  function signUp(email, password) {
    return enqueue(async () => {
      assertConfigured();
      const credentials = readCredentials(email, password);
      const result = await request('POST', '/auth/v1/signup', { body: credentials });
      if (!result.ok) throw authError(result);
      const payload = result.payload || {};
      if (payload.access_token) {
        await openSession(sessionFromPayload(payload));
        return { confirmationRequired: false };
      }
      // 專案開啟信箱驗證時不會直接登入；已註冊的 Email 會回傳沒有 identities 的假帳號。
      const user = payload.user || payload;
      if (Array.isArray(user.identities) && user.identities.length === 0) {
        throw new CloudError('這個 Email 已經註冊，請直接登入。', 'input');
      }
      return { confirmationRequired: true };
    });
  }

  function signOut() {
    signingOut = true;
    activeRequests.forEach(controller => controller.abort());
    return enqueue(async () => {
      signingOut = false;
      const previous = session;
      clearRetry();
      session = null;
      cache = null;
      status = 'signedOut';
      message = '';
      lastSyncedAt = null;
      // 登出時一併刪除這台電腦上的班級快取，避免共用電腦留下學生資料。
      await Promise.all([sessionStore.write(sessionFileValue), cacheStore.write(cacheFileValue)]);
      emitState();
      emitSettings();
      if (previous) {
        request('POST', '/auth/v1/logout?scope=local', { token: previous.accessToken }).catch(() => {});
      }
    });
  }

  async function saveSettings(settings) {
    if (!session) throw new CloudError('請先登入帳號，才能儲存班級。', 'auth');
    if (!cache) throw new CloudError('尚未取得帳號的班級資料，請先完成同步。', 'server');
    const normalized = normalize(settings);
    cache = { ...cache, settings: normalized, dirty: true };
    localVersion += 1;
    await cacheStore.write(cacheFileValue);
    if (session) {
      emitState();
      requestSync();
    }
    return normalized;
  }

  function resolveConflict(choice) {
    if (choice !== 'local' && choice !== 'cloud') {
      return Promise.reject(new CloudError('無效的選擇。', 'input'));
    }
    return enqueue(async () => {
      if (!session || !cache || status !== 'conflict') return;
      if (choice === 'local') {
        try {
          // 以雲端目前的版本為基準重新上傳，覆寫雲端的名單。
          cache = { ...cache, revision: await fetchRemoteRevision(), dirty: true };
        } catch (error) {
          setStatus('conflict', error.message);
          return;
        }
      } else {
        cache = { ...cache, revision: null, dirty: false };
      }
      await cacheStore.write(cacheFileValue);
      status = 'syncing';
      await runSync();
    });
  }

  function syncIfStale(maxAgeMs) {
    if (session && Date.now() - lastSyncAttempt >= maxAgeMs) requestSync();
  }

  async function init() {
    if (!configured) return;
    try {
      session = await loadSession();
      if (session) cache = await loadCache(session.userId);
    } catch (error) {
      console.error('無法載入帳號登入狀態。', error);
      session = null;
      cache = null;
    }
    if (session) {
      status = 'syncing';
      requestSync();
    }
  }

  function dispose() {
    clearRetry();
    activeRequests.forEach(controller => controller.abort());
  }

  return {
    init,
    getState,
    getSettings,
    signIn,
    signUp,
    signOut,
    saveSettings,
    sync: requestSync,
    syncIfStale,
    resolveConflict,
    dispose
  };
}

module.exports = { createCloudAccount, CloudError };
