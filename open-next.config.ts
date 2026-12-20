import type { OpenNextConfig } from '@opennextjs/cloudflare';

// Cloudflare Workers 适配配置（OpenNext）。
// 与 MoonTVPlus 的部署结构保持一致：node runtime 的 API 路由经 cloudflare-node
// 包装进入 Worker；本项目不使用 ISR / 增量缓存，缓存与队列全部用 dummy。
const config: OpenNextConfig = {
  default: {
    override: {
      wrapper: 'cloudflare-node',
      converter: 'edge',
      proxyExternalRequest: 'fetch',
      incrementalCache: 'dummy',
      tagCache: 'dummy',
      queue: 'dummy',
    },
  },
  edgeExternals: [
    'node:crypto',
    'node:async_hooks',
    'node:buffer',
    'node:stream',
    'node:util',
    'node:events',
    'node:path',
    'node:url',
    'node:fs',
    'node:http',
    'node:https',
    'node:net',
    'node:tls',
    'node:dns',
    'node:os',
    'node:zlib',
    'node:vm',
    'node:child_process',
    'node:string_decoder',
    'node:tty',
    'node:assert',
    'node:punycode',
    'node:timers',
    'node:worker_threads',
  ],
  middleware: {
    external: true,
    override: {
      wrapper: 'cloudflare-edge',
      converter: 'edge',
      proxyExternalRequest: 'fetch',
      incrementalCache: 'dummy',
      tagCache: 'dummy',
      queue: 'dummy',
    },
  },
};

export default config;
