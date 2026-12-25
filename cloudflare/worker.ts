/**
 * Cloudflare Workers 入口包装器（本项目自有文件，上游 LibreTV 不会触及）。
 *
 * 职责（全部在 HTTP 入口层，上游源码零改动）：
 * 1. 按 request.cf.colo（用户实际命中的 CF 边缘节点）从 KV 读取各源健康/延迟评分，
 *    结合全局先验评分排序，只把 top K（默认 38，留 12 次余量给重定向）交给 OpenNext handler，
 *    从根上避免触碰免费版 50 外部子请求上限；连续失败 3 次的源冷却 2h。
 * 2. tee /api/search?stream=1 的 NDJSON 响应，收集每个源的 {ok, ms, hits}，
 *    在 ctx.waitUntil 里写回 KV（1 读 1 写，不占外部 50 子请求预算）。
 * 3. 首轮结果偏少且还有未搜源时，自调用一次 /api/search（新 invocation 新预算）补搜，
 *    合并 source / done 事件后一次性回给浏览器。
 * 4. 动态源管理：KV 源表覆盖 /api/status 的 defaultSources；受密码保护的 /_ltv/sources 增删改重置。
 * 5. 安全响应头、Cache API 每 IP 限流、/_ltv/stats 汇总视图、Server-Timing。
 *
 * 容错：请求/响应协议不匹配时原样透传，不让上游更新把站点打挂。
 */
// @ts-nocheck: 引用 OpenNext 构建期生成的 .open-next/worker.js，Next 类型检查阶段尚不存在
import openNextWorker from '../.open-next/worker.js';
import {
  STATS_TTL, statKey, recordOutcome, pruneStats, rankSources, mergeDone, clampNum,
  blendStats, aggregateStats, isCoolingDown,
} from './source-rank';
import type { StatsMap, SearchSource, SearchBody, SourceEvent, DoneEvent } from './source-rank';
export {
  DOQueueHandler,
  DOShardedTagCache,
  BucketCachePurge,
} from '../.open-next/worker.js';

const SECURITY_HEADERS: Record<string, string> = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

/** 统一出口：注入安全头与 Server-Timing，不改变响应体 */
function finish(res: Response, started: number): Response {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!h.has(k)) h.set(k, v);
  }
  h.set('Server-Timing', `ltv;dur=${Date.now() - started}`);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

function jsonResponse(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  const headers: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8', ...extra };
  return new Response(JSON.stringify(data), { status, headers });
}

