// 单元测试：趋势字段形状解析 / 摘要汇总 / 入库数据集构建（不依赖运行中的服务）
//   node app/tests/unit.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSummary } from '../lib/summary.mjs';
import { buildDataset } from '../lib/db.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_FILE = path.resolve(__dirname, '..', 'sample_cache.json');

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
}
function countRows(ds) {
  const counts = {};
  let total = 0;
  for (const k of Object.keys(ds)) { counts[k] = ds[k].length; total += ds[k].length; }
  return { counts, total };
}

console.log('1) 示例数据（真实对象形状 {Name,Points:[...]}）');
{
  const sample = JSON.parse(fs.readFileSync(SAMPLE_FILE, 'utf8'));
  const s = buildSummary(sample);
  check('示例 months 6 个', s.months.length === 6);
  check('示例 totals.total = 75243.4', s.totals.total === 75243.4, JSON.stringify(s.totals));
  check('示例 totals.royalty = 67242.8 / signing = 8000.6', s.totals.royalty === 67242.8 && s.totals.signing === 8000.6);
  check('示例 latestMonth = 2026-12 / 15230.8', s.latestMonth && s.latestMonth.label === '2026-12' && s.latestMonth.total === 15230.8);
  const { counts, total } = countRows(buildDataset(sample, 1, '2027-01-01'));
  check('示例每日趋势点数 202', counts.fact_cash_income_daily === 202, JSON.stringify(counts));
  check('示例总行数 212', total === 212, `total=${total}`);
  check('示例 raw_json 月数据保留趋势', counts.fact_cash_income_monthly === 6);
}

console.log('2) 真实 API 形状 + 插件汇总为 0 的修复');
{
  // 模拟 qishui_core.api.cash_income_detail 的真实返回被插件写入缓存后的样子：
  //   royalty_trend / signing_bonus_trend 为对象；插件未保存 signing_bonus_trend、signing_bonus_sum=0
  const raw = {
    collected_at: '2027-01-01 14:12:39',
    ok: true,
    errors: [],
    settlement: { cumulative_income: 12.5, withdrawable: 3.0, withdrawn: 9.0, last_period_income: 1.5, last_period_time: '1793462400' },
    cash_income: {
      months: [{
        month: '202611',
        ok: true,
        royalty_income: '100.00',
        signing_bonus_sum: 0,
        royalty_trend: { Name: '版税收益', XAxis: '结算周期', YAxis: '版税收益', Points: [
          { XAxis: '2026-11-01', YAxis: 60 }, { XAxis: '2026-11-02', YAxis: 40 },
        ] },
        signing_bonus_trend: { Name: '签约激励', XAxis: '结算周期', YAxis: '签约激励', Points: [
          { XAxis: '2026-11-05', YAxis: 30 },
        ] },
        earliest_date: '1793462400',
        latest_date: '1798714605',
      }],
    },
    traffic: { luna_collections: 0, luna_comments: 0, douyin_new_followers: 0, douyin_video_plays: 0, douyin_video_uses: 0, ok: true },
    composition: { cold_start: 0, promote_video: 0, total: 0, cold_start_pct: null, promote_pct: null, ok: true },
    home: { cash_income: '0.00', luna_popularity: '3', aweme_vv: '0', royalty_income: '0.00', full_song_count: '3' },
  };
  const s = buildSummary(raw);
  check('对象形状：summary 月版税 100 / 签约 30（Points 重算覆盖插件 0）', s.months[0].royalty === 100 && s.months[0].signing === 30, JSON.stringify(s.months[0]));
  check('对象形状：合计 130', s.totals.total === 130);
  const ds = buildDataset(raw, 1, '2027-01-01');
  const days = ds.fact_cash_income_daily;
  check('对象形状：日粒度 3 行（2 版税 + 1 签约）', days.length === 3, JSON.stringify(days));
  check('版税日行正确', days.filter((d) => d.income_type === 'royalty').map((d) => `${d.income_date}:${d.amount}`).join(',') === '2026-11-01:60,2026-11-02:40');
  check('签约日行正确', days.filter((d) => d.income_type === 'signing_bonus').map((d) => `${d.income_date}:${d.amount}`).join(',') === '2026-11-05:30');
  check('月度 signing_bonus_sum 重算为 30', ds.fact_cash_income_monthly[0].signing_bonus_sum === 30);
  check('秒级时间戳 earliest_date 归一化', /^\d{4}-\d{2}-\d{2}$/.test(ds.fact_cash_income_monthly[0].earliest_date || ''), ds.fact_cash_income_monthly[0].earliest_date);
  check('秒级时间戳 latest_date 归一化', /^\d{4}-\d{2}-\d{2}$/.test(ds.fact_cash_income_monthly[0].latest_date || ''), ds.fact_cash_income_monthly[0].latest_date);
}

console.log('3) 旧数组形状兼容');
{
  const raw = {
    ok: true, errors: [], settlement: {},
    cash_income: { months: [{
      month: '202610', ok: true, royalty_income: 50, signing_bonus_sum: 20,
      royalty_trend: [{ XAxis: '2026-10-03', YAxis: 50 }],
      signing_bonus_trend: [{ XAxis: '2026-10-05', YAxis: 20 }],
    }] },
    traffic: {}, composition: {}, home: {},
  };
  const s = buildSummary(raw);
  check('数组形状：summary 月值 50 / 20', s.months[0].royalty === 50 && s.months[0].signing === 20);
  const ds = buildDataset(raw, 1, '2027-01-01');
  check('数组形状：日粒度 2 行', ds.fact_cash_income_daily.length === 2);
}

console.log('4) 边界：空/异常数据');
{
  const raw = {
    ok: true, errors: [], settlement: { cumulative_income: 0, withdrawable: 0, withdrawn: 0, last_period_income: 0 },
    cash_income: { months: [
      { month: '202701', ok: true, royalty_income: '0.00', signing_bonus_sum: 0, royalty_trend: { Name: '版税收益', XAxis: '结算周期', YAxis: '版税收益', Points: [] }, earliest_date: null, latest_date: null },
      { month: '202612', ok: false },
      { month: '202611', ok: true, royalty_income: '0.00', signing_bonus_sum: 0, royalty_trend: { Name: '版税收益', Points: [] } },
    ] },
    traffic: { luna_collections: null, luna_comments: null, douyin_new_followers: null, douyin_video_plays: null, douyin_video_uses: null, ok: true },
    composition: { cold_start: 0, promote_video: 0, total: 0, cold_start_pct: null, promote_pct: null, ok: true },
    home: { cash_income: '0.00', luna_popularity: '3', aweme_vv: '0', royalty_income: '0.00', full_song_count: '3' },
  };
  const s = buildSummary(raw);
  check('新号全 0：空 Points 不报错，month ok=false 跳过', s.months.filter((m) => m.ok).length === 2 && s.totals.total === 0);
  check('null 流量字段不产生 NaN', s.traffic.lunaCollections === null);
  const ds = buildDataset(raw, 1, '2027-01-01');
  check('全 0 收益：日粒度 0 行', ds.fact_cash_income_daily.length === 0);
  check('月度仍落 2 个有效月', ds.fact_cash_income_monthly.length === 2);
  check('首页快照正确解析字符串数值', ds.fact_home_snapshot[0].full_song_count === 3 && ds.fact_home_snapshot[0].luna_popularity === 3);
}

console.log(`\n单元测试结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
