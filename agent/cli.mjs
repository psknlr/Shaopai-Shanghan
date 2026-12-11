#!/usr/bin/env node
/* ============================================================
   绍派伤寒 · 研学智能体 —— 命令行（零依赖，Node 18+）

   与网页同一套工具、证据账本、核验器与 Claude 循环；数据取自 agent.html 内嵌的图谱与语料。
   ============================================================ */
import readline from 'node:readline';
import fs from 'node:fs';
import { loadKG, loadSDK, H, PL, buildId } from './load.mjs';

const HELP = `绍派伤寒 · 研学智能体（命令行）

用法
  node agent/cli.mjs "俞根初是谁？"                     离线引擎作答（无需密钥，结果可复现）
  node agent/cli.mjs --claude "何廉臣的学术思想有哪些？"  由 Claude 自主检索、作答
  node agent/cli.mjs -i [--claude]                       交互式多轮（Ctrl-C 中止当前回答，再按一次退出）
  node agent/cli.mjs --tool kg_search '{"query":"俞根初"}'  直接调用一个工具
  node agent/cli.mjs --tools                              列出工具及参数

选项
  --model <id>       Claude 模型，默认 ${H.DEFAULTS.model}（可选 ${H.MODELS.map(m => m.id).join('、')}）
  --effort <级别>    思考强度 low / medium / high / xhigh / max，默认 ${H.DEFAULTS.effort}
  --evidence         答案后列出所引证据（关系原文、段落、工具结果）
  --json             输出完整结果 JSON（答案、核验、调用）
  --trace <文件>     写出完整轨迹（含发送给模型的全部消息，不含密钥）

Claude 的凭据
  本机装有 Node 版 @anthropic-ai/sdk 时，可直接使用 \`ant auth login\` 的登录配置；
  否则使用内置的 SDK 打包，读取环境变量 ANTHROPIC_API_KEY（或 ANTHROPIC_AUTH_TOKEN）。
  ANTHROPIC_BASE_URL 可指向兼容的自定义接口（此时不发送 beta 功能参数）。

本工具仅供学术研究与文献检索，不作为临床诊疗依据。`;

const argv = process.argv.slice(2);
const has = f => argv.includes(f);
const val = f => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };
const VALUED = new Set(['--model', '--effort', '--trace', '--tool']);
const positional = argv.filter((a, i) => !a.startsWith('-') && !VALUED.has(argv[i - 1]));
const tty = process.stdout.isTTY;
const c = (code, s) => tty ? `\x1b[${code}m${s}\x1b[0m` : s;
const dim = s => c(2, s);

if (has('-h') || has('--help') || (!argv.length)) { console.log(HELP); process.exit(0); }

const kg = loadKG();

/* ---------- 直接调用工具 ---------- */
if (has('--tools')) {
  for (const d of kg.toolDefs()) {
    const props = d.input_schema.properties, req = new Set(d.input_schema.required || []);
    console.log(c(1, d.name) + '\n  ' + d.description + '\n  参数：' + Object.entries(props).map(([k, v]) => `${k}${req.has(k) ? '*' : ''}（${v.description || v.type}）`).join('；') + '\n');
  }
  process.exit(0);
}
if (has('--tool')) {
  const name = val('--tool');
  let input = {};
  const rawIn = positional.find(a => a.trim().startsWith('{'));
  if (rawIn) { try { input = JSON.parse(rawIn); } catch (e) { console.error('参数不是合法 JSON：' + e.message); process.exit(2); } }
  const r = kg.run(name, input, { callNo: 1 });
  if (has('--json')) console.log(JSON.stringify({ ok: r.ok, text: r.text, data: r.data, evidence: r.evidence }, null, 2));
  else console.log(r.text);
  process.exit(r.ok ? 0 : 1);
}

/* ---------- 作答 ---------- */
const useClaude = has('--claude');
const S = H.createSession(kg, { meta: { surface: 'cli', build: buildId() } });
let agent, makeAgent, client = null, Anthropic = null;

