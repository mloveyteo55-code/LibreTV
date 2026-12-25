/** 源健康评分与统计（纯逻辑，便于单测；本项目自有文件） */
export const STATS_TTL = 60 * 60 * 24 * 30;
export const FAIL_COOLDOWN_MS = 2 * 60 * 60 * 1000;
export const FAIL_COOLDOWN_THRESHOLD = 3;
const EXPLORE_STALE_MS = 6 * 60 * 60 * 1000;

export interface SourceStat {
  n: number;
  ok: number;
  emaMs: number;
  emaHits: number;
  lastSeen: number;
  /** 连续失败次数，成功即清零 */
  fails?: number;
  /** 冷却截止时间戳（连续失败达到阈值后设置） */
  cooldownUntil?: number;
}
export type StatsMap = Record<string, SourceStat>;

export interface SearchSource {
  key?: string;
  url: string;
  name?: string;
}
export interface SearchBody {
  wd?: string;
  sources?: SearchSource[];
  filterAdult?: boolean;
}
export interface SourceEvent {
  type: 'source';
  sourceKey?: string;
  ok?: boolean;
  ms?: number;
  list?: unknown[];
}
export interface DoneEvent {
  type: 'done';
  list?: Array<{ sourceKey?: string; vodId?: string | number; name?: string }>;
  failures?: unknown[];
}

