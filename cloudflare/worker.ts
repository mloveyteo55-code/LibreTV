/**
 * Cloudflare Workers 入口包装器（本项目自有文件，上游 LibreTV 不会触及）。
 *
 * 职责：
 * 1. 按 request.cf.colo（用户实际命中的 CF 边缘节点）从 KV 读取各源健康/延迟评分，
 *    排序后只把 top K（默认 38，留 12 次余量给重定向）交给 OpenNext handler，
 *    从根上避免触碰免费版 50 外部子请求上限。
 * 2. tee /api/search?stream=1 的 NDJSON 响应，收集每个源的 {ok, ms, hits}，
 *    在 ctx.waitUntil 里写回 KV（1 读 1 写，不占外部 50 子请求预算）。
 * 3. 首轮结果偏少且还有未搜源时，自调用一次 /api/search（新 invocation 新预算）补搜，
 *    合并 source / done 事件后一次性回给浏览器。全程不改上游任何源码。
 *
 * 容错：请求/响应协议不匹配时原样透传，不让上游更新把站点打挂。
 */
// @ts-nocheck: 引用 OpenNext 构建期生成的 .open-next/worker.js，Next 类型检查阶段尚不存在
import openNextWorker from '../.open-next/worker.js';
import { STATS_TTL, statKey, recordOutcome, pruneStats, rankSources, mergeDone, clampNum } from './source-rank';
import type { StatsMap, SearchSource, SearchBody, SourceEvent, DoneEvent } from './source-rank';
export {
  DOQueueHandler,
  DOShardedTagCache,
  BucketCachePurge,
} from '../.open-next/worker.js';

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

/** 重建 Request：读过的 body 不能再交给 OpenNext handler，且要清掉旧 content-length */
function rebuildRequest(request: Request, body: string): Request {
  const headers = new Headers(request.headers);
  headers.delete('content-length');
  return new Request(request, { body, headers });
}

function withHeader(res: Response, name: string, value: string): Response {
  const headers = new Headers(res.headers);
  headers.set(name, value);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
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
    stats: StatsMap;
    colo: string;
    kv: any;
    selectedHeader: string;
  }
): Response {
  const { request, env, ctx, body, remaining, stats, colo, kv, selectedHeader } = opts;
  // 内层自调用不写 KV，避免只含补搜批次的统计覆盖外层累计结果
  const persistStats = opts.isInner !== true;
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buf = '';
  let firstDone: DoneEvent | null = null;
  const seenSourceEvents: SourceEvent[] = [];
  let finished = false;

  /** 返回 Promise 以便 ctx.waitUntil 真正等待 KV 写完成（fire-and-forget 会被 isolate 终止） */
  const saveStats = (): Promise<void> => {
    if (!persistStats) return Promise.resolve();
    try {
      return Promise.resolve(kv?.put(`stats:${colo}`, JSON.stringify(pruneStats(stats)), { expirationTtl: STATS_TTL }))
        .then(() => undefined)
        .catch(() => undefined);
    } catch { return Promise.resolve(); }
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
              recordOutcome(stats, ev, Date.now());
              controller.enqueue(encoder.encode(raw));
              emitted = true;
            } else if (ev && ev.type === 'done') {
              firstDone = ev as DoneEvent;
              // 暂不发出，等补搜决策后发最终 done
            } else {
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
                recordOutcome(stats, ev, Date.now());
                controller.enqueue(encoder.encode(JSON.stringify(ev) + '\n'));
              }
              const finalDone = mergeDone(firstDone, follow.done);
              controller.enqueue(encoder.encode(JSON.stringify(finalDone) + '\n'));
            } else if (firstDone) {
              controller.enqueue(encoder.encode(JSON.stringify(firstDone) + '\n'));
            } else {
              // 上游协议没发 done：补一个空 done，避免前端一直等
              controller.enqueue(encoder.encode(JSON.stringify({ type: 'done', list: [], failures: [] }) + '\n'));
            }
          } catch {
            // 补搜失败时至少把首轮结果交出去
            if (firstDone) controller.enqueue(encoder.encode(JSON.stringify(firstDone) + '\n'));
          } finally {
            ctx.waitUntil(saveStats());
            controller.close();
          }
          return;
        }
      }
    },
    cancel() {
      finished = true;
      reader.cancel().catch(() => {});
      ctx.waitUntil(saveStats());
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
    stats: StatsMap;
    colo: string;
    kv: any;
    selectedHeader: string;
  }
): Promise<Response> {
  const { request, env, ctx, body, remaining, stats, colo, kv, selectedHeader } = opts;
  let payload: any;
  try { payload = await res.json(); } catch { return withHeader(res, 'X-Ltv-Selected', selectedHeader); }
  const minResults = clampNum(env.MIN_RESULTS_FOR_FOLLOWUP, 10, 0, 100);
  const followBatch = remaining.slice(0, opts.followLimit);
  if (followBatch.length > 0 && Array.isArray(payload?.list) && payload.list.length < minResults) {
    try {
      const follow = await runFollowUp(env.SELF_ORIGIN || 'https://m88play.cv', request, body, followBatch);
      for (const ev of follow.events) recordOutcome(stats, ev, Date.now());
      const merged = mergeDone({ type: 'done', list: payload.list, failures: payload.failures }, follow.done);
      payload = { list: merged.list, failures: merged.failures };
    } catch { /* 补搜失败保留首轮结果 */ }
  }
  if (opts.isInner !== true) {
    ctx.waitUntil(
      Promise.resolve(kv?.put(`stats:${colo}`, JSON.stringify(pruneStats(stats)), { expirationTtl: STATS_TTL }))
        .then(() => undefined)
        .catch(() => undefined)
    );
  }
  return new Response(JSON.stringify(payload), {
    status: res.status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Ltv-Selected': selectedHeader },
  });
}

