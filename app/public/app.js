/* 汽水收益数据池 · 控制台 — 前端逻辑（原生 JS，无外部依赖） */
(function () {
  'use strict';

  // ============================ 常量 ============================
  var ENGINES = {
    postgresql: { label: 'PostgreSQL', port: 5432 },
    mysql: { label: 'MySQL', port: 3306 },
    tidb: { label: 'TiDB', port: 4000 },
    starrocks: { label: 'StarRocks', port: 9030 },
    clickhouse: { label: 'ClickHouse', port: 8123 },
  };
  var ROUTES = {
    dashboard: { title: '总览', sub: '收益来源与流量数据总览' },
    collect: { title: '数据采集', sub: '从汽水音乐发布工作台拉取最新收益数据' },
    ingest: { title: '数据入库', sub: '写入你的数据池（PostgreSQL / MySQL / TiDB / StarRocks / ClickHouse）' },
    settings: { title: '设置', sub: '工作台、数据库、mTLS 与定时任务配置' },
    logs: { title: '运行日志', sub: '最近 50 次操作记录' },
  };
  var TABLE_ORDER = [
    'fact_settlement_overview',
    'fact_cash_income_monthly',
    'fact_cash_income_daily',
    'fact_traffic_snapshot',
    'fact_traffic_composition_snapshot',
    'fact_home_snapshot',
  ];
  var RUN_TYPES = { collect: '采集', ingest: '入库', auto: '定时', test: '测试', login: '登录' };
  var FONT = '"Segoe UI","Microsoft YaHei","PingFang SC",sans-serif';

  var state = {
    route: 'dashboard',
    status: null,
    config: null,
    sample: false,
    dashboard: null,
    chartData: null,
    runs: null,
    lastEngine: null,
    busy: { collect: false, ingest: false, dryRun: false, dbTest: false, save: false },
  };

  // ============================ 基础工具 ============================
  function $(id) { return document.getElementById(id); }

  function esc(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  function fmtMoney(n) {
    if (n === null || n === undefined || !isFinite(Number(n))) return '—';
    return '¥' + Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function fmtInt(n) {
    if (n === null || n === undefined || !isFinite(Number(n))) return '—';
    return Number(n).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  }
  function fmtPct(n) {
    if (n === null || n === undefined || !isFinite(Number(n))) return '—';
    return Number(n).toFixed(1) + '%';
  }
  function fmtDur(ms) {
    if (ms === null || ms === undefined || !isFinite(Number(ms))) return '—';
    if (ms < 1000) return Math.round(Number(ms)) + ' ms';
    return (Number(ms) / 1000).toFixed(2) + ' s';
  }
  function fmtDateTime(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }
  // 中文紧凑数字：124.2万 / 7.5万 / 9,320
  function concise(n) {
    if (n === null || n === undefined || !isFinite(Number(n))) return '—';
    var v = Number(n);
    if (Math.abs(v) >= 1e8) return trimZero((v / 1e8).toFixed(2)) + '亿';
    if (Math.abs(v) >= 1e4) return trimZero((v / 1e4).toFixed(1)) + '万';
    return v.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  }
  function trimZero(s) { return s.replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, ''); }
  // 柱状图 Y 轴刻度：按整张图的最大值统一单位（万 / k / 元）
  function tickLabel(v, niceMax) {
    if (v === 0) return '0';
    if (niceMax >= 1e4) return trimZero((v / 1e4).toFixed(niceMax >= 1e5 ? 0 : 1)) + '万';
    if (niceMax >= 1000) return trimZero((v / 1000).toFixed(1)) + 'k';
    return String(Math.round(v));
  }

  // ============================ API ============================
  async function api(path, options) {
    var res;
    try {
      res = await fetch(path, options);
    } catch (e) {
      throw new Error('无法连接本地服务：请确认控制台服务仍在运行');
    }
    var text = await res.text();
    var data = null;
    try { data = JSON.parse(text); } catch (e) { data = null; }
    if (!res.ok) {
      throw new Error((data && data.error) || ('请求失败（HTTP ' + res.status + '）'));
    }
    if (data === null) throw new Error('服务返回了无法解析的内容');
    return data;
  }
  function postJson(path, body) {
    return api(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
  }

  // ============================ Toast ============================
  function toast(message, type) {
    type = type || 'success';
    var box = $('toasts');
    if (!box) return;
    var el = document.createElement('div');
    el.className = 'toast ' + type;
    el.textContent = message;
    box.appendChild(el);
    setTimeout(function () {
      el.classList.add('out');
      setTimeout(function () { el.remove(); }, 300);
    }, 3600);
  }

  function setBtnBusy(btn, busy, busyLabel) {
    if (!btn) return;
    var spinner = btn.querySelector('.spinner');
    var label = btn.querySelector('.btn-label');
    if (busy) {
      if (label) {
        btn.dataset.prevLabel = label.textContent;
        if (busyLabel) label.textContent = busyLabel;
      }
      if (spinner) spinner.classList.remove('hidden');
      btn.disabled = true;
    } else {
      if (label && btn.dataset.prevLabel) label.textContent = btn.dataset.prevLabel;
      if (spinner) spinner.classList.add('hidden');
      btn.disabled = false;
    }
  }

  // ============================ 状态 ============================
  async function loadStatus() {
    try {
      state.status = await api('/api/status');
      renderStatus();
    } catch (e) {
      $('sideStatus').textContent = '服务状态获取失败';
      $('sideNode').textContent = e.message || '';
    }
  }
  function renderStatus() {
    var s = state.status;
    if (!s) return;
    $('sideNode').textContent = 'Node ' + (s.node || '—');
    var parts = [];
    parts.push(s.hasCache ? '数据已缓存' : '暂无缓存');
    parts.push(s.dbConfigured ? '数据库已配置' : '数据库未配置');
    $('sideStatus').textContent = parts.join(' · ');
    var badge = $('topSampleBadge');
    if (badge) badge.classList.toggle('hidden', !(state.sample && state.route === 'dashboard'));
  }

  // ============================ 配置加载 ============================
  async function loadConfig() {
    var res = await api('/api/config');
    state.config = res.config;
    return state.config;
  }

  // ============================ 看板：图表 ============================
  function setupCanvas(canvas, cssW, cssH) {
    var dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(cssW * dpr));
    canvas.height = Math.max(1, Math.round(cssH * dpr));
    canvas.style.width = cssW + 'px';
    canvas.style.height = cssH + 'px';
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return ctx;
  }
  function roundRectPath(ctx, x, y, w, h, radii) {
    var tl = Math.max(0, Math.min(radii[0], w / 2, h / 2));
    var tr = Math.max(0, Math.min(radii[1], w / 2, h / 2));
    var br = Math.max(0, Math.min(radii[2], w / 2, h / 2));
    var bl = Math.max(0, Math.min(radii[3], w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + tl, y);
    ctx.lineTo(x + w - tr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + tr);
    ctx.lineTo(x + w, y + h - br);
    ctx.quadraticCurveTo(x + w, y + h, x + w - br, y + h);
    ctx.lineTo(x + bl, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - bl);
    ctx.lineTo(x, y + tl);
    ctx.quadraticCurveTo(x, y, x + tl, y);
    ctx.closePath();
  }
  function niceCeil(v) {
    var p = Math.pow(10, Math.floor(Math.log10(Math.max(v, 1e-9))));
    var n = v / p;
    var m;
    if (n <= 1) m = 1;
    else if (n <= 1.5) m = 1.5;
    else if (n <= 2) m = 2;
    else if (n <= 2.5) m = 2.5;
    else if (n <= 3) m = 3;
    else if (n <= 4) m = 4;
    else if (n <= 5) m = 5;
    else if (n <= 6) m = 6;
    else if (n <= 8) m = 8;
    else m = 10;
    return m * p;
  }

  function drawBarsChart(canvas, months) {
    var wrap = canvas.parentElement;
    var cssW = Math.max(280, wrap.clientWidth);
    var cssH = 250;
    var ctx = setupCanvas(canvas, cssW, cssH);
    ctx.clearRect(0, 0, cssW, cssH);
    var list = (months || []).filter(function (m) { return m && m.ok !== false; });
    if (!list.length) {
      ctx.fillStyle = '#94a3b8';
      ctx.font = '14px ' + FONT;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('暂无月度收益数据', cssW / 2, cssH / 2);
      return;
    }
    var padL = 56, padR = 12, padT = 18, padB = 28;
    var plotW = cssW - padL - padR;
    var plotH = cssH - padT - padB;
    var totals = list.map(function (m) { return (m.royalty || 0) + (m.signing || 0); });
    var niceMax = niceCeil(Math.max.apply(null, [1].concat(totals)));
    var steps = 4;
    var i, val, y;
    ctx.font = '11px ' + FONT;
    ctx.textBaseline = 'middle';
    for (i = 0; i <= steps; i++) {
      val = (niceMax * i) / steps;
      y = padT + plotH - (val / niceMax) * plotH;
      ctx.strokeStyle = i === 0 ? '#cbd5e1' : '#e8eef2';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, Math.round(y) + 0.5);
      ctx.lineTo(padL + plotW, Math.round(y) + 0.5);
      ctx.stroke();
      ctx.fillStyle = '#94a3b8';
      ctx.textAlign = 'right';
      ctx.fillText(tickLabel(val, niceMax), padL - 8, y);
    }
    var slot = plotW / list.length;
    var barW = Math.min(44, Math.max(14, slot * 0.5));
    list.forEach(function (m, idx) {
      var cx = padL + slot * idx + slot / 2;
      var x = cx - barW / 2;
      var yBase = padT + plotH;
      var roy = m.royalty === null || m.royalty === undefined ? 0 : Number(m.royalty);
      var sig = m.signing === null || m.signing === undefined ? 0 : Number(m.signing);
      var hRoy = (roy / niceMax) * plotH;
      var hSig = (sig / niceMax) * plotH;
      if (hRoy > 0.5) {
        var topRounded = hSig <= 0.5;
        roundRectPath(ctx, x, yBase - hRoy, barW, hRoy, topRounded ? [4, 4, 0, 0] : [0, 0, 0, 0]);
        ctx.fillStyle = '#14b8a6';
        ctx.fill();
      }
      if (hSig > 0.5) {
        roundRectPath(ctx, x, yBase - hRoy - hSig, barW, hSig, [4, 4, 0, 0]);
        ctx.fillStyle = '#f59e0b';
        ctx.fill();
      }
      if (slot > 58) {
        ctx.fillStyle = '#334155';
        ctx.font = '600 10.5px ' + FONT;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText(concise(roy + sig), cx, yBase - hRoy - hSig - 4);
      }
      ctx.fillStyle = '#64748b';
      ctx.font = '11px ' + FONT;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      var lbl = m.label || '';
      if (lbl.length >= 7) lbl = lbl.slice(2);
      ctx.fillText(lbl, cx, yBase + 15);
    });
  }

  function drawDonut(canvas, segments, opts) {
    if (!canvas) return;
    var size = 150;
    var ctx = setupCanvas(canvas, size, size);
    var total = 0;
    segments.forEach(function (s) { total += Number(s.value) || 0; });
    var cx = size / 2, cy = size / 2, r = 54, thick = 20;
    ctx.clearRect(0, 0, size, size);
    if (!(total > 0)) {
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.strokeStyle = '#e8eef2';
      ctx.lineWidth = thick;
      ctx.stroke();
      ctx.fillStyle = '#94a3b8';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '12px ' + FONT;
      ctx.fillText('暂无数据', cx, cy);
      return;
    }
    var start = -Math.PI / 2;
    var gap = 0.03;
    segments.forEach(function (seg) {
      var frac = (Number(seg.value) || 0) / total;
      if (frac <= 0) return;
      var end = start + frac * Math.PI * 2;
      var a0 = start + gap / 2;
      var a1 = end - gap / 2;
      if (a1 > a0) {
        ctx.beginPath();
        ctx.arc(cx, cy, r, a0, a1);
        ctx.strokeStyle = seg.color;
        ctx.lineWidth = thick;
        ctx.lineCap = 'butt';
        ctx.stroke();
      }
      start = end;
    });
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#64748b';
    ctx.font = '11px ' + FONT;
    ctx.fillText(opts.centerLabel || '', cx, cy - 11);
    ctx.fillStyle = '#0f172a';
    ctx.font = '700 16px ' + FONT;
    ctx.fillText(opts.centerValue || '', cx, cy + 9);
  }

  function renderCharts() {
    if (state.route !== 'dashboard' || !state.chartData) return;
    var bars = $('chartBars');
    if (!bars || !bars.parentElement) return;
    var wrap = bars.parentElement;
    if (wrap.clientWidth < 30) return;
    var cd = state.chartData;
    drawBarsChart(bars, cd.months);
    var revTotal = (cd.revenue.royalty || 0) + (cd.revenue.signing || 0);
    drawDonut($('chartRevenueDonut'), [
      { value: cd.revenue.royalty || 0, color: '#14b8a6' },
      { value: cd.revenue.signing || 0, color: '#f59e0b' },
    ], { centerLabel: '合计', centerValue: concise(revTotal) });
    var tr = cd.traffic;
    var trTotal = (tr.coldStart || 0) + (tr.promoteVideo || 0);
    drawDonut($('chartTrafficDonut'), [
      { value: tr.coldStart || 0, color: '#0ea5e9' },
      { value: tr.promoteVideo || 0, color: '#f59e0b' },
    ], { centerLabel: '总曝光', centerValue: concise(tr.total || trTotal) });
  }

  // ============================ 看板：数据加载与渲染 ============================
  async function loadDashboard() {
    var url = state.sample ? '/api/dashboard?sample=1' : '/api/dashboard';
    try {
      state.dashboard = await api(url);
    } catch (e) {
      state.dashboard = {
        empty: true, sample: state.sample,
        months: [], errors: [e.message], settlement: {},
        totals: { royalty: 0, signing: 0, total: 0, months: 0 },
        traffic: {}, composition: {}, home: {}, latestMonth: null,
        collectedAt: null, ok: false,
      };
    }
    renderDashboard();
  }

  function renderDashboard() {
    var d = state.dashboard || {
      empty: true, months: [], errors: [], settlement: {}, totals: {},
      traffic: {}, composition: {}, home: {}, latestMonth: null,
    };
    var empty = !!d.empty;
    var errors = d.errors || [];

    // 顶部横幅
    var bannerHtml = '';
    if (state.sample && !empty) {
      bannerHtml += '<div class="banner banner-warn"><span>当前显示的是<b>示例数据</b>（合成演示，非真实收益），不会影响你的真实缓存。</span>' +
        '<button class="btn btn-ghost btn-sm" id="btnExitSample" type="button">退出示例</button></div>';
    }
    if (errors.length) {
      bannerHtml += '<div class="banner banner-warn"><span>部分接口本次未返回数据：<b>' + esc(errors.join('、')) + '</b></span></div>';
    }
    $('dashBanner').innerHTML = bannerHtml;
    var exitBtn = $('btnExitSample');
    if (exitBtn) {
      exitBtn.addEventListener('click', function () {
        state.sample = false;
        renderStatus();
        loadDashboard();
      });
    }

    $('dashEmpty').classList.toggle('hidden', !empty);
    $('dashBody').classList.toggle('hidden', empty);

    if (empty) {
      $('emptyTitle').textContent = state.sample ? '示例数据不可用' : (errors.length ? '读取收益缓存失败' : '还没有收益数据');
      $('emptyDesc').innerHTML = state.sample
        ? '示例数据文件不存在（app/sample_cache.json）。'
        : (errors.length ? esc(errors[0]) : '完成一次采集或导入 <code>revenue_cache.json</code> 后，这里会展示你的收益看板。');
      return;
    }

    // 元信息 chips
    var meta = [];
    if (d.collectedAt) meta.push('<span class="chip"><span class="dot"></span>数据采集时间 <b>' + esc(d.collectedAt) + '</b></span>');
    if (d.months && d.months.length) meta.push('<span class="chip">月度明细 <b>' + d.months.length + '</b> 个月</span>');
    meta.push('<span class="chip">采集状态 <b>' + (d.ok ? '正常' : '部分失败') + '</b></span>');
    $('dashMeta').innerHTML = meta.join('');

    var st = d.settlement || {};
    var home = d.home || {};
    var tr = d.traffic || {};
    var kpis = [
      { label: '累计收益', value: fmtMoney(st.cumulativeIncome), sub: '结算概览', highlight: true },
      { label: '可提现', value: fmtMoney(st.withdrawable), sub: '结算概览' },
      { label: '已提现', value: fmtMoney(st.withdrawn), sub: '结算概览' },
      { label: '上期收益', value: fmtMoney(st.lastPeriodIncome), sub: st.lastPeriodTime ? ('上期：' + st.lastPeriodTime) : '结算概览' },
      { label: '已上架歌曲', value: fmtInt(home.fullSongCount), sub: '首页汇总' },
      { label: '汽水热度', value: fmtInt(home.lunaPopularity), sub: '首页汇总' },
      { label: '抖音 VV', value: fmtInt(home.awemeVv), sub: '视频播放量' },
      { label: '汽水收藏', value: fmtInt(tr.lunaCollections), sub: '流量与互动' },
    ];
    $('kpiGrid').innerHTML = kpis.map(function (k) {
      return '<div class="kpi' + (k.highlight ? ' highlight' : '') + '">' +
        '<div class="kpi-label">' + esc(k.label) + '</div>' +
        '<div class="kpi-value">' + esc(k.value) + '</div>' +
        '<div class="kpi-sub">' + esc(k.sub) + '</div>' +
        '</div>';
    }).join('');

    var tstats = [
      ['汽水收藏', fmtInt(tr.lunaCollections)],
      ['汽水评论', fmtInt(tr.lunaComments)],
      ['抖音新增粉丝', fmtInt(tr.douyinNewFollowers)],
      ['抖音视频播放', fmtInt(tr.douyinVideoPlays)],
      ['抖音视频使用', fmtInt(tr.douyinVideoUses)],
    ];
    $('trafficStats').innerHTML = tstats.map(function (it) {
      return '<div class="mini"><div class="mini-label">' + esc(it[0]) + '</div><div class="mini-value">' + esc(it[1]) + '</div></div>';
    }).join('');

    // 最近结算月
    var totals = d.totals || { royalty: 0, signing: 0, total: 0, months: 0 };
    var lm = d.latestMonth;
    if (lm) {
      var total = lm.total === null ? 0 : Number(lm.total);
      var roy = lm.royalty === null ? 0 : Number(lm.royalty);
      var sig = lm.signing === null ? 0 : Number(lm.signing);
      var pctR = total > 0 ? (roy / total) * 100 : 0;
      var pctS = total > 0 ? (sig / total) * 100 : 0;
      $('latestMonth').innerHTML =
        '<div class="latest-head"><span class="lm">' + esc(lm.label) + '</span>' +
        '<span class="muted" style="font-size:12px">最近结算月</span>' +
        '<span class="latest-total">近 ' + (d.months || []).length + ' 个月合计 ' + esc(fmtMoney(totals.total)) + '</span></div>' +
        '<div class="lb-row"><div class="lb-top"><span>版税</span><b>' + esc(fmtMoney(lm.royalty)) + ' · ' + fmtPct(pctR) + '</b></div>' +
        '<div class="lb-track"><div class="lb-fill" style="width:' + pctR + '%;background:#14b8a6"></div></div></div>' +
        '<div class="lb-row"><div class="lb-top"><span>签约激励</span><b>' + esc(fmtMoney(lm.signing)) + ' · ' + fmtPct(pctS) + '</b></div>' +
        '<div class="lb-track"><div class="lb-fill" style="width:' + pctS + '%;background:#f59e0b"></div></div></div>' +
        '<div class="lb-row"><div class="lb-top"><span>本月合计</span><b>' + esc(fmtMoney(lm.total)) + '</b></div></div>';
    } else {
      $('latestMonth').innerHTML = '<p class="muted" style="font-size:12.5px;margin:6px 0">暂无已结算月份的明细。</p>';
    }

    // 图例
    var revTotal = (totals.royalty || 0) + (totals.signing || 0);
    var rPct = revTotal > 0 ? ((totals.royalty || 0) / revTotal) * 100 : 0;
    var sPct = revTotal > 0 ? ((totals.signing || 0) / revTotal) * 100 : 0;
    $('revenueDonutSub').textContent = '近 ' + (totals.months || (d.months || []).length) + ' 个月';
    function legendItem(color, name, pct, value) {
      return '<div class="dl-item"><span class="dl-dot" style="background:' + color + '"></span>' +
        '<div class="dl-main"><div class="dl-top"><span class="dl-name">' + esc(name) + '</span><span class="dl-pct">' + pct + '</span></div>' +
        '<div class="dl-val">' + esc(value) + '</div></div></div>';
    }
    $('revenueLegend').innerHTML =
      legendItem('#14b8a6', '版税', fmtPct(rPct), fmtMoney(totals.royalty)) +
      legendItem('#f59e0b', '签约激励', fmtPct(sPct), fmtMoney(totals.signing));

    var comp = d.composition || {};
    $('trafficLegend').innerHTML =
      legendItem('#0ea5e9', '冷启动', fmtPct(comp.coldStartPct), concise(comp.coldStart)) +
      legendItem('#f59e0b', '打歌视频', fmtPct(comp.promotePct), concise(comp.promoteVideo));

    state.chartData = {
      months: d.months || [],
      revenue: { royalty: totals.royalty || 0, signing: totals.signing || 0 },
      traffic: { coldStart: comp.coldStart || 0, promoteVideo: comp.promoteVideo || 0, total: comp.total || 0 },
    };
    requestAnimationFrame(renderCharts);
  }

  // ============================ 采集页 ============================
  function renderCollectConfig() {
    var c = state.config || {};
    var wb = c.workbench || {};
    var items = [
      ['工作台目录', wb.dir ? wb.dir : '未配置'],
      ['Python 命令', wb.python || 'python'],
      ['输出文件', c.cacheFile || '—'],
    ];
    $('collectConfig').innerHTML = items.map(function (it) {
      return '<div class="info-item"><span class="k">' + esc(it[0]) + '</span><span class="v mono">' + esc(it[1]) + '</span></div>';
    }).join('');
  }

  async function doCollect() {
    if (state.busy.collect) return;
    state.busy.collect = true;
    var btn = $('btnCollect');
    setBtnBusy(btn, true, '采集中…');
    $('collectResult').innerHTML = '';
    var out = $('collectOutput');
    out.classList.add('hidden');
    out.textContent = '';
    try {
      var res = await api('/api/collect', { method: 'POST' });
      if (res.output) {
        out.textContent = res.output;
        out.classList.remove('hidden');
      }
      if (res.ok) {
        var sum = res.summary || {};
        var st = sum.settlement || {};
        var tot = sum.totals || {};
        $('collectResult').innerHTML = '<div class="banner banner-ok"><span>采集成功' +
          (res.durationMs ? '（耗时 ' + fmtDur(res.durationMs) + '）' : '') +
          '：累计收益 ' + esc(fmtMoney(st.cumulativeIncome)) +
          '，近 ' + esc(String((sum.months || []).length)) + ' 个月合计 ' + esc(fmtMoney(tot.total)) + '</span></div>';
        toast('采集完成', 'success');
        state.sample = false;
        await loadStatus();
        renderStatus();
        if (state.route === 'dashboard') loadDashboard();
      } else {
        $('collectResult').innerHTML = '<div class="banner banner-err"><span>采集失败：' + esc(res.error || '未知错误') + '</span></div>';
        toast(res.error || '采集失败', 'error');
      }
    } catch (e) {
      $('collectResult').innerHTML = '<div class="banner banner-err"><span>' + esc(e.message) + '</span></div>';
      toast(e.message, 'error');
    } finally {
      state.busy.collect = false;
      setBtnBusy(btn, false);
    }
  }

  async function onFilePicked(ev) {
    var file = ev.target.files && ev.target.files[0];
    ev.target.value = '';
    if (!file || state.busy.import) return;
    state.busy.import = true;
    try {
      var text = await file.text();
      var res = await postJson('/api/cache', { raw: text });
      if (res.ok) {
        var s = res.summary || {};
        $('collectResult').innerHTML = '<div class="banner banner-ok"><span>已导入缓存：' + esc(file.name) +
          ' · 采集时间 ' + esc(s.collectedAt || '—') + ' · ' + esc(String((s.months || []).length)) + ' 个月明细</span></div>';
        toast('已导入缓存 JSON', 'success');
        state.sample = false;
        await loadStatus();
        renderStatus();
        if (state.route === 'collect') renderCollectConfig();
      } else {
        $('collectResult').innerHTML = '<div class="banner banner-err"><span>导入失败：' + esc(res.error || '未知错误') + '</span></div>';
        toast(res.error || '导入失败', 'error');
      }
    } catch (e) {
      $('collectResult').innerHTML = '<div class="banner banner-err"><span>' + esc(e.message) + '</span></div>';
      toast(e.message, 'error');
    } finally {
      state.busy.import = false;
    }
  }

  // ============================ 入库页 ============================
  function renderIngestConfig() {
    var c = state.config || {};
    var db = c.db || {};
    var ssl = db.ssl || {};
    var eng = ENGINES[db.engine] || { label: db.engine || '—' };
    var items = [
      ['数据库引擎', eng.label],
      ['目标地址', (db.host || '—') + ':' + (db.port || '—') + ' / ' + (db.database || '—')],
      ['mTLS', ssl.enabled ? '开启（客户端证书）' : '关闭'],
      ['account_id', String(c.accountId === undefined ? '—' : c.accountId)],
    ];
    $('ingestConfig').innerHTML = items.map(function (it) {
      return '<div class="info-item"><span class="k">' + esc(it[0]) + '</span><span class="v">' + esc(it[1]) + '</span></div>';
    }).join('');
  }

  function countsTableHtml(counts) {
    if (!counts) return '';
    var keys = TABLE_ORDER.filter(function (k) { return k in counts; });
    Object.keys(counts).forEach(function (k) { if (keys.indexOf(k) < 0) keys.push(k); });
    return '<table class="counts-table"><thead><tr><th>目标表</th><th class="num">写入行数</th></tr></thead><tbody>' +
      keys.map(function (k) {
        return '<tr><td><code>' + esc(k) + '</code></td><td class="num">' + fmtInt(counts[k]) + '</td></tr>';
      }).join('') +
      '</tbody></table>';
  }

  async function doDbTest() {
    if (state.busy.dbTest) return;
    state.busy.dbTest = true;
    var btn = $('btnDbTest');
    setBtnBusy(btn, true, '测试中…');
    $('ingestResult').innerHTML = '';
    try {
      var res = await postJson('/api/db/test', {});
      if (res.ok) {
        $('ingestResult').innerHTML = '<div class="banner banner-ok"><span>连接成功' + (res.version ? ' · ' + esc(res.version) : '') + '</span></div>';
        toast('数据库连接成功', 'success');
      } else {
        $('ingestResult').innerHTML = '<div class="banner banner-err"><span>连接失败：' + esc(res.error || '未知错误') + '</span></div>';
        toast('数据库连接失败', 'error');
      }
    } catch (e) {
      $('ingestResult').innerHTML = '<div class="banner banner-err"><span>' + esc(e.message) + '</span></div>';
      toast(e.message, 'error');
    } finally {
      state.busy.dbTest = false;
      setBtnBusy(btn, false);
    }
  }

  async function doIngest(dryRun) {
    var flag = dryRun ? 'dryRun' : 'ingest';
    if (state.busy[flag]) return;
    state.busy[flag] = true;
    var btn = dryRun ? $('btnDryRun') : $('btnIngest');
    setBtnBusy(btn, true, dryRun ? '预演中…' : '入库中…');
    $('ingestResult').innerHTML = '';
    try {
      var res = await postJson('/api/ingest', { dryRun: !!dryRun, sample: false });
      if (res.ok) {
        var head = dryRun ? '预演完成（未连接数据库）' : '入库完成';
        $('ingestResult').innerHTML =
          '<div class="banner banner-ok"><span>' + esc(head) + '：' + esc(res.message || '') + '</span></div>' +
          countsTableHtml(res.counts) +
          '<div class="counts-summary"><span>引擎 <b>' + esc((ENGINES[res.engine] || {}).label || res.engine || '—') + '</b></span>' +
          '<span>合计 <b>' + fmtInt(res.totalRows) + '</b> 行</span>' +
          '<span>耗时 <b>' + esc(fmtDur(res.durationMs)) + '</b></span></div>';
        toast(res.message || head, 'success');
        loadStatus();
      } else {
        $('ingestResult').innerHTML = '<div class="banner banner-err"><span>' + esc(dryRun ? '预演失败' : '入库失败') + '：' + esc(res.error || '未知错误') + '</span></div>';
        toast(res.error || '入库失败', 'error');
      }
    } catch (e) {
      $('ingestResult').innerHTML = '<div class="banner banner-err"><span>' + esc(e.message) + '</span></div>';
      toast(e.message, 'error');
    } finally {
      state.busy[flag] = false;
      setBtnBusy(btn, false);
    }
  }

  // ============================ 设置页 ============================
  function fillSettings() {
    var c = state.config;
    if (!c) return;
    var wb = c.workbench || {};
    var db = c.db || {};
    var ssl = db.ssl || {};
    $('wbDir').value = wb.dir || '';
    $('wbPython').value = wb.python || 'python';
    $('wbPythonPath').value = wb.pythonPath || 'core;plugins/revenue';
    $('accountId').value = c.accountId === undefined ? 1 : c.accountId;
    $('cacheFile').value = c.cacheFile || '';
    $('dbEngine').value = ENGINES[db.engine] ? db.engine : 'postgresql';
    $('dbHost').value = db.host || '';
    $('dbPort').value = db.port === undefined ? '' : db.port;
    $('dbDatabase').value = db.database || 'qishui_pool';
    $('dbUser').value = db.user || '';
    $('dbPassword').value = db.password || '';
    $('dbSslEnabled').checked = !!ssl.enabled;
    $('dbSslCa').value = ssl.ca || '';
    $('dbSslCert').value = ssl.cert || '';
    $('dbSslKey').value = ssl.key || '';
    $('dbSslVerify').checked = ssl.rejectUnauthorized !== false;
    $('schEnabled').checked = !!(c.schedule && c.schedule.enabled);
    $('schTime').value = (c.schedule && c.schedule.time) || '09:00';
    state.lastEngine = $('dbEngine').value;
    updateSslVisibility();
  }

  function updateSslVisibility() {
    var on = $('dbSslEnabled').checked;
    $('sslFields').classList.toggle('hidden', !on);
    $('sslVerifyRow').classList.toggle('hidden', !on);
    renderCertHint();
  }

  function renderCertHint() {
    var st = state.status || {};
    var certs = st.certs || {};
    var ok = function (b) { return b ? '✓ 已找到' : '✗ 未找到'; };
    $('certHint').textContent = '当前已保存配置的证书检测：CA ' + ok(certs.ca) + ' · 客户端证书 ' + ok(certs.cert) +
      ' · 私钥 ' + ok(certs.key) + '（修改路径后保存设置，再点「测试连接」验证）';
  }

  function onEngineChange() {
    var select = $('dbEngine');
    var portInput = $('dbPort');
    var dbInput = $('dbDatabase');
    var oldDefault = state.lastEngine ? (ENGINES[state.lastEngine] || {}).port : null;
    var newDefault = (ENGINES[select.value] || {}).port;
    var curPort = Number(portInput.value);
    if (newDefault && (!portInput.value || curPort === oldDefault || curPort === 0)) portInput.value = newDefault;
    if (!dbInput.value.trim() || dbInput.value.trim() === 'qishui_pool') dbInput.value = 'qishui_pool';
    state.lastEngine = select.value;
  }

  async function saveSettings(ev) {
    if (ev) ev.preventDefault();
    if (state.busy.save) return;
    state.busy.save = true;
    var btn = $('btnSaveSettings');
    setBtnBusy(btn, true, '保存中…');
    try {
      var engine = $('dbEngine').value;
      var payload = {
        port: (state.config && state.config.port) || 8787,
        workbench: {
          dir: $('wbDir').value.trim(),
          python: $('wbPython').value.trim() || 'python',
          pythonPath: $('wbPythonPath').value.trim(),
        },
        cacheFile: $('cacheFile').value.trim(),
        accountId: Number($('accountId').value) || 1,
        db: {
          engine: engine,
          host: $('dbHost').value.trim(),
          port: Number($('dbPort').value) || (ENGINES[engine] || {}).port || 0,
          user: $('dbUser').value.trim(),
          password: $('dbPassword').value,
          database: $('dbDatabase').value.trim() || 'qishui_pool',
          ssl: {
            enabled: $('dbSslEnabled').checked,
            ca: $('dbSslCa').value.trim(),
            cert: $('dbSslCert').value.trim(),
            key: $('dbSslKey').value.trim(),
            rejectUnauthorized: $('dbSslVerify').checked,
          },
        },
        schedule: { enabled: $('schEnabled').checked, time: $('schTime').value || '09:00' },
      };
      var res = await postJson('/api/config', payload);
      if (res.ok) {
        state.config = res.config;
        fillSettings();
        $('saveHint').textContent = '已保存 ' + new Date().toLocaleTimeString('zh-CN');
        toast('设置已保存', 'success');
        if (res.restartRequired) toast('端口已变更：重启服务后生效（当前页面仍可用）', 'info');
        await loadStatus();
        renderStatus();
        renderCertHint();
      } else {
        toast(res.error || '保存失败', 'error');
      }
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      state.busy.save = false;
      setBtnBusy(btn, false);
    }
  }

  // ============================ 日志页 ============================
  async function loadRuns() {
    try {
      var res = await api('/api/runs');
      state.runs = res.runs || [];
    } catch (e) {
      state.runs = null;
      $('logsBody').innerHTML = '<div class="banner banner-err"><span>' + esc(e.message) + '</span></div>';
      return;
    }
    renderLogs();
  }
  function renderLogs() {
    var runs = state.runs || [];
    var box = $('logsBody');
    if (!runs.length) {
      box.innerHTML = '<div class="logs-empty">还没有运行记录。去「数据采集」或「数据入库」执行一次操作吧。</div>';
      return;
    }
    var rows = runs.map(function (r) {
      var type = RUN_TYPES[r.type] || r.type || '—';
      var badge = r.ok ? '<span class="badge badge-ok">成功</span>' : '<span class="badge badge-fail">失败</span>';
      return '<tr>' +
        '<td class="time">' + esc(fmtDateTime(r.startedAt)) + '</td>' +
        '<td class="type">' + esc(type) + '</td>' +
        '<td class="dur">' + esc(fmtDur(r.durationMs)) + '</td>' +
        '<td class="res">' + badge + '</td>' +
        '<td class="msg">' + esc(r.message || '—') + '</td>' +
        '</tr>';
    }).join('');
    box.innerHTML = '<table class="logs-table"><thead><tr><th>时间</th><th>类型</th><th>耗时</th><th>结果</th><th>信息</th></tr></thead><tbody>' + rows + '</tbody></table>';
  }

  // ============================ 路由 ============================
  function parseHash() {
    var raw = (location.hash || '').replace(/^#\/?/, '');
    var parts = raw.split('?');
    var r = parts[0] || 'dashboard';
    var route = ROUTES[r] ? r : 'dashboard';
    var params = new URLSearchParams(parts[1] || '');
    return { route: route, params: params };
  }

  async function route() {
    var parsed = parseHash();
    var r = parsed.route;
    if (r === 'dashboard' && parsed.params.get('sample') === '1') state.sample = true;
    state.route = r;

    Object.keys(ROUTES).forEach(function (key) {
      var sec = $('page-' + key);
      if (sec) sec.classList.toggle('hidden', key !== r);
    });
    document.querySelectorAll('.nav-item').forEach(function (a) {
      a.classList.toggle('active', a.getAttribute('data-route') === r);
    });
    $('pageTitle').textContent = ROUTES[r].title;
    $('pageSub').textContent = ROUTES[r].sub;
    var badge = $('topSampleBadge');
    if (badge) badge.classList.toggle('hidden', !(state.sample && r === 'dashboard'));

    try {
      if (r === 'dashboard') {
        await loadDashboard();
      } else if (r === 'collect') {
        await loadConfig();
        renderCollectConfig();
      } else if (r === 'ingest') {
        await loadConfig();
        renderIngestConfig();
      } else if (r === 'settings') {
        await loadConfig();
        await loadStatus();
        fillSettings();
        renderStatus();
      } else if (r === 'logs') {
        await loadRuns();
      }
    } catch (e) {
      toast(e.message || String(e), 'error');
    }
    if (r === 'dashboard') requestAnimationFrame(renderCharts);
  }

  async function refreshCurrent() {
    await loadStatus();
    if (state.route === 'dashboard') await loadDashboard();
    else if (state.route === 'collect') { await loadConfig(); renderCollectConfig(); }
    else if (state.route === 'ingest') { await loadConfig(); renderIngestConfig(); }
    else if (state.route === 'settings') { await loadConfig(); await loadStatus(); fillSettings(); renderStatus(); }
    else if (state.route === 'logs') await loadRuns();
  }

  // ============================ 事件绑定 & 启动 ============================
  function goDashboardSample() {
    state.sample = true;
    if (state.route === 'dashboard') {
      renderStatus();
      loadDashboard();
    } else {
      location.hash = '#/dashboard';
    }
  }

  function bindEvents() {
    window.addEventListener('hashchange', function () {
      route().catch(function (e) { toast(e.message, 'error'); });
    });
    $('btnTopRefresh').addEventListener('click', function () {
      refreshCurrent().then(function () { toast('已刷新', 'info'); }).catch(function (e) { toast(e.message, 'error'); });
    });
    $('btnSideRefresh').addEventListener('click', function () {
      refreshCurrent().then(function () { toast('已刷新', 'info'); }).catch(function (e) { toast(e.message, 'error'); });
    });
    $('btnEmptySample').addEventListener('click', goDashboardSample);
    $('btnCollectSample').addEventListener('click', goDashboardSample);
    $('btnCollect').addEventListener('click', doCollect);
    $('fileCache').addEventListener('change', onFilePicked);
    $('btnDbTest').addEventListener('click', doDbTest);
    $('btnDryRun').addEventListener('click', function () { doIngest(true); });
    $('btnIngest').addEventListener('click', function () { doIngest(false); });
    $('btnLogsRefresh').addEventListener('click', loadRuns);
    $('settingsForm').addEventListener('submit', saveSettings);
    $('dbEngine').addEventListener('change', onEngineChange);
    $('dbSslEnabled').addEventListener('change', updateSslVisibility);

    document.addEventListener('click', function (ev) {
      var t = ev.target.closest ? ev.target.closest('[data-goto]') : null;
      if (t) location.hash = '#/' + t.getAttribute('data-goto');
    });

    var resizeTimer = null;
    window.addEventListener('resize', function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () {
        if (state.route === 'dashboard') renderCharts();
      }, 120);
    });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && state.route === 'dashboard' && state.dashboard && !state.dashboard.empty) renderCharts();
    });
  }

  async function init() {
    bindEvents();
    await loadStatus();
    await route();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
