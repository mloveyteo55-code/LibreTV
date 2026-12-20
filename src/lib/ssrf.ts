import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * 出网请求 SSRF 防护（Cloudflare Workers / Node 双运行时版）。
 *
 * 与原版（Node + undici Agent 连接级 DNS 校验）的差异：
 * - 移除了 node:net / node:dns / undici 的硬依赖，改用纯 JS CIDR 判断，
 *   否则 Workers 打包 / 运行会直接失败（Workers 没有 net/dns socket 能力）。
 * - Node 运行时仍走 node:dns 解析后校验解析结果；Workers 运行时只做 URL 字面量
 *   校验，主机名解析到内网的请求由 Cloudflare 出网层直接拦截，不再额外发 DoH
 *   查询（也避免占用 Workers 免费版每次调用 50 个子请求的额度）。
 * - 连接级 DNS Rebinding 防护（undici Agent）在 Workers 上不可用；
 *   每次请求前仍执行应用层校验，重定向逐跳校验逻辑保持不变。
 */

/** 去掉 URL.hostname 对 IPv6 附加的方括号（"[::1]" → "::1"） */
function stripBrackets(host: string): string {
  return host.trim().replace(/^\[+|\]+$/g, '');
}

function isWorkersRuntime(): boolean {
  return (
    typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair !== 'undefined' ||
    (typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers')
  );
}

const IS_WORKERS = isWorkersRuntime();

/**
 * IPv4-mapped / IPv4-compatible IPv6 还原为点分十进制，命中不到时返回 null。
 * "::ffff:192.168.1.100" 与 "::ffff:c0a8:164" 都会归一化成 "192.168.1.100"，
 * 否则这类地址会绕过下面的私网规则被当成公网放行。
 */
function toIPv4(ip: string): string | null {
  const v = ip.replace(/^0:0:0:0:0:/i, '::'); // 全写形式
  const dotted = /^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(v);
  if (dotted) return dotted[1];
  const hex = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(v);
  if (!hex) return null;
  const n = (((parseInt(hex[1], 16) << 16) | parseInt(hex[2], 16)) >>> 0);
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function ipv4ToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim());
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (parts.some((n) => n > 255)) return null;
  return (((parts[0] << 24) >>> 0) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function ipv6ToBigInt(raw: string): bigint | null {
  let ip = stripBrackets(raw.trim()).toLowerCase();
  const v4 = ip.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4) {
    const n = ipv4ToInt(v4[1]);
    if (n === null) return null;
    ip = ip.slice(0, -v4[1].length) + ((n >>> 16) & 0xffff).toString(16) + ':' + (n & 0xffff).toString(16);
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups: string[];
  if (halves.length === 2) {
    const zeros = 8 - head.length - tail.length;
    if (zeros < 0) return null;
    groups = [...head, ...Array(zeros).fill('0'), ...tail];
  } else {
    groups = head;
    if (groups.length !== 8) return null;
  }
  let value = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    value = (value << 16n) | BigInt(parseInt(g, 16));
  }
  return value;
}

/** 与原 node:net BlockList 一致的私网 / 保留网段（IPv4） */
const BLOCKED_V4: Array<[number, number]> = (
  [
    ['0.0.0.0', 8],       // 当前网络
    ['10.0.0.0', 8],      // 私有
    ['100.64.0.0', 10],   // CGNAT（100.64–100.127）
    ['127.0.0.0', 8],     // 回环
    ['169.254.0.0', 16],  // 链路本地 / 云元数据
    ['172.16.0.0', 12],   // 私有
    ['192.0.0.0', 24],    // IETF 协议分配
    ['192.168.0.0', 16],  // 私有
    ['198.18.0.0', 15],   // 基准测试
    ['224.0.0.0', 4],     // 组播
    ['240.0.0.0', 4],     // 保留（含 255.255.255.255）
  ] as const
).map(([base, prefix]) => [ipv4ToInt(base) as number, prefix]);

function isBlockedV4(ip: string): boolean {
  const value = ipv4ToInt(ip);
  if (value === null) return false;
  return BLOCKED_V4.some(([base, prefix]) => {
    if (prefix === 0) return true;
    const mask = prefix === 32 ? 0xffffffff : (~0 << (32 - prefix)) >>> 0;
    return ((value & mask) >>> 0) === ((base & mask) >>> 0);
  });
}

function isBlockedIPv6(raw: string): boolean {
  const normalized = stripBrackets(raw);
  const mapped = toIPv4(normalized);
  if (mapped) return isBlockedV4(mapped);
  const v = ipv6ToBigInt(normalized);
  if (v === null) return false;
  if (v === 0n) return true;                       // ::
  if (v === 1n) return true;                       // ::1
  const top = v >> 120n;                           // 首个字节
  if (top === 0xffn) return true;                  // ff00::/8 组播
  const top7 = v >> 121n;
  if (top7 === 0x7en) return true;                 // fc00::/7 唯一本地地址
  const top10 = v >> 118n;
  if (top10 === 0x3fan) return true;               // fe80::/10 链路本地
  return false;
}

function isBlockedIP(ip: string): boolean {
  const clean = stripBrackets(ip);
  if (clean.includes(':')) return isBlockedIPv6(clean);
  return isBlockedV4(clean);
}

/** 判断 IP 是否为私有/回环/链路本地/保留地址（SSRF 防护） */
export function isPrivateIP(ip: string): boolean {
  return isBlockedIP(ip);
}

const BLOCKED_HOSTNAMES = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1']);

/** URL 字面量校验：协议白名单 + 主机名/字面量 IP 黑名单 */
export function isValidProxyUrl(urlString: string): boolean {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = stripBrackets(parsed.hostname); // "[::1]" 也要能被黑名单命中
    if (BLOCKED_HOSTNAMES.has(host.toLowerCase())) return false;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
      if (isPrivateIP(host)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** DNS 解析后校验目标主机名是否解析到内网/保留地址 */
export async function isBlockedByDNS(urlString: string): Promise<boolean> {
  try {
    const hostname = stripBrackets(new URL(urlString).hostname);
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':')) {
      return isPrivateIP(hostname);
    }
    // Workers 无 DNS socket 能力，且每次搜索要访问几十个源，不再额外发 DoH 请求；
    // 域名解析到内网的情况由 Cloudflare 出网层拦截。
    if (IS_WORKERS) return false;
    const dns = await import('node:dns/promises');
    const result = await dns.lookup(hostname, { all: true });
    return result.some((r) => isPrivateIP(r.address));
  } catch {
    return false; // 解析失败不阻断，交给后续请求处理
  }
}

export type UpstreamVerdict = { ok: true } | { ok: false; reason: string };

/**
 * 出网请求的统一校验入口：字面量校验 + DNS 解析校验（Node）。
 *
 * 任何由用户输入驱动的服务端请求（采集站搜索/详情、代理转发）都必须先过这一关，
 * 否则服务器会变成内网探测跳板。
 */
export async function checkUpstreamAllowed(urlString: string): Promise<UpstreamVerdict> {
  if (!isValidProxyUrl(urlString)) {
    return { ok: false, reason: '目标地址不在允许范围内（仅支持公网 http/https）' };
  }
  if (await isBlockedByDNS(urlString)) {
    return { ok: false, reason: '目标地址解析到私有/保留网络' };
  }
  return { ok: true };
}

/** 直播场景是否放行内网地址（自建 IPTV）；由部署者显式开启 */
export function allowLivePrivate(): boolean {
  return process.env.LIVE_ALLOW_PRIVATE === '1';
}

/**
 * 直播地址专用校验：协议必须 http(s)，默认仍拒绝内网，但部署者可用
 * LIVE_ALLOW_PRIVATE=1 显式放行（自建 IPTV 常位于内网）。
 */
export async function checkLiveUrlAllowed(urlString: string): Promise<UpstreamVerdict> {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, reason: '直播地址仅支持 http/https 协议' };
    }
  } catch {
    return { ok: false, reason: '无效的直播地址' };
  }
  if (allowLivePrivate()) return { ok: true };
  return checkUpstreamAllowed(urlString);
}