export function clampNum(v: unknown, fallback: number, min: number, max: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

/** 评分键用 URL：上游 env_N 按数组下标生成，动态源表顺序变化会导致 key 错位 */
export function statKey(s: SearchSource): string {
  return String(s.url || s.key || '');
}

export function isCoolingDown(st: SourceStat | undefined, now: number): boolean {
  return !!(st && st.cooldownUntil && now < st.cooldownUntil);
}

export function isExplorable(st: SourceStat | undefined, now: number): boolean {
  if (isCoolingDown(st, now)) return false;
  return !st || st.n < 3 || now - st.lastSeen > EXPLORE_STALE_MS;
}

/** 评分：成功率 45% + 命中率 25% + 速度 20% + 探索/冷启动 10%~ */
export function scoreSource(s: SearchSource, stats: StatsMap, now: number, idx: number, offset: number): number {
  const st = stats[statKey(s)];
  if (isCoolingDown(st, now)) return -1;
  const success = st && st.n ? st.ok / st.n : 0.6;
  const hits = st && st.n ? Math.min(1, st.emaHits / 3) : 0.4;
  const speed = st && st.emaMs > 0 ? Math.exp(-st.emaMs / 3000) : 0.5;
  const explore = isExplorable(st, now) ? 0.25 : 0;
  const rotate = (((idx + offset) % 97) / 97) * 0.01; // 无数据时的轮转偏置
  return 0.45 * success + 0.25 * hits + 0.20 * speed + 0.10 * explore + rotate;
}

export function rankSources(sources: SearchSource[], stats: StatsMap, now: number, limit: number): SearchSource[] {
  const offset = Math.floor(now / 1000) % 97;
  const ranked = sources
    .map((s, idx) => ({ s, score: scoreSource(s, stats, now, idx, offset) }))
    .sort((a, b) => b.score - a.score)
    .map((x) => x.s);

  const picked = ranked.slice(0, limit);
  // 至少保留 2 个探索名额（未测/久未测/冷却期满），避免新源或恢复的源被永久埋没
  const exploreCount = picked.filter((s) => isExplorable(stats[statKey(s)], now)).length;
  if (exploreCount < 2 && ranked.length > limit) {
    const extras = ranked.slice(limit).filter((s) => isExplorable(stats[statKey(s)], now)).slice(0, 2 - exploreCount);
    if (extras.length) {
      picked.splice(picked.length - extras.length, extras.length, ...extras);
    }
  }
  return picked;
}

export function recordOutcome(stats: StatsMap, ev: SourceEvent, now: number, keyOverride?: string): void {
  const key = keyOverride || ev.sourceKey;
  if (!key || typeof ev.ms !== 'number' || !Number.isFinite(ev.ms)) return;
  const hits = Array.isArray(ev.list) ? ev.list.length : 0;
  const prev = stats[key];
  const ok = ev.ok ? 1 : 0;
  const fails = ok ? 0 : (prev?.fails || 0) + 1;
  const cooldownUntil = fails >= FAIL_COOLDOWN_THRESHOLD
    ? now + FAIL_COOLDOWN_MS
    : (prev?.cooldownUntil && now >= prev.cooldownUntil ? 0 : prev?.cooldownUntil || 0);
  stats[key] = {
    n: (prev?.n || 0) + 1,
    ok: (prev?.ok || 0) + ok,
    emaMs: prev ? prev.emaMs * 0.7 + ev.ms * 0.3 : ev.ms,
    emaHits: prev ? prev.emaHits * 0.7 + hits * 0.3 : hits,
    lastSeen: now,
    fails,
    cooldownUntil: cooldownUntil || undefined,
  };
}

export function pruneStats(stats: StatsMap): StatsMap {
  const keys = Object.keys(stats);
  if (keys.length <= 200) return stats;
  return Object.fromEntries(
    keys
      .sort((a, b) => (stats[b].lastSeen || 0) - (stats[a].lastSeen || 0))
      .slice(0, 200)
      .map((k) => [k, stats[k]])
  );
}

/** 全局先验与本地 colo 评分融合：本地样本 <3 时按样本数加权混入全局，>=3 后完全以本地为准 */
export function blendStats(global: StatsMap, local: StatsMap): StatsMap {
  const out: StatsMap = { ...global };
  for (const [k, st] of Object.entries(local)) {
    const g = global[k];
    if ((st.n || 0) >= 3 || !g) {
      out[k] = st;
    } else {
      const gn = g.n || 0;
      const ln = st.n || 0;
      const total = gn + ln;
      out[k] = {
        n: total,
        ok: (g.ok || 0) + (st.ok || 0),
        emaMs: total ? (g.emaMs * gn + st.emaMs * ln) / total : st.emaMs,
        emaHits: total ? (g.emaHits * gn + st.emaHits * ln) / total : st.emaHits,
        lastSeen: Math.max(g.lastSeen || 0, st.lastSeen || 0),
        fails: st.fails ?? g.fails,
        cooldownUntil: Math.max(g.cooldownUntil || 0, st.cooldownUntil || 0) || undefined,
      };
    }
  }
  return out;
}

/** 汇总多个 colo 的评分为全局先验（按样本数加权） */
export function aggregateStats(maps: StatsMap[]): StatsMap {
  const out: StatsMap = {};
  for (const m of maps) {
    for (const [k, st] of Object.entries(m)) {
      const prev = out[k];
      const n = st.n || 0;
      if (!prev) {
        out[k] = { ...st };
      } else {
        const pn = prev.n || 0;
        const total = pn + n;
        out[k] = {
          n: total,
          ok: (prev.ok || 0) + (st.ok || 0),
          emaMs: total ? (prev.emaMs * pn + st.emaMs * n) / total : st.emaMs,
          emaHits: total ? (prev.emaHits * pn + st.emaHits * n) / total : st.emaHits,
          lastSeen: Math.max(prev.lastSeen || 0, st.lastSeen || 0),
          fails: Math.max(prev.fails || 0, st.fails || 0),
          cooldownUntil: Math.max(prev.cooldownUntil || 0, st.cooldownUntil || 0) || undefined,
        };
      }
    }
  }
  return pruneStats(out);
}

export function mergeDone(a: DoneEvent | null, b: DoneEvent | null): DoneEvent {
  const seen = new Set<string>();
  const list = [...(a?.list || []), ...(b?.list || [])].filter((item) => {
    const k = `${item.sourceKey || ''}_${item.vodId ?? ''}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  list.sort((x, y) => String((x as { name?: string }).name || '').localeCompare(String((y as { name?: string }).name || ''), 'zh-Hans-CN'));
  return { type: 'done', list, failures: [...(a?.failures || []), ...(b?.failures || [])] };
}
