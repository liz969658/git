/* 汽水收益控制台 · 一键登录 —— 后台 service worker（Manifest V3）
 *
 * 流程：
 *   1. 用户点插件「一键登录并采集」→ 打开 https://music.douyin.com/console
 *   2. 用户在页面扫码登录；登录成功页面会跳进 /console（非 pop-login）
 *   3. 插件读取 douyin.com 的 Cookie → POST <控制台>/api/login/session 同步登录态
 *   4. 调 POST <控制台>/api/collect 触发采集
 *   5. 自动打开控制台看板（带 token 的地址，首次访问会种 Cookie 并跳转干净 URL）
 */
const LOGIN_URL = 'https://music.douyin.com/console';
// 默认控制台地址（含访问令牌）：同 Wi-Fi 用局域网地址最快最稳。
// 出门在外可用公网隧道地址：在插件弹窗里粘贴新地址保存即可（隧道重启后地址会变）。
const DEFAULT_CONSOLE_URL = 'http://192.168.31.110:8787/?token=9982fa984e0f0692eea7399d';
const MUSIC_HOST_RE = /(^|\.)music\.douyin\.com$/i;

async function getConsoleUrl() {
  const o = await chrome.storage.local.get(['consoleUrl']);
  return String(o.consoleUrl || DEFAULT_CONSOLE_URL || '').trim();
}

function splitConsoleUrl(raw) {
  try {
    const u = new URL(raw);
    const token = u.searchParams.get('token') || '';
    return { base: u.origin, token, full: raw };
  } catch {
    return null;
  }
}

function isLoggedInMusicUrl(raw) {
  try {
    const u = new URL(raw);
    if (!MUSIC_HOST_RE.test(u.hostname)) return false;
    if (/pop-login|login/i.test(u.search)) return false;
    if (/\/login(\/|$)/i.test(u.pathname)) return false;
    if (/^\/console(\/|$)/.test(u.pathname)) return true;
    return false;
  } catch {
    return false;
  }
}

async function setBadge(text, color) {
  try {
    await chrome.action.setBadgeText({ text: text || '' });
    if (color) await chrome.action.setBadgeBackgroundColor({ color });
  } catch { /* ignore */ }
}

async function startLoginFlow() {
  const consoleUrl = await getConsoleUrl();
  let tab = null;
  try {
    const existing = await chrome.tabs.query({ url: 'https://music.douyin.com/*' });
    if (existing && existing.length) {
      tab = existing[0];
      await chrome.tabs.update(tab.id, { url: LOGIN_URL, active: true });
    }
  } catch { /* ignore */ }
  const now = Date.now();
  if (!tab) tab = await chrome.tabs.create({ url: LOGIN_URL, active: true });
  await chrome.storage.local.set({ pendingLogin: { tabId: tab.id, startedAt: now, consoleUrl } });
  await chrome.storage.local.remove(['lastError']);
  await setBadge('登', '#f59e0b');
  return { ok: true, tabId: tab.id };
}

async function openConsole(newTab) {
  const consoleUrl = await getConsoleUrl();
  const cfg = splitConsoleUrl(consoleUrl);
  if (!newTab && cfg) {
    try {
      const tabs = await chrome.tabs.query({});
      const existing = tabs.find((t) => t.url && t.url.startsWith(cfg.base + '/'));
      if (existing) {
        await chrome.tabs.update(existing.id, { active: true });
        return { ok: true, focused: true };
      }
    } catch { /* ignore */ }
  }
  await chrome.tabs.create({ url: consoleUrl, active: true });
  return { ok: true };
}

const loginCheckScheduled = new Set();

function scheduleLoginCheck(tabId, pending) {
  if (loginCheckScheduled.has(tabId)) return;
  loginCheckScheduled.add(tabId);
  // 等 2.5 秒再确认：避免过期会话先闪一下 /console 再跳 login 的误判
  setTimeout(async () => {
    loginCheckScheduled.delete(tabId);
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab && tab.url && isLoggedInMusicUrl(tab.url)) {
        await completeLogin(tabId, tab.url, pending);
      }
    } catch { /* tab closed */ }
  }, 2500);
}