function withHeader(res: Response, name: string, value: string): Response {
  const h = new Headers(res.headers);
  h.set(name, value);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

/** 重建 Request：读过的 body 不能再交给 OpenNext handler，且要清掉旧 content-length */
function rebuildRequest(request: Request, body: string): Request {
  const headers = new Headers(request.headers);
  headers.delete('content-length');
  return new Request(request, { body, headers });
}

/** 复用上游 cookie 鉴权：调 OpenNext 的 /api/status，200 即 ltv_session 有效 */
async function isAuthorized(request: Request, env: any, ctx: any): Promise<boolean> {
  try {
    const probe = new Request(new URL('/api/status', request.url), {
      headers: { cookie: request.headers.get('cookie') || '' },
    });
    const res = await openNextWorker.fetch(probe, env, ctx);
    if (!res.ok) return false;
    const j = await res.json();
    return j.verified === true;
  } catch {
    return false;
  }
}

/** Cache API 按 IP+分钟限流：不占 KV 写次数，也不占外部 50 子请求；auth 与 search 分桶 */
async function rateLimit(request: Request, env: any, scope: 'search' | 'auth' = 'search'): Promise<Response | null> {
  const limit = scope === 'auth'
    ? clampNum(env.AUTH_RATE_LIMIT, 20, 5, 120)
    : clampNum(env.SEARCH_RATE_LIMIT, 60, 5, 600);
  const cache = (globalThis as any).caches?.default;
  if (!cache) return null;
  const xff = request.headers.get('X-Forwarded-For') || '';
  const ip = request.headers.get('CF-Connecting-IP') || xff.split(',')[0]?.trim() || 'unknown';
  const bucket = Math.floor(Date.now() / 60000);
  // 仅作为 Cache API 键，不会向该地址发起真实请求
  const key = new Request(`https://m88play.cv/__ltv_${scope === 'auth' ? 'arl' : 'rl'}/${encodeURIComponent(ip)}/${bucket}`);
  try {
    const prev = await cache.match(key);
    const count = prev ? Number(await prev.headers.get('X-Count')) || 0 : 0;
    if (count >= limit) {
      return jsonResponse(
        { error: '请求过于频繁，请稍后重试' },
        429,
        { 'Retry-After': '60', 'X-Ltv-RateLimit': `${count}/${limit}` }
      );
    }
    await cache.put(key, new Response(String(count + 1), {
      headers: { 'X-Count': String(count + 1), 'Cache-Control': 'max-age=120' },
    }));
  } catch {
    return null; // Cache 异常不阻断搜索
  }
  return null;
}

/** 搜索结果缓存键：按查询词 + 过滤项 + 源集合 + 响应格式区分，避免串词/串协议 */
function searchCacheKey(body: SearchBody, stream: boolean): Request | null {
  const cache = (globalThis as any).caches?.default;
  if (!cache) return null;
  const wd = String(body.wd || '').trim();
  if (!wd) return null;
  const srcSig = (body.sources || []).map((s) => String(s.url || s.key || '')).sort().join('|');
  const raw = JSON.stringify([wd, Boolean(body.filterAdult), stream ? 1 : 0, srcSig]);
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const hash = (h >>> 0).toString(16).padStart(8, '0') + '-' + raw.length.toString(16);
  return new Request(`https://m88play.cv/__ltv_s/${encodeURIComponent(wd.slice(0, 40))}/${hash}`);
}

/** 写入搜索缓存（后台执行，失败不阻断搜索） */
function writeSearchCache(cacheKey: Request | null, ctx: any, text: string, contentType: string, selected: string, ttl: number): void {
  if (!cacheKey || !text) return;
  try {
    const p = (globalThis as any).caches?.default?.put(
      cacheKey,
      new Response(text, {
        headers: {
          'Content-Type': contentType,
          'Cache-Control': `max-age=${ttl}`,
          'X-Ltv-Selected': selected,
          'X-Ltv-Cache': 'MISS',
        },
      })
    );
    if (p && typeof p.then === 'function') ctx.waitUntil(p.catch(() => undefined));
  } catch { /* 缓存不可用时静默降级 */ }
}

async function getStatsSafe(kv: any, key: string): Promise<StatsMap> {
  try {
    const raw = await kv?.get(key);
    return raw ? JSON.parse(raw) as StatsMap : {};
  } catch {
    return {};
  }
}

function saveStats(kv: any, key: string, stats: StatsMap): Promise<void> {
  if (!kv) return Promise.resolve();
  try {
    return Promise.resolve(kv.put(key, JSON.stringify(pruneStats(stats)), { expirationTtl: STATS_TTL }))
      .then(() => undefined)
      .catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

/** 从 /api/status 读取 wrangler.toml 的基线源表 */
async function getDefaultSources(request: Request, env: any, ctx: any): Promise<Array<{ key?: string; name: string; url: string }>> {
  const res = await openNextWorker.fetch(new Request(new URL('/api/status', request.url)), env, ctx);
  if (!res.ok) return [];
  const j = await res.json();
  return Array.isArray(j.defaultSources) ? j.defaultSources : [];
}

/** 读取生效源表：KV 有值则 KV，否则 wrangler.toml 基线 */
async function getActiveSources(
  request: Request, env: any, ctx: any
): Promise<{ mode: 'kv' | 'toml'; sources: Array<{ key?: string; name: string; url: string }> }> {
  try {
    const raw = await env.SOURCE_STATS?.get('sources:active');
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr) && arr.length > 0) return { mode: 'kv', sources: arr };
    }
  } catch { /* 回退基线 */ }
  return { mode: 'toml', sources: await getDefaultSources(request, env, ctx) };
}

function normalizeSources(input: unknown): Array<{ key?: string; name: string; url: string }> {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: Array<{ key?: string; name: string; url: string }> = [];
  for (const s of input) {
    const url = String(s?.url || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(url)) continue;
    const key = url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    let name = String(s?.name || '').trim();
    if (!name) { try { name = new URL(url).host; } catch { name = key; } }
    out.push({ key: `env_${out.length}`, name, url });
  }
  return out;
}