const TOOL_ZH = { kg_search: '检索节点', kg_entity: '实体档案', kg_relations: '关系与证据', kg_path: '关联路径', kg_case_stats: '医案统计',
  kg_overview: '图谱总览', corpus_search: '原文检索', corpus_passage: '原文段落' };
const L = x => kg.label(x);
const brief = inp => !inp ? '' : ((inp.entity && L(inp.entity)) || inp.query || inp.passage_id || (inp.source && `${L(inp.source)} ⇢ ${L(inp.target)}`) ||
  (inp.filters && Object.values(inp.filters).join(' + ')) || inp.topic || '') + (inp.relation ? ' · ' + inp.relation : '') + (inp.group_by ? ' · ' + inp.group_by : '');

let streamed = false;
function onEvent(ev) {
  if (has('--json')) return;
  switch (ev.type) {
    case 'policy': console.error(dim(`  · 护栏：${ev.flags.join('、')}`)); break;
    case 'plan': console.error(dim(`  · 规划：${ev.plan.intent}${ev.plan.mentions.length ? ' · ' + ev.plan.mentions.join('、') : ''}`)); break;
    case 'thinking_start': if (useClaude) console.error(dim('  · 思考…')); break;
    case 'tool_result': console.error(dim(`  · T${ev.callNo} ${TOOL_ZH[ev.name] || ev.name} ${brief(ev.input)}${ev.ok ? '' : ' ✕ ' + ev.text.split('\n')[0].replace(/^T\d+ · \w+ · /, '')} (${ev.ms} ms)`)); break;
    case 'retry': console.error(dim('  · 工具参数无法解析，重新请求')); break;
    case 'repair': console.error(c(33, '  · 初稿未通过引用核验，自动修订…')); if (streamed) process.stdout.write('\n'); streamed = false; break;
    case 'fallback': console.error(c(33, `  · 服务端降级：${ev.from || ''} → ${ev.to || ''}`)); break;
    case 'text_delta': if (useClaude && tty) { if (!streamed) process.stdout.write('\n'); process.stdout.write(ev.text); streamed = true; } break;
    case 'step_start': if (streamed) { process.stdout.write('\n'); streamed = false; } break;
    default: break;
  }
}

if (useClaude) {
  const sdk = await loadSDK();
  Anthropic = sdk.Anthropic;
  const base = process.env.ANTHROPIC_BASE_URL || undefined;
  try {
    client = sdk.source === 'node' ? new Anthropic(base ? { baseURL: base } : {})
      : new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY || null, authToken: process.env.ANTHROPIC_AUTH_TOKEN || null, baseURL: base });
  } catch (e) {
    console.error('无法创建 Claude 客户端：' + e.message + '\n请先运行 `ant auth login`（需本机装有 @anthropic-ai/sdk），或设置 ANTHROPIC_API_KEY。');
    process.exit(2);
  }
  if (sdk.source !== 'node' && !process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    console.error('未找到凭据：请设置 ANTHROPIC_API_KEY（或安装 @anthropic-ai/sdk 后使用 `ant auth login`）。');
    process.exit(2);
  }
  const cfg = { model: val('--model') || H.DEFAULTS.model, effort: val('--effort') || H.DEFAULTS.effort, baseURL: base || '' };
  makeAgent = () => H.createLLMAgent({ kg, session: S, Anthropic, getClient: () => client, getConfig: () => cfg, onEvent });
  if (!has('--json')) console.error(dim(`Claude · ${cfg.model} · effort ${cfg.effort}${base ? ' · ' + base : ''}${sdk.source === 'vendored' ? ' · 内置 SDK' : ''}`));
} else {
  makeAgent = () => PL.createOfflineAgent({ kg, session: S, onEvent });
  if (!has('--json')) console.error(dim('离线引擎（确定性规划，无需密钥）'));
}
agent = makeAgent();

