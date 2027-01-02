/* 汽水收益控制台 · 一键登录 —— 弹窗逻辑 */
const $ = (id) => document.getElementById(id);
let state = { consoleUrl: '', defaultConsoleUrl: '', pending: false, lastLogin: null, lastError: '', loggedInNow: false };
let probing = false;

function splitUrl(raw) {
  try {
    const u = new URL(raw);
    return { base: u.origin, token: u.searchParams.get('token') || '' };
  } catch {
    return null;
  }
}

async function getState() {
  try {
    const r = await chrome.runtime.sendMessage({ type: 'getState' });
    if (r && r.ok) state = r;
  } catch { /* ignore */ }
  return state;
}

function renderResult() {
  const box = $('resultBox');
  box.className = 'result hidden';
  box.textContent = '';
  if (state.lastError) {
    box.className = 'result err';
    box.textContent = '上次失败：' + state.lastError;
    return;
  }
  const l = state.lastLogin;
  if (!l || !l.at) return;
  if (l.error) {
    box.className = 'result err';
    box.textContent = '上次失败：' + l.error;
  } else if (l.collectOk) {
    const t = l.totals || {};
    box.className = 'result ok';
    box.textContent = '上次一键登录成功：登录态已同步并完成采集（' + (l.collectedAt || '—') + '，近几个月合计 ¥' + (t.total != null ? t.total : '—') + '），已打开控制台看板。';
  } else {
    box.className = 'result warn';
    box.textContent = '登录态已同步，但采集未成功：' + (l.collectError || '请打开控制台「运行日志」查看原因');
  }
}

function probeConsole(cfg) {
  $('consoleState').innerHTML = '<span class="dot"></span>检测中…';
  if (!cfg) {
    $('consoleState').innerHTML = '<span class="dot bad"></span>地址格式无效';
    return;
  }
  probing = true;
  const headers = {};
  if (cfg.token) headers['X-Auth-Token'] = cfg.token;
  const timer = setTimeout(() => {
    if (!probing) return;
    probing = false;
    $('consoleState').innerHTML = '<span class="dot bad"></span>控制台响应超时';
  }, 12000);
  fetch(cfg.base + '/api/status', { headers })
    .then(async (r) => {
      clearTimeout(timer);
      if (!probing) return;
      probing = false;
      if (r.ok) {
        const j = await r.json().catch(() => ({}));
        $('consoleState').innerHTML = '<span class="dot ok"></span>在线' + (j.hasCache ? ' · 数据已缓存' : '');
      } else {
        $('consoleState').innerHTML = '<span class="dot bad"></span>被拒绝（HTTP ' + r.status + '，检查令牌）';
      }
    })
    .catch(() => {
      clearTimeout(timer);
      if (!probing) return;
      probing = false;
      $('consoleState').innerHTML = '<span class="dot bad"></span>不可达（检查地址/隧道是否在线）';
    });
}

async function refresh(probe) {
  await getState();
  const input = $('consoleUrl');
  if (document.activeElement !== input || !input.value.trim()) input.value = state.consoleUrl || '';
  // 登录状态
  if (state.pending) {
    $('loginState').innerHTML = '<span class="dot warn"></span>等待扫码登录…';
    $('pendingHint').classList.remove('hidden');
  } else if (state.loggedInNow) {
    $('loginState').innerHTML = '<span class="dot ok"></span>已登录（汽水音乐后台）';
    $('pendingHint').classList.add('hidden');
  } else {
    $('loginState').innerHTML = '<span class="dot"></span>未检测到已登录页面';
    $('pendingHint').classList.add('hidden');
  }
  renderResult();
  if (probe !== false) probeConsole(splitUrl(state.consoleUrl || input.value.trim()));
}

async function saveUrl() {
  const raw = $('consoleUrl').value.trim();
  const cfg = splitUrl(raw);
  if (!cfg) {
    $('saveMsg').textContent = '地址格式无效';
    $('saveMsg').style.color = '#dc2626';
    return;
  }
  await chrome.storage.local.set({ consoleUrl: raw });
  $('saveMsg').textContent = '已保存';
  $('saveMsg').style.color = '#059669';
  setTimeout(() => { $('saveMsg').textContent = ''; }, 2000);
  state.consoleUrl = raw;
  probeConsole(cfg);
}

$('btnLogin').addEventListener('click', async () => {
  const btn = $('btnLogin');
  btn.disabled = true;
  try {
    const r = await chrome.runtime.sendMessage({ type: 'startLogin' });
    if (r && r.ok) {
      $('pendingHint').classList.remove('hidden');
    } else {
      $('resultBox').className = 'result err';
      $('resultBox').textContent = '无法打开登录页：' + ((r && r.error) || '未知错误');
    }
  } catch (e) {
    $('resultBox').className = 'result err';
    $('resultBox').textContent = '无法打开登录页：' + ((e && e.message) || e);
  } finally {
    btn.disabled = false;
    await refresh(false);
  }
});

$('btnConsole').addEventListener('click', async () => {
  try {
    const r = await chrome.runtime.sendMessage({ type: 'openConsole' });
    if (r && !r.ok) {
      $('resultBox').className = 'result err';
      $('resultBox').textContent = '打开控制台失败：' + (r.error || '未知错误');
    }
  } catch (e) { /* ignore */ }
});

$('btnRefresh').addEventListener('click', () => refresh(true));
$('btnSave').addEventListener('click', saveUrl);
$('btnReset').addEventListener('click', async () => {
  const def = state.defaultConsoleUrl || state.consoleUrl;
  $('consoleUrl').value = def;
  await chrome.storage.local.set({ consoleUrl: def });
  $('saveMsg').textContent = '已恢复默认';
  $('saveMsg').style.color = '#059669';
  setTimeout(() => { $('saveMsg').textContent = ''; }, 2000);
  state.consoleUrl = def;
  probeConsole(splitUrl(def));
});
$('consoleUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveUrl(); });

refresh(true);
setInterval(() => refresh(false), 2500);