/** 受密码保护的源表管理：GET 查看 / POST {action: add|remove|set|reset} */
async function handleAdminSources(request: Request, env: any, ctx: any): Promise<Response> {
  if (!(await isAuthorized(request, env, ctx))) {
    return jsonResponse({ error: '未登录' }, 401);
  }
  const active = await getActiveSources(request, env, ctx);
  if (request.method === 'GET') {
    return jsonResponse({ mode: active.mode, count: active.sources.length, sources: active.sources });
  }
  let body: any;
  try { body = await request.json(); } catch { return jsonResponse({ error: '请求格式错误' }, 400); }
  const action = String(body?.action || '');
  let sources = [...active.sources];
  if (action === 'reset') {
    await env.SOURCE_STATS?.delete('sources:active');
    return jsonResponse({ mode: 'toml', count: sources.length, sources, note: '已回退到 wrangler.toml 基线' });
  }
  if (action === 'set') {
    sources = normalizeSources(body.sources);
  } else if (action === 'add') {
    const add = normalizeSources([{ name: body.name, url: body.url }]);
    if (!add.length) return jsonResponse({ error: '无效源地址（需 http/https 且不重复）' }, 400);
    sources = normalizeSources([...sources, ...add]);
  } else if (action === 'remove') {
    const target = String(body.url || '').trim().replace(/\/+$/, '').toLowerCase();
    const name = String(body.name || '').trim();
    sources = sources.filter((s) =>
      (target && s.url.toLowerCase() === target) ? false : (name && s.name === name ? false : true)
    );
  } else {
    return jsonResponse({ error: 'action 仅支持 add|remove|set|reset' }, 400);
  }
  if (!sources.length && action !== 'set') {
    return jsonResponse({ error: '不能清空源表，如需恢复默认请用 reset' }, 400);
  }
  await env.SOURCE_STATS?.put('sources:active', JSON.stringify(sources));
  return jsonResponse({ mode: 'kv', count: sources.length, sources });
}

function summarizeStats(stats: StatsMap): Record<string, unknown> {
  const entries = Object.values(stats || {});
  const samples = entries.reduce((a, s) => a + (s.n || 0), 0);
  const oks = entries.reduce((a, s) => a + (s.ok || 0), 0);
  const avgMs = entries.length
    ? Math.round(entries.reduce((a, s) => a + (s.emaMs || 0), 0) / entries.length)
    : 0;
  const lastSeen = entries.reduce((a, s) => Math.max(a, s.lastSeen || 0), 0);
  return {
    sources: entries.length,
    samples,
    successRate: samples ? Number((oks / samples).toFixed(3)) : null,
    avgMs,
    coolingDown: entries.filter((s) => isCoolingDown(s, Date.now())).length,
    lastSeen: lastSeen ? new Date(lastSeen).toISOString() : null,
  };
}

/** 受密码保护的汇总视图 */
async function handleStatsView(request: Request, env: any, ctx: any): Promise<Response> {
  if (!(await isAuthorized(request, env, ctx))) {
    return jsonResponse({ error: '未登录' }, 401);
  }
  const colo = (request as any).cf?.colo || 'default';
  const [local, global, active, list] = await Promise.all([
    getStatsSafe(env.SOURCE_STATS, `stats:${colo}`),
    getStatsSafe(env.SOURCE_STATS, 'stats:global'),
    getActiveSources(request, env, ctx),
    Promise.resolve(env.SOURCE_STATS?.list({ prefix: 'stats:' })).catch(() => null),
  ]);
  const bucketed: StatsMap[] = [];
  for (const key of (list?.keys || [])) {
    if (key.name === 'stats:global') continue;
    bucketed.push(await getStatsSafe(env.SOURCE_STATS, key.name));
  }
  const merged = aggregateStats(bucketed);
  return jsonResponse({
    colo,
    batchSize: clampNum(env.SEARCH_BATCH_SIZE, 38, 10, 45),
    rateLimitPerMin: clampNum(env.SEARCH_RATE_LIMIT, 60, 5, 600),
    sourceMode: active.mode,
    sourceCount: active.sources.length,
    colos: Math.max(0, (list?.keys || []).length - 1),
    local: summarizeStats(local),
    global: summarizeStats(global),
    allColos: summarizeStats(merged),
    coolingKeys: Object.keys(global).filter((k) => isCoolingDown(global[k], Date.now())),
  });
}

