// Cloudflare Workers 构建占位：图片优化已关闭（images.unoptimized），
// 但 Next 服务端仍会尝试加载原生 sharp 模块，esbuild 无法打包其 .node 二进制。
// 构建 Cloudflare 产物时通过 webpack alias 把 sharp 指向本空模块。
const sharpStub = {};
export default sharpStub;
