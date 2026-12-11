/* ============================================================
   Node 端共用加载器（评测、命令行、MCP 服务）

   图谱与语料只有一个来源：agent.html 内嵌的 JSON——与线上页面完全相同，
   无需另行构建。框架代码取自 agent/src/（CI 先以 build_agent.py --check 确认两者一致）。
   ============================================================ */
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
export const AGENT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.dirname(AGENT_DIR);
export const PAGE = path.join(ROOT, 'agent.html');

export const SPKG = require('./src/kg-tools.js');
export const H = require('./src/harness.js');
export const PL = require('./src/planner.js');

let pageCache = null;
function page() {
  if (pageCache) return pageCache;
  if (!fs.existsSync(PAGE)) throw new Error('找不到 agent.html：请先运行 python3 tools/build_agent.py');
  pageCache = fs.readFileSync(PAGE, 'utf8');
  return pageCache;
}
function embedded(id) {
  const s = page();
  const open = `<script id="${id}" type="application/json">`;
  const a = s.indexOf(open);
  if (a < 0) throw new Error(`agent.html 中没有 #${id} 数据块`);
  const b = s.indexOf('</script>', a);
  return JSON.parse(s.slice(a + open.length, b));
}

/** 图谱与语料（含工具），约 0.3 s */
export function loadKG() { return SPKG.createKG(embedded('kg')); }
/** 评测集：直接读 agent/evals/cases.json（改了用例不必先重建页面；CI 以 build_agent.py --check 保证与页面内嵌的一致） */
export function loadSuite() { return JSON.parse(fs.readFileSync(path.join(AGENT_DIR, 'evals', 'cases.json'), 'utf8')); }
/** 页面 build 编号 */
export function buildId() { const m = /build ([0-9a-f]{12})/.exec(page()); return m ? m[1] : ''; }

/** 内置的 SDK 浏览器打包（与线上页面相同）。只读环境变量中的密钥，不读 ant auth login 的登录配置 */
export function loadVendoredSDK() {
  if (!globalThis.Anthropic) vm.runInThisContext(fs.readFileSync(path.join(AGENT_DIR, 'vendor', 'anthropic-sdk.min.js'), 'utf8'), { filename: 'anthropic-sdk.min.js' });
  return globalThis.Anthropic;
}

/** 本机若装有 @anthropic-ai/sdk（Node 版，支持 ant auth login 等完整凭据链）则优先用它，否则用内置打包 */
export async function loadSDK() {
  try {
    const mod = await import('@anthropic-ai/sdk');
    return { Anthropic: mod.default || mod.Anthropic, source: 'node' };
  } catch {
    return { Anthropic: loadVendoredSDK(), source: 'vendored' };
  }
}