export default {
  async fetch(request: Request, env: any, ctx: any): Promise<Response> {
    const url = new URL(request.url);
    const isSearch = request.method === 'POST' && url.pathname === '/api/search';
    const isInner = request.headers.get('X-Ltv-Batch') === '1';

    if (!isSearch) return openNextWorker.fetch(request, env, ctx);

    // 解析 body；格式不匹配则原样透传（兼容上游协议变更）
    const rawBody = await request.text();
    let body: SearchBody;
    try {
      body = JSON.parse(rawBody) as SearchBody;
    } catch {
      return openNextWorker.fetch(rebuildRequest(request, rawBody), env, ctx);
    }
    const sources = body?.sources;
    if (!Array.isArray(sources) || sources.length === 0) {
      return openNextWorker.fetch(rebuildRequest(request, rawBody), env, ctx);
    }

    const colo = (request as any).cf?.colo || 'default';
    const kv = env.SOURCE_STATS;
    const stats: StatsMap = isInner ? {} : await (async () => {
      try {
        const raw = await kv?.get(`stats:${colo}`);
        return raw ? JSON.parse(raw) as StatsMap : {};
      } catch { return {}; }
    })();

    const limit = clampNum(env.SEARCH_BATCH_SIZE, 38, 10, 45);
    let selected = sources;
    let remaining: SearchSource[] = [];
    if (!isInner) {
      selected = rankSources(sources, stats, Date.now(), limit);
      const pickedKeys = new Set(selected.map(statKey));
      remaining = sources.filter((s) => !pickedKeys.has(statKey(s)));
    }
    const selectedHeader = `${selected.length}/${sources.length}`;

    const innerReq = rebuildRequest(request, JSON.stringify({ ...body, sources: selected }));
    const res = await openNextWorker.fetch(innerReq, env, ctx);

    // 401/400 等错误响应直接透传，只带一个调试头
    if (!res.ok || !res.body) return withHeader(res, 'X-Ltv-Selected', selectedHeader);

    const shared = {
      request,
      env,
      isInner,
      ctx, body, remaining, followLimit: limit, stats, colo, kv, selectedHeader,
    };
    if (url.searchParams.get('stream') === '1') {
      return wrapStreamResponse(res, shared);
    }
    return wrapJsonResponse(res, shared);
  },
};