/** 自调用一次 /api/search?stream=1，取得补搜批次的 source 事件与 done 事件 */
async function runFollowUp(
  selfOrigin: string,
  request: Request,
  body: SearchBody,
  remaining: SearchSource[]
): Promise<{ events: SourceEvent[]; done: DoneEvent | null }> {
  const url = `${selfOrigin.replace(/\/+$/, '')}/api/search?stream=1`;
  const headers = new Headers({
    'Content-Type': 'application/json',
    'X-Ltv-Batch': '1',
  });
  const cookie = request.headers.get('Cookie');
  if (cookie) headers.set('Cookie', cookie);
  const password = request.headers.get('X-Ltv-Password');
  if (password) headers.set('X-Ltv-Password', password);

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ wd: body.wd, filterAdult: body.filterAdult, sources: remaining }),
  });
  const events: SourceEvent[] = [];
  let done: DoneEvent | null = null;
  if (!res.ok || !res.body) return { events, done };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { value, done: streamDone } = await reader.read();
    if (value) {
      buf += decoder.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.type === 'source') events.push(ev);
          else if (ev.type === 'done') done = ev;
        } catch { /* 协议漂移时忽略该行 */ }
      }
    }
    if (streamDone) break;
  }
  return { events, done };
}

/** 把一次 source 事件同时记入本 colo 与全局评分 */
function recordBoth(
  local: StatsMap, global: StatsMap, ev: SourceEvent, now: number, keyToUrl: Map<string, string>
): void {
  const key = keyToUrl.get(String(ev.sourceKey || '')) || ev.sourceKey;
  recordOutcome(local, ev, now, key);
  recordOutcome(global, ev, now, key);
}

