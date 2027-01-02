// 浏览器插件纯逻辑单元测试（不需要浏览器）
//   node browser-extension/tests/url-logic.test.mjs
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const bg = require(path.join(__dirname, '..', 'background.js'));

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
}

console.log('1) 登录成功 URL 识别 isLoggedInMusicUrl');
const cases = [
  ['https://music.douyin.com/console', true],
  ['https://music.douyin.com/console/', true],
  ['https://music.douyin.com/console#/home', true],
  ['https://music.douyin.com/console?tab=1', true],
  ['https://music.douyin.com/?pop-login=true&business_home_login_redirect=%2Fconsole', false],
  ['https://music.douyin.com/console?pop-login=true', false],
  ['https://music.douyin.com/', false],
  ['https://music.douyin.com/console/login', false],
  ['https://creator.douyin.com/creator-micro/home', false],
  ['https://evil.com/music.douyin.com/console', false],
  ['https://music.douyin.com.evil.com/console', false],
  ['not-a-url', false],
];
for (const [url, expected] of cases) {
  const got = bg.isLoggedInMusicUrl(url);
  check(`${expected ? '已登录' : '未登录'} ← ${url}`, got === expected, `got=${got}`);
}

console.log('2) 控制台地址解析 splitConsoleUrl');
{
  const a = bg.splitConsoleUrl('https://905f6e7f978fd2.app.lhr.life/?token=abc123');
  check('公网地址 + token', a && a.base === 'https://905f6e7f978fd2.app.lhr.life' && a.token === 'abc123', JSON.stringify(a));
  const b = bg.splitConsoleUrl('http://192.168.31.110:8787/?token=t0k');
  check('局域网地址 + 端口 + token', b && b.base === 'http://192.168.31.110:8787' && b.token === 't0k', JSON.stringify(b));
  const c = bg.splitConsoleUrl('http://127.0.0.1:8787/');
  check('本机地址无 token', c && c.base === 'http://127.0.0.1:8787' && c.token === '', JSON.stringify(c));
  check('非法地址返回 null', bg.splitConsoleUrl('not a url') === null);
}

console.log('3) 默认配置');
{
  check('默认控制台地址含 token', typeof bg.DEFAULT_CONSOLE_URL === 'string' && /\?token=[0-9a-f]{24}/.test(bg.DEFAULT_CONSOLE_URL), bg.DEFAULT_CONSOLE_URL);
  check('登录页地址正确', bg.LOGIN_URL === 'https://music.douyin.com/console');
}

console.log(`\n插件逻辑测试结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
