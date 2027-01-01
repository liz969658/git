// 将工作台 collect() 产出的 revenue_cache.json 归一化成看板用的 summary 结构。

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round2(v) {
  return v === null ? null : Math.round(v * 100) / 100;
}

function monthLabel(m) {
  const s = String(m || '');
  if (/^\d{6}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}`;
  return s;
}

// 趋势对象真实形状: { Name, XAxis, YAxis, Points: [{XAxis, YAxis}] }；同时兼容数组 [{XAxis, YAxis}]
function trendPoints(trend) {
  if (!trend) return [];
  if (Array.isArray(trend)) return trend;
  if (typeof trend === 'object') {
    if (Array.isArray(trend.Points)) return trend.Points;
    if (Array.isArray(trend.points)) return trend.points;
  }
  return [];
}
function trendTotal(trend) {
  const pts = trendPoints(trend);
  if (!pts.length) return null;
  let sum = 0;
  let seen = false;
  for (const p of pts) {
    if (!p || typeof p !== 'object') continue;
    const raw = p.YAxis !== undefined ? p.YAxis : (p.yAxis !== undefined ? p.yAxis : (p.value !== undefined ? p.value : p.amount));
    const v = num(raw);
    if (v !== null) { sum += v; seen = true; }
  }
  return seen ? round2(sum) : null;
}

function emptySummary(sample = false) {
  return {
    empty: true,
    sample,
    collectedAt: null,
    ok: false,
    errors: [],
    settlement: {},
    months: [],
    totals: { royalty: 0, signing: 0, total: 0, months: 0 },
    traffic: {},
    composition: {},
    home: {},
    latestMonth: null,
  };
}

export function buildSummary(data, opts = {}) {
  const sample = !!opts.sample;
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length === 0) {
    return emptySummary(sample);
  }

  const s = data.settlement && typeof data.settlement === 'object' ? data.settlement : {};
  const settlement = {
    cumulativeIncome: round2(num(s.cumulative_income)),
    withdrawable: round2(num(s.withdrawable)),
    withdrawn: round2(num(s.withdrawn)),
    lastPeriodIncome: round2(num(s.last_period_income)),
    lastPeriodTime: s.last_period_time === undefined || s.last_period_time === null ? null : String(s.last_period_time),
  };

  const rawMonths = (data.cash_income && Array.isArray(data.cash_income.months)) ? data.cash_income.months : [];
  const months = rawMonths
    .filter((m) => m && typeof m === 'object' && m.month)
    .map((m) => {
      let royalty = round2(num(m.royalty_income));
      if (royalty === null) {
        const rt = trendTotal(m.royalty_trend);
        if (rt !== null) royalty = rt;
      }
      let signing = round2(num(m.signing_bonus_sum));
      const st = trendTotal(m.signing_bonus_trend);
      if (st !== null) signing = st; // 以趋势 Points 为准
      const total = royalty === null && signing === null ? null : round2((royalty || 0) + (signing || 0));
      return { month: String(m.month), label: monthLabel(m.month), ok: m.ok !== false, royalty, signing, total };
    })
    .sort((a, b) => a.month.localeCompare(b.month));

  let royaltySum = 0;
  let signingSum = 0;
  let counted = 0;
  for (const m of months) {
    if (!m.ok) continue;
    if (m.royalty !== null || m.signing !== null) counted += 1;
    royaltySum += m.royalty || 0;
    signingSum += m.signing || 0;
  }
  const totals = {
    royalty: round2(royaltySum),
    signing: round2(signingSum),
    total: round2(royaltySum + signingSum),
    months: counted,
  };

  const tr = data.traffic && typeof data.traffic === 'object' ? data.traffic : {};
  const traffic = {
    lunaCollections: num(tr.luna_collections),
    lunaComments: num(tr.luna_comments),
    douyinNewFollowers: num(tr.douyin_new_followers),
    douyinVideoPlays: num(tr.douyin_video_plays),
    douyinVideoUses: num(tr.douyin_video_uses),
  };

  const comp = data.composition && typeof data.composition === 'object' ? data.composition : {};
  const composition = {
    coldStart: num(comp.cold_start),
    promoteVideo: num(comp.promote_video),
    total: num(comp.total),
    coldStartPct: num(comp.cold_start_pct),
    promotePct: num(comp.promote_pct),
  };
  if ((composition.coldStartPct === null || composition.promotePct === null)
      && composition.coldStart !== null && composition.promoteVideo !== null) {
    const t = composition.coldStart + composition.promoteVideo;
    if (t > 0) {
      composition.coldStartPct = round2((composition.coldStart / t) * 100);
      composition.promotePct = round2((composition.promoteVideo / t) * 100);
    }
  }

  const hm = data.home && typeof data.home === 'object' ? data.home : {};
  const home = {
    cashIncome: round2(num(hm.cash_income)),
    royaltyIncome: round2(num(hm.royalty_income)),
    lunaPopularity: num(hm.luna_popularity),
    awemeVv: num(hm.aweme_vv),
    fullSongCount: num(hm.full_song_count),
  };

  const okMonths = months.filter((m) => m.ok);
  const latestMonth = okMonths.length ? okMonths[okMonths.length - 1] : null;

  return {
    empty: false,
    sample,
    collectedAt: data.collected_at ? String(data.collected_at) : null,
    ok: data.ok === undefined ? true : !!data.ok,
    errors: Array.isArray(data.errors) ? data.errors.map(String) : [],
    settlement,
    months,
    totals,
    traffic,
    composition,
    home,
    latestMonth,
  };
}