/** 流式包装：实时转发 source 事件，在 done 处决定是否补搜，并收集统计 */
function wrapStreamResponse(
  res: Response,
  opts: {
    request: Request;
    env: any;
    isInner: boolean;
    ctx: any;
    body: SearchBody;
    remaining: SearchSource[];
    followLimit: number;
    localStats: StatsMap;
    globalStats: StatsMap;
    colo: string;
    kv: any;
    selectedHeader: string;
    keyToUrl: Map<string, string>;
    cacheKey: Request | null;
    cacheTtl: number;
  }
): Response {
  const { request, env, ctx, body, remaining, localStats, globalStats, colo, kv, selectedHeader, keyToUrl, cacheKey, cacheTtl } = opts;
  // 内层自调用不写 KV，避免只含补搜批次的统计覆盖外层累计结果
  const persistStats = opts.isInner !== true;
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buf = '';
  let firstDone: DoneEvent | null = null;
  const seenSourceEvents: SourceEvent[] = [];
  const outLines: string[] = [];
  let finished = false;

  /** 返回 Promise 以便 ctx.waitUntil 真正等待 KV 写完成（fire-and-forget 会被 isolate 终止） */
  const saveStatsAll = (): Promise<void> => {
    if (!persistStats) return Promise.resolve();
    return Promise.all([
      saveStats(kv, `stats:${colo}`, localStats),
      saveStats(kv, 'stats:global', globalStats),
    ]).then(() => undefined);
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) { controller.close(); return; }
      while (true) {
        const { value, done } = await reader.read();
        if (value) {
          buf += decoder.decode(value, { stream: true });
          let i: number;
          let emitted = false;
          while ((i = buf.indexOf('\n')) >= 0) {
            const raw = buf.slice(0, i + 1);
            buf = buf.slice(i + 1);
            const line = raw.trim();
            if (!line) continue;
            let ev: any = null;
            try { ev = JSON.parse(line); } catch { /* 透传非 JSON 行 */ }
            if (ev && ev.type === 'source') {
              seenSourceEvents.push(ev);
              recordBoth(localStats, globalStats, ev, Date.now(), keyToUrl);
              outLines.push(raw);
              controller.enqueue(encoder.encode(raw));
              emitted = true;
            } else if (ev && ev.type === 'done') {
              firstDone = ev as DoneEvent;
              // 暂不发出，等补搜决策后发最终 done
            } else {
              outLines.push(raw);
              controller.enqueue(encoder.encode(raw));
              emitted = true;
            }
          }
          if (emitted) return;
        }
        if (done) {
          finished = true;
          try {
            const selfOrigin = opts.env.SELF_ORIGIN || 'https://m88play.cv';
            const minResults = clampNum(opts.env.MIN_RESULTS_FOR_FOLLOWUP, 10, 0, 100);
            const followBatch = remaining.slice(0, opts.followLimit);
            const needFollowUp = followBatch.length > 0 && (firstDone?.list?.length || 0) < minResults;
            if (needFollowUp) {
              const follow = await runFollowUp(selfOrigin, request, body, followBatch);
              for (const ev of follow.events) {
                recordBoth(localStats, globalStats, ev, Date.now(), keyToUrl);
                const line = JSON.stringify(ev) + '\n';
                outLines.push(line);
                controller.enqueue(encoder.encode(line));
              }
              const finalDone = mergeDone(firstDone, follow.done);
              const line = JSON.stringify(finalDone) + '\n';
              outLines.push(line);
              controller.enqueue(encoder.encode(line));
            } else if (firstDone) {
              const line = JSON.stringify(firstDone) + '\n';
              outLines.push(line);
              controller.enqueue(encoder.encode(line));
            } else {
              // 上游协议没发 done：补一个空 done，避免前端一直等
              const line = JSON.stringify({ type: 'done', list: [], failures: [] }) + '\n';
              outLines.push(line);
              controller.enqueue(encoder.encode(line));
            }
          } catch {
            // 补搜失败时至少把首轮结果交出去
            if (firstDone) {
              const line = JSON.stringify(firstDone) + '\n';
              outLines.push(line);
              controller.enqueue(encoder.encode(line));
            }
          } finally {
            if (outLines.length && outLines[outLines.length - 1].includes('"type":"done"')) {
              writeSearchCache(cacheKey, ctx, outLines.join(''), 'application/x-ndjson; charset=utf-8', selectedHeader, cacheTtl);
            }
            ctx.waitUntil(saveStatsAll());
            controller.close();
          }
          return;
        }
      }
    },
    cancel() {
      finished = true;
      reader.cancel().catch(() => {});
      ctx.waitUntil(saveStatsAll());
    },
  });

  const headers = new Headers(res.headers);
  headers.set('X-Ltv-Selected', selectedHeader);
  return new Response(stream, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/** 非流式 JSON 包装：结果不足时补搜一次并合并 */
async function wrapJsonResponse(
  res: Response,
  opts: {
    request: Request;
    env: any;
    isInner: boolean;
    ctx: any;
    body: SearchBody;
    remaining: SearchSource[];
    followLimit: number;
    localStats: StatsMap;
    globalStats: StatsMap;
    colo: string;
    kv: any;
    selectedHeader: string;
    keyToUrl: Map<string, string>;
    cacheKey: Request | null;
    cacheTtl: number;
  }
): Promise<Response> {
  const { request, env, ctx, body, remaining, localStats, globalStats, colo, kv, selectedHeader, keyToUrl, cacheKey, cacheTtl } = opts;
  let payload: any;
  try { payload = await res.json(); } catch { return withHeader(res, 'X-Ltv-Selected', selectedHeader); }
  const minResults = clampNum(env.MIN_RESULTS_FOR_FOLLOWUP, 10, 0, 100);
  const followBatch = remaining.slice(0, opts.followLimit);
  if (followBatch.length > 0 && Array.isArray(payload?.list) && payload.list.length < minResults) {
    try {
      const follow = await runFollowUp(env.SELF_ORIGIN || 'https://m88play.cv', request, body, followBatch);
      for (const ev of follow.events) recordBoth(localStats, globalStats, ev, Date.now(), keyToUrl);
      const merged = mergeDone({ type: 'done', list: payload.list, failures: payload.failures }, follow.done);
      payload = { list: merged.list, failures: merged.failures };
    } catch { /* 补搜失败保留首轮结果 */ }
  }
  const text = JSON.stringify(payload);
  if (opts.isInner !== true) {
    ctx.waitUntil(Promise.all([
      saveStats(kv, `stats:${colo}`, localStats),
      saveStats(kv, 'stats:global', globalStats),
    ]).then(() => undefined));
    writeSearchCache(cacheKey, ctx, text, 'application/json; charset=utf-8', selectedHeader, cacheTtl);
  }
  return new Response(text, {
    status: res.status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Ltv-Selected': selectedHeader },
  });
}

export default {
  async fetch(request: Request, env: any, ctx: any): Promise<Response> {
    const started = Date.now();
    const url = new URL(request.url);
    const isSearch = request.method === 'POST' && url.pathname === '/api/search';
    const isInner = request.headers.get('X-Ltv-Batch') === '1';
    const isAuthOrAdmin = url.pathname === '/api/auth'
      || url.pathname === '/_ltv/sources'
      || url.pathname === '/_ltv/stats';

    // 限流前置：覆盖管理/登录端点，防密码暴力尝试；内部补搜请求豁免
    if (!isInner && (isSearch || isAuthOrAdmin)) {
      const limited = await rateLimit(request, env, isAuthOrAdmin ? 'auth' : 'search');
      if (limited) return finish(limited, started);
    }

    // 自有管理端点（受上游 cookie 鉴权保护）
    if (url.pathname === '/_ltv/sources' && ['GET', 'POST'].includes(request.method)) {
      return finish(await handleAdminSources(request, env, ctx), started);
    }
    if (url.pathname === '/_ltv/stats' && request.method === 'GET') {
      return finish(await handleStatsView(request, env, ctx), started);
    }

    // 动态源表覆盖 /api/status 的 defaultSources
    if (request.method === 'GET' && url.pathname === '/api/status') {
      const res = await openNextWorker.fetch(request, env, ctx);
      if (!res.ok) return finish(res, started);
      const active = await getActiveSources(request, env, ctx);
      if (active.mode !== 'kv') return finish(res, started);
      try {
        const j = await res.json();
        j.defaultSources = active.sources;
        const h = new Headers(res.headers);
        h.delete('content-length');
        h.set('X-Ltv-Source-Mode', 'kv');
        return finish(new Response(JSON.stringify(j), { status: res.status, headers: h }), started);
      } catch {
        return finish(res, started);
      }
    }

    if (!isSearch) return finish(await openNextWorker.fetch(request, env, ctx), started);

    // 解析 body；格式不匹配则原样透传（兼容上游协议变更）
    const rawBody = await request.text();
    let body: SearchBody;
    try {
      body = JSON.parse(rawBody) as SearchBody;
    } catch {
      return finish(await openNextWorker.fetch(rebuildRequest(request, rawBody), env, ctx), started);
    }
    const sources = body?.sources;
    if (!Array.isArray(sources) || sources.length === 0) {
      return finish(await openNextWorker.fetch(rebuildRequest(request, rawBody), env, ctx), started);
    }

    const isStream = url.searchParams.get('stream') === '1';
    const cacheKey = !isInner ? searchCacheKey(body, isStream) : null;
    const cacheTtl = clampNum(env.SEARCH_CACHE_TTL, 180, 30, 600);
    // 命中缓存仍需校验登录，防止未登录请求绕过上游鉴权
    if (cacheKey) {
      try {
        const cached = await (globalThis as any).caches?.default?.match(cacheKey);
        if (cached && cached.ok && (await isAuthorized(request, env, ctx))) {
          const h = new Headers(cached.headers);
          h.set('X-Ltv-Cache', 'HIT');
          return finish(new Response(cached.body, { status: cached.status, headers: h }), started);
        }
      } catch { /* 缓存异常回退实时搜索 */ }
    }

    const colo = (request as any).cf?.colo || 'default';
    const kv = env.SOURCE_STATS;
    const localStats: StatsMap = isInner ? {} : await getStatsSafe(kv, `stats:${colo}`);
    const globalStats: StatsMap = isInner ? {} : await getStatsSafe(kv, 'stats:global');

    const keyToUrl = new Map(sources.map((s) => [String(s.key || ''), String(s.url || s.key || '')]));
    const limit = clampNum(env.SEARCH_BATCH_SIZE, 38, 10, 45);
    let selected = sources;
    let remaining: SearchSource[] = [];
    if (!isInner) {
      selected = rankSources(sources, blendStats(globalStats, localStats), Date.now(), limit);
      const pickedKeys = new Set(selected.map(statKey));
      remaining = sources.filter((s) => !pickedKeys.has(statKey(s)));
    }
    const selectedHeader = `${selected.length}/${sources.length}`;

    const innerReq = rebuildRequest(request, JSON.stringify({ ...body, sources: selected }));
    const res = await openNextWorker.fetch(innerReq, env, ctx);

    // 401/400 等错误响应直接透传，只带一个调试头
    if (!res.ok || !res.body) return finish(withHeader(res, 'X-Ltv-Selected', selectedHeader), started);

    const shared = {
      request,
      env,
      isInner,
      ctx, body, remaining, followLimit: limit, localStats, globalStats, colo, kv, selectedHeader, keyToUrl,
      cacheKey, cacheTtl,
    };
    if (isStream) {
      return finish(wrapStreamResponse(res, shared), started);
    }
    return finish(await wrapJsonResponse(res, shared), started);
  },
};
