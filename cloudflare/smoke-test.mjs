/**
 * 部署后冒烟测试（本项目自有文件，上游 LibreTV 不会触及）。
 * 未配置 SMOKE_PASSWORD 时做非认证冒烟（入口层/安全头/限流/鉴权保护）；
 * 配置 SMOKE_PASSWORD 后追加真认证搜索，校验 source 事件与 38 源上限。
 */
const ORIGIN = (process.env.SMOKE_ORIGIN || 'https://m88play.cv').replace(/\/+$/, '');
const PW = process.env.SMOKE_PASSWORD || '';
const MAX_BATCH = Number(process.env.EXPECT_BATCH_SIZE || 38);

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function checkHeaders(res, label) {
  assert(res.headers.get('strict-transport-security'), `${label}: 缺少 HSTS`);
  assert(res.headers.get('x-content-type-options') === 'nosniff', `${label}: 缺少 nosniff`);
  assert(res.headers.get('x-frame-options'), `${label}: 缺少 X-Frame-Options`);
  assert(res.headers.get('server-timing'), `${label}: 缺少 Server-Timing`);
}

function checkSelected(res, total) {
  const sel = res.headers.get('x-ltv-selected');
  assert(sel && /^\d+\/\d+$/.test(sel), `入口包装器未生效: ${sel}`);
  const [picked, n] = sel.split('/').map(Number);
  assert(picked <= MAX_BATCH, `单次选源数超限: ${sel}`);
  assert(n === total, `选源总数异常: ${sel} vs ${total}`);
  return picked;
}

async function main() {
  // 1. 状态接口与动态源表
  const statusRes = await fetch(`${ORIGIN}/api/status`);
  assert(statusRes.ok, `status HTTP ${statusRes.status}`);
  checkHeaders(statusRes, 'status');
  const status = await statusRes.json();
  const sources = status.defaultSources;
  assert(Array.isArray(sources) && sources.length > 0, 'status 无默认源');
  console.log(`status: ${statusRes.status} version=${status.version} sources=${sources.length} mode=${statusRes.headers.get('x-ltv-source-mode') || 'toml'}`);

  // 2. 未认证搜索必须 401，但入口层仍生效且受 38 上限约束
  const unauth = await fetch(`${ORIGIN}/api/search?stream=1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ wd: 'smoke', sources }),
  });
  assert(unauth.status === 401, `未认证搜索应返回 401，实际 ${unauth.status}`);
  checkHeaders(unauth, 'unauth-search');
  const pickedUnauth = checkSelected(unauth, sources.length);
  console.log(`unauth-search: 401, X-Ltv-Selected=${pickedUnauth}/${sources.length}`);

  // 3. 管理端点必须受密码保护
  for (const path of ['/_ltv/stats', '/_ltv/sources']) {
    const r = await fetch(`${ORIGIN}${path}`);
    assert(r.status === 401, `${path} 未鉴权返回 ${r.status}`);
    checkHeaders(r, path);
  }
  console.log('admin endpoints: 401 (protected)');

  // 4. 真认证冒烟（可选 secret）
  if (!PW) {
    console.log('SMOKE_PASSWORD 未配置，跳过真认证搜索');
    return;
  }
  const auth = await fetch(`${ORIGIN}/api/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: PW }),
  });
  assert(auth.status === 200, `登录失败 HTTP ${auth.status}`);
  const setCookie = auth.headers.get('set-cookie');
  assert(setCookie, '登录未返回 cookie');
  const cookie = setCookie.split(';')[0];

  const search = await fetch(`${ORIGIN}/api/search?stream=1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ wd: '无间道', sources }),
  });
  assert(search.ok, `认证搜索失败 HTTP ${search.status}`);
  checkHeaders(search, 'auth-search');
  const picked = checkSelected(search, sources.length);
  const lines = (await search.text()).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const srcEvents = lines.filter((e) => e.type === 'source');
  const doneEvents = lines.filter((e) => e.type === 'done');
  assert(srcEvents.length >= 1, '无 source 事件');
  assert(typeof srcEvents[0].ms === 'number' && typeof srcEvents[0].ok === 'boolean', 'source 事件缺少 ms/ok');
  assert(doneEvents.length === 1, `done 事件数异常: ${doneEvents.length}`);
  console.log(`auth-search: 200 selected=${picked}/${sources.length} sourceEvents=${srcEvents.length} results=${doneEvents[0].list?.length}`);

  for (const path of ['/_ltv/stats', '/_ltv/sources']) {
    const r = await fetch(`${ORIGIN}${path}`, { headers: { Cookie: cookie } });
    assert(r.ok, `${path} 认证访问失败 HTTP ${r.status}`);
    const j = await r.json();
    console.log(`${path}: 200`, path.endsWith('stats') ? `colo=${j.colo} sources=${j.local?.sources}` : `mode=${j.mode} count=${j.count}`);
  }
  console.log('SMOKE TEST PASS');
}

main().catch((e) => {
  console.error('SMOKE TEST FAILED:', e.message);
  process.exit(1);
});