async function completeLogin(tabId, pageUrl, pending) {
  const st = await chrome.storage.local.get(['loginDoneAt', 'loginDoneTab']);
  if (st.loginDoneAt && st.loginDoneTab === tabId && Date.now() - st.loginDoneAt < 8000) return;
  await chrome.storage.local.set({ loginDoneAt: Date.now(), loginDoneTab: tabId });
  await setBadge('…', '#0ea5e9');

  const cfg = splitConsoleUrl(pending.consoleUrl || await getConsoleUrl());
  if (!cfg) {
    await setBadge('!', '#dc2626');
    await chrome.storage.local.set({ lastError: '控制台地址无效，请在插件里重新填写' });
    return;
  }
  try {
    // 1) 读取 douyin.com 的 Cookie 并同步给控制台
    const cookies = await chrome.cookies.getAll({ domain: 'douyin.com' });
    const ck = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.token) headers['X-Auth-Token'] = cfg.token;
    const syncRes = await fetch(cfg.base + '/api/login/session', {
      method: 'POST',
      headers,
      body: JSON.stringify({ cookie: ck }),
    });
    const syncJson = await syncRes.json().catch(() => ({}));
    if (!syncRes.ok || !syncJson.ok) {
      throw new Error(syncJson.error || ('同步登录态失败 HTTP ' + syncRes.status));
    }
    // 2) 触发采集（失败不阻塞打开看板，错误会显示在弹窗/控制台日志）
    let collect = null;
    try {
      const cr = await fetch(cfg.base + '/api/collect', { method: 'POST', headers, body: '{}' });
      collect = await cr.json().catch(() => null);
    } catch (e) {
      collect = { ok: false, error: String((e && e.message) || e) };
    }
    const ok = !!(collect && collect.ok);
    await chrome.storage.local.remove(['pendingLogin', 'lastError']);
    await chrome.storage.local.set({
      lastLogin: {
        at: Date.now(),
        uid: syncJson.uid || '',
        collectOk: ok,
        collectError: collect && !ok ? String(collect.error || '') : '',
        totals: ok && collect.summary ? collect.summary.totals : null,
        collectedAt: ok && collect.summary ? collect.summary.collectedAt : null,
      },
    });
    await setBadge(ok ? '✓' : '!', ok ? '#10b981' : '#f59e0b');
    setTimeout(() => setBadge('', '#0f172a'), 10000);
    // 3) 打开控制台看板
    await chrome.tabs.create({ url: pending.consoleUrl || consoleUrlFallback(await getConsoleUrl()), active: true });
  } catch (e) {
    const msg = String((e && e.message) || e);
    await chrome.storage.local.set({ lastError: msg, lastLogin: { at: Date.now(), error: msg } });
    await chrome.storage.local.remove(['pendingLogin']);
    await setBadge('!', '#dc2626');
  }
}

function consoleUrlFallback(url) {
  return url || DEFAULT_CONSOLE_URL;
}

// 以下事件监听仅在扩展环境注册（Node 单元测试 require 本文件时不执行）
if (typeof chrome !== 'undefined' && chrome.runtime && chrome.tabs) {
// 登录页跳到 /console（非 pop-login）→ 视为登录成功
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  try {
    if (!tab || !tab.url) return;
    const { pendingLogin } = await chrome.storage.local.get(['pendingLogin']);
    if (!pendingLogin || pendingLogin.tabId !== tabId) return;
    if (Date.now() - pendingLogin.startedAt > 15 * 60 * 1000) {
      await chrome.storage.local.remove(['pendingLogin']);
      return;
    }
    if (isLoggedInMusicUrl(tab.url)) scheduleLoginCheck(tabId, pendingLogin);
    else loginCheckScheduled.delete(tabId);
  } catch { /* ignore */ }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  try {
    loginCheckScheduled.delete(tabId);
    const { pendingLogin } = await chrome.storage.local.get(['pendingLogin']);
    if (pendingLogin && pendingLogin.tabId === tabId) {
      await chrome.storage.local.remove(['pendingLogin']);
      await setBadge('', '#0f172a');
    }
  } catch { /* ignore */ }
});

chrome.runtime.onInstalled.addListener(async () => {
  try {
    const o = await chrome.storage.local.get(['consoleUrl']);
    if (!o.consoleUrl) await chrome.storage.local.set({ consoleUrl: DEFAULT_CONSOLE_URL });
    await setBadge('', '#0f172a');
  } catch { /* ignore */ }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg && msg.type === 'startLogin') {
        sendResponse(await startLoginFlow());
      } else if (msg && msg.type === 'openConsole') {
        sendResponse(await openConsole(!!msg.newTab));
      } else if (msg && msg.type === 'getState') {
        const s = await chrome.storage.local.get(['consoleUrl', 'pendingLogin', 'lastLogin', 'lastError']);
        const tabs = await chrome.tabs.query({});
        const musicTab = tabs.find((t) => t.url && MUSIC_HOST_RE.test((() => { try { return new URL(t.url).hostname; } catch { return ''; } })()));
        sendResponse({
          ok: true,
          consoleUrl: s.consoleUrl || DEFAULT_CONSOLE_URL,
          defaultConsoleUrl: DEFAULT_CONSOLE_URL,
          pending: !!s.pendingLogin,
          lastLogin: s.lastLogin || null,
          lastError: s.lastError || '',
          musicTabUrl: musicTab ? musicTab.url : '',
          loggedInNow: musicTab ? isLoggedInMusicUrl(musicTab.url) : false,
        });
      } else {
        sendResponse({ ok: false, error: 'unknown message' });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
  })();
  return true; // 异步响应
});
} // end extension listeners guard

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { isLoggedInMusicUrl, splitConsoleUrl, LOGIN_URL, DEFAULT_CONSOLE_URL };
}