export interface SSRFProtectionContext {
  active: boolean;
  allowPrivate?: boolean;
}

const ssrfStorage = new AsyncLocalStorage<SSRFProtectionContext>();

/** Node 兼容占位：Workers 上不提供连接级 Agent（见文件头说明） */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createSSRFAgent(_options: { allowPrivate?: boolean } = {}): any {
  return undefined;
}

/**
 * 读取部署者显式配置的出网代理地址；未配置返回 null。
 * Workers 运行时没有 TCP 代理能力，直接返回 null。
 */
export function getUpstreamProxyUrl(): string | null {
  if (IS_WORKERS) return null;
  const raw =
    process.env.HTTPS_PROXY ??
    process.env.https_proxy ??
    process.env.HTTP_PROXY ??
    process.env.http_proxy;
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return parsed.href;
}

/** 目标主机是否命中 NO_PROXY / no_proxy（命中则直连，不走代理） */
export function isNoProxyHost(hostname: string): boolean {
  const raw = process.env.NO_PROXY ?? process.env.no_proxy;
  if (!raw) return false;
  const host = stripBrackets(hostname).toLowerCase();
  for (const entry of raw.split(/[,\s]+/)) {
    const item = entry.trim().toLowerCase();
    if (!item) continue;
    if (item === '*') return true;
    const bare = item.startsWith('.') ? item.slice(1) : item;
    if (host === bare || host.endsWith(`.${bare}`)) return true;
  }
  return false;
}