function evidenceLines(text) {
  const ids = [...new Set(H.parseCitations(text).flatMap(x => x.ids))];
  return ids.map(id => {
    if (id[0] === 'E') {
      const e = kg.edgeById(id); if (!e) return `${id}  （不存在）`;
      const d = kg.edgeData(e);
      return `${id}  ${d.s.name} —${d.typeZh}→ ${d.o.name}\n      「${String(d.ev).replace(/\s+/g, ' ').slice(0, 90)}」 ${d.corpusZh}${d.ch ? ' · ' + d.ch : ''}${d.verbatim ? '' : ' · 非逐字'}`;
    }
    if (id[0] === 'P') {
      const p = kg.passageById(id.slice(2)); if (!p) return `${id}  （不存在）`;
      return `${id}  ${kg.corpusZh(p.cp)} · ${p.sec}\n      ${p.tx.replace(/\s+/g, ' ').slice(0, 90)}…`;
    }
    const call = S.calls.get(+id.slice(1));
    return call ? `${id}  ${call.name} ${JSON.stringify(call.input)}` : `${id}  （不存在）`;
  });
}

function show(r) {
  if (has('--json')) { console.log(JSON.stringify({ status: r.status, intent: r.intent, text: r.text, verification: r.verification, calls: r.calls.map(n => S.calls.get(n)), usd: r.usd, ms: r.ms }, null, 2)); return; }
  if (streamed && r.status === 'done' && !r.repaired && !r.redacted) process.stdout.write('\n');
  else console.log('\n' + r.text);
  streamed = false;
  const v = r.verification;
  if (v) {
    const lab = { pass: c(32, '核验通过'), warn: c(33, '核验有提示'), fail: c(31, '核验未通过') }[v.verdict];
    console.log(`\n${lab} · 有效引用 ${v.valid}/${v.citations} · 带出处的陈述 ${v.cited}/${v.factual}${r.repaired ? ' · 已自动修订' : ''}${r.redacted ? ' · 已隐去敏感信息' : ''}`);
    v.issues.slice(0, 8).forEach(i => console.log(dim(`  - ${i.msg}`)));
  }
  const cost = r.usd != null && useClaude ? ` · 估算 $${r.usd.toFixed(4)}` : '';
  console.log(dim(`${r.status !== 'done' ? r.status + ' · ' : ''}${(r.ms / 1000).toFixed(1)} s · 工具 ${r.calls.length} 次${cost}`));
  if (has('--evidence') && r.text) { const L = evidenceLines(r.text); if (L.length) console.log('\n证据\n  ' + L.join('\n  ')); }
}

async function askOnce(q, signal) {
  const r = useClaude ? await agent.ask(q, { signal }) : await agent.ask(q);
  show(r);
  return r;
}

if (has('-i')) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: c(36, '\n问> ') });
  let ctl = null, last = 0;
  rl.on('SIGINT', () => {
    if (ctl) { ctl.abort(); return; }
    if (Date.now() - last < 1500) { rl.close(); return; }
    last = Date.now(); console.log(dim('\n（再按一次 Ctrl-C 退出）')); rl.prompt();
  });
  console.log(dim('输入问题；空行跳过；/new 新对话；/trace 文件名 导出轨迹；/exit 退出'));
  rl.prompt();
  for await (const line of rl) {
    const q = line.trim();
    if (!q) { rl.prompt(); continue; }
    if (q === '/exit') break;
    if (q === '/new') { S.reset(); agent = makeAgent(); console.log(dim('已开始新对话')); rl.prompt(); continue; }
    if (q.startsWith('/trace')) { const f = q.split(/\s+/)[1] || 'agent-trace.json'; fs.writeFileSync(f, S.exportTrace({ surface: 'cli' })); console.log(dim('已写出 ' + f)); rl.prompt(); continue; }
    ctl = new AbortController();
    try { await askOnce(q, ctl.signal); } catch (e) { console.error(c(31, '出错：' + (e && e.message || e))); }
    ctl = null;
    rl.prompt();
  }
  rl.close();
} else {
  const q = positional.join(' ').trim();
  if (!q) { console.log(HELP); process.exit(0); }
  const ctl = new AbortController();
  process.on('SIGINT', () => ctl.abort());
  const r = await askOnce(q, ctl.signal);
  process.exitCode = r.status === 'done' ? 0 : 1;
}
if (val('--trace')) fs.writeFileSync(val('--trace'), S.exportTrace({ surface: 'cli', build: buildId() }));
