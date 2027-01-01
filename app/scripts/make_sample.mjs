// 生成合成示例数据 app/sample_cache.json（仅供界面演示，非真实收益数据）
// 趋势字段按 qishui_core.api.cash_income_detail 的真实形状构造：
//   { Name, XAxis, YAxis, Points: [{XAxis, YAxis}, ...] }
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(__dirname, '..', 'sample_cache.json');

// [YYYYMM, 版税, 签约激励]
const MONTHS = [
  ['202607', 9120.50, 800.00],
  ['202608', 10350.80, 800.00],
  ['202609', 11870.20, 1500.00],
  ['202610', 9960.40, 1500.00],
  ['202611', 12460.70, 1650.00],
  ['202612', 13480.20, 1750.60],
];

const r2 = (n) => Math.round(n * 100) / 100;
const pad2 = (n) => String(n).padStart(2, '0');

function daysInMonth(ym) {
  return new Date(Number(ym.slice(0, 4)), Number(ym.slice(4, 6)), 0).getDate();
}

function splitAmount(total, weights) {
  const sumW = weights.reduce((a, b) => a + b, 0);
  const out = weights.map((w) => r2((total * w) / sumW));
  const used = out.reduce((a, b) => a + b, 0);
  out[out.length - 1] = r2(out[out.length - 1] + (total - used));
  return out;
}

const months = MONTHS.map(([ym, royalty, signing]) => {
  const n = daysInMonth(ym);
  const weights = Array.from({ length: n }, (_, i) => 0.55 + 0.45 * Math.sin((i / n) * Math.PI));
  const daily = splitAmount(royalty, weights);
  const royalty_trend = {
    Name: '版税收益',
    XAxis: '结算周期',
    YAxis: '版税收益',
    Points: daily.map((v, i) => ({
      XAxis: `${ym.slice(0, 4)}-${ym.slice(4, 6)}-${pad2(i + 1)}`,
      YAxis: v,
    })),
  };
  const bonusDays = [5, 15, 25].filter((d) => d <= n);
  const bonusVals = splitAmount(signing, bonusDays.map(() => 1));
  const signing_bonus_trend = {
    Name: '签约激励',
    XAxis: '结算周期',
    YAxis: '签约激励',
    Points: bonusDays.map((d, i) => ({
      XAxis: `${ym.slice(0, 4)}-${ym.slice(4, 6)}-${pad2(d)}`,
      YAxis: bonusVals[i],
    })),
  };
  return {
    month: ym,
    ok: true,
    royalty_income: royalty,
    signing_bonus_sum: signing,
    royalty_trend,
    signing_bonus_trend,
    earliest_date: `${ym.slice(0, 4)}-${ym.slice(4, 6)}-01`,
    latest_date: `${ym.slice(0, 4)}-${ym.slice(4, 6)}-${pad2(n)}`,
  };
}).reverse(); // 近 → 远，与插件 recent_months(6) 的顺序一致

const totalRoyalty = r2(MONTHS.reduce((a, [, v]) => a + v, 0));
const totalSigning = r2(MONTHS.reduce((a, [, , v]) => a + v, 0));

const sample = {
  uid: 'demo-musician-001',
  collected_at: '2026-12-31 20:15:00',
  ok: true,
  errors: [],
  settlement: {
    cumulative_income: 128450.60,
    withdrawable: 23680.50,
    withdrawn: 104770.10,
    last_period_income: 14110.70,
    last_period_time: '2026-11',
  },
  cash_income: {
    months,
    total_royalty: totalRoyalty,
    total_signing: totalSigning,
  },
  traffic: {
    luna_collections: 88230,
    luna_comments: 12405,
    douyin_new_followers: 23610,
    douyin_video_plays: 1842000,
    douyin_video_uses: 96200,
    ok: true,
  },
  composition: {
    cold_start: 1242000,
    promote_video: 742000,
    total: 1984000,
    cold_start_pct: 62.6,
    promote_pct: 37.4,
    ok: true,
  },
  home: {
    cash_income: 15230.80,
    royalty_income: 13480.20,
    luna_popularity: 93600,
    aweme_vv: 1842000,
    full_song_count: 12,
  },
};

fs.writeFileSync(OUT, JSON.stringify(sample, null, 2), 'utf8');
const dailyPoints = months.reduce((a, m) => a + m.royalty_trend.Points.length + m.signing_bonus_trend.Points.length, 0);
console.log('sample written:', OUT);
console.log('months:', months.length, '| totalRoyalty:', totalRoyalty, '| totalSigning:', totalSigning, '| daily points:', dailyPoints);