/** 从 fetch 入参里取出目标 URL（string / URL / Request 三种形态） */
function requestTargetUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return (input as Request).url ?? '';
}

/**
 * 出网 dispatcher：Workers 上没有连接级 Agent；仅保留导出以兼容调用方。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createUpstreamDispatcher(_options: { allowPrivate?: boolean; url?: string } = {}): any {
  return undefined;
}

const GLOBAL_FETCH_WRAPPED = Symbol.for('libretv.ssrf.fetch.wrapped');
const nativeFetch = globalThis.fetch.bind(globalThis);

/**
 * 安装安全的 fetch SSRF 防护包装器。
 * 仅在 runWithSSRFProtection 激活的作用域内生效：请求前重新做 URL 字面量校验
 * （Node 下再补一次 DNS 校验），不依赖 undici Agent，Workers / Node 通用。
 */
export function installFetchSSRFProtection(): void {
  const g = globalThis as unknown as Record<symbol, boolean>;
  if (g[GLOBAL_FETCH_WRAPPED]) return;
  g[GLOBAL_FETCH_WRAPPED] = true;

  globalThis.fetch = async function ssrfProtectedFetch(
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> {
    const ctx = ssrfStorage.getStore();
    if (!ctx || !ctx.active) {
      return nativeFetch(input, init);
    }
    const url = requestTargetUrl(input);
    if (url && !ctx.allowPrivate) {
      if (!isValidProxyUrl(url)) {
        throw new Error('连接目标被拒绝: 目标地址不在允许范围内（仅支持公网 http/https）');
      }
      if (await isBlockedByDNS(url)) {
        throw new Error('连接目标被拒绝: 目标地址解析到私有/保留网络');
      }
    }
    return nativeFetch(input, init);
  };
}

// 兼容别名
export const installConnectionSSRFProtection = installFetchSSRFProtection;

// 模块加载时自动安装防护
installFetchSSRFProtection();

/**
 * 在受连接级 SSRF / DNS Rebinding 防护的作用域中执行异步请求
 */
export function runWithSSRFProtection<T>(
  options: { allowPrivate?: boolean } = {},
  fn: () => Promise<T>
): Promise<T> {
  return ssrfStorage.run({ active: true, allowPrivate: options.allowPrivate }, fn);
}
