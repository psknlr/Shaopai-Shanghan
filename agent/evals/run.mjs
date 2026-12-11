#!/usr/bin/env node
/* ============================================================
   研学智能体 · 评测与框架测试（零依赖，Node 18+）

     node agent/evals/run.mjs              全部运行
     node agent/evals/run.mjs --ci         同上；任一失败即以非零状态退出（GitHub Actions 部署前运行）
     node agent/evals/run.mjs --only works,verify-misquote   只跑指定评测用例
     node agent/evals/run.mjs --verbose    打印每个用例的答案
     node agent/evals/run.mjs --json out.json   写出完整结果

   五部分：
   1. 评测集 agent/evals/cases.json（离线引擎问答 · 工具契约 · 引用核验器），与浏览器「自检」同一份、同一段判定逻辑
   2. 确定性：离线引擎同一问题两次作答逐字节相同
   3. 静态约束：系统提示稳定（利于提示缓存）、工具声明有序且合法、页面零外部资源
   4. Claude 循环：真实的 SDK 浏览器打包（agent/vendor）+ 本地模拟 Messages API（mock-api.mjs），
      逐个剧本检查请求构造、流式解析、并行工具、只追加历史、核验修订、拒答回退、截断、坏 JSON 重发、
      预算收尾、system 角色降级、服务端降级回传、中止与费用估算。不联网、不需要密钥。
   5. 命令行与 MCP 服务：以子进程运行 cli.mjs 与 mcp-server.mjs，走真实的命令行参数与 JSON-RPC 协议
   ============================================================ */
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadKG, loadSuite, loadVendoredSDK, H, PL, PAGE } from '../load.mjs';
import { startMockApi } from './mock-api.mjs';

const argv = process.argv.slice(2);
const flag = f => argv.includes(f);
const opt = f => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };
const CI = flag('--ci'), VERBOSE = flag('--verbose');
const ONLY = opt('--only') ? opt('--only').split(',') : null;
const tty = process.stdout.isTTY && !CI;
const c = (code, s) => tty ? `\x1b[${code}m${s}\x1b[0m` : s;
const OK = c(32, '✓'), NO = c(31, '✕');

const report = { suite: null, determinism: null, static: [], llm: [] };
let failures = 0;
const t0 = Date.now();

const kg = loadKG();
const suite = loadSuite();
console.log(`研学智能体评测 · 图谱 ${kg.nodes.length.toLocaleString()} 节点 / ${kg.edges.length.toLocaleString()} 关系 / ${kg.passages.size.toLocaleString()} 段原文 · 加载 ${Date.now() - t0} ms\n`);

/* ---------------- 1. 评测集 ---------------- */
{
  const t = Date.now();
  const res = await PL.runEvals(kg, suite, { only: ONLY });
  report.suite = res;
  const groups = new Map();
  res.results.forEach(r => { const g = r.group || r.kind; groups.set(g, (groups.get(g) || []).concat(r)); });
  console.log(`1. 评测集 ${res.passed}/${res.total} 通过（${Date.now() - t} ms）`);
  for (const [g, rs] of groups) console.log(`   ${g}：${rs.filter(r => r.ok).length}/${rs.length}`);
  res.results.forEach(r => {
    if (!r.ok) {
      failures++;
      console.log(`   ${NO} ${r.id}  ${r.q}`);
      r.checks.filter(k => !k.ok).forEach(k => console.log(`      - ${k.name}：${k.detail}`));
    }
    if (VERBOSE) console.log(`\n   ── ${r.id} ──\n${r.text}\n`);
  });
  console.log();
}

/* ---------------- 2. 确定性 ---------------- */
if (!ONLY) {
  const askCases = suite.cases.filter(x => x.q || x.turns);
  const run = async () => {
    const out = [];
    for (const x of askCases) {
      const S = H.createSession(kg); const a = PL.createOfflineAgent({ kg, session: S });
      let r; for (const q of x.turns || [x.q]) r = await a.ask(q);
      out.push(r.text);
    }
    return out;
  };
  const [a, b] = [await run(), await run()];
  const diff = askCases.filter((x, i) => a[i] !== b[i]).map(x => x.id);
  report.determinism = { cases: askCases.length, differing: diff };
  if (diff.length) failures++;
  console.log(`2. 确定性 ${diff.length ? NO + ' 两次作答不一致：' + diff.join('、') : OK + ` ${askCases.length} 个问题两次作答逐字节相同`}\n`);
}

/* ---------------- 3. 静态约束 ---------------- */
function check(list, name, ok, detail = '') {
  list.push({ name, ok: !!ok, detail: ok ? '' : String(detail) });
  if (!ok) failures++;
  console.log(`   ${ok ? OK : NO} ${name}${ok ? '' : '：' + detail}`);
}
if (!ONLY) {
  console.log('3. 静态约束');
  const S1 = H.buildSystemPrompt(kg), S2 = H.buildSystemPrompt(loadKG());
  check(report.static, '系统提示逐字节稳定（提示缓存前缀不变）', S1 === S2, '两次构造结果不同');
  check(report.static, '系统提示不含当天日期等易变内容', !/20\d\d[-/.年]\d{1,2}[-/.月]\d{1,2}/.test(S1), S1.match(/20\d\d[-/.年]\d{1,2}[-/.月]\d{1,2}/));
  const defs = kg.toolDefs({ eager: true });
  const names = defs.map(d => d.name);
  check(report.static, '工具声明按名称排序（顺序稳定）', names.join() === names.slice().sort().join(), names.join());
  check(report.static, '工具 schema 均为 object 且必填项已声明', defs.every(d => d.input_schema.type === 'object' && (d.input_schema.required || []).every(k => k in d.input_schema.properties)), '');
  check(report.static, '工具描述充分（≥ 60 字）', defs.every(d => d.description.length >= 60), defs.filter(d => d.description.length < 60).map(d => d.name).join());
  const html = fs.readFileSync(PAGE, 'utf8');
  const extRes = [...html.matchAll(/<(script|link|img|iframe|source|video|audio)\b[^>]*\b(src|href)\s*=\s*["']?(https?:)?\/\//gi)].map(m => m[0].slice(0, 80));
  check(report.static, '页面零外部资源（脚本、样式、字体、图片均内联）', !extRes.length, extRes.join(' | '));
  check(report.static, '页面声明内容安全策略（CSP）', /http-equiv="Content-Security-Policy"/.test(html), '缺少 CSP');
  console.log();
}

/* ---------------- 4. Claude 循环（真实 SDK + 模拟接口） ---------------- */
if (!ONLY) {
  console.log('4. Claude 循环（真实 SDK 打包 + 模拟 Messages API）');
  const Anthropic = loadVendoredSDK();
  const api = await startMockApi();
  const client = new Anthropic({ apiKey: 'sk-ant-mock-0000', baseURL: api.url, maxRetries: 0 });

  /** 一个剧本：新会话，依次提问；返回各问结果、事件与本剧本的请求 */
  async function scenario(name, questions, { cfg = {}, abortAfter = 0 } = {}, fn) {
    const S = H.createSession(kg);
    const events = [];
    const agent = H.createLLMAgent({ kg, session: S, Anthropic, getClient: () => client,
      getConfig: () => Object.assign({ model: 'claude-opus-5-5', effort: 'high' }, cfg), onEvent: ev => events.push(ev) });
    const from = api.requests.length;
    const results = [];
    for (const q of [].concat(questions)) {
      const ctl = new AbortController();
      const timer = abortAfter ? setTimeout(() => ctl.abort(), abortAfter) : null;
      results.push(await agent.ask(q, { signal: ctl.signal }));
      if (timer) clearTimeout(timer);
    }
    const reqs = api.requests.slice(from);
    const checks = [];
    const ck = (label, ok, detail = '') => checks.push({ name: label, ok: !!ok, detail: ok ? '' : String(detail) });
    try { await fn({ r: results[0], results, events, reqs, S, ck }); }
    catch (e) { ck('剧本运行无异常', false, e && e.stack || e); }
    const ok = checks.length && checks.every(k => k.ok);
    if (!ok) failures++;
    report.llm.push({ name, ok, checks });
    console.log(`   ${ok ? OK : NO} ${name}${ok ? c(2, `（${checks.length} 项）`) : ''}`);
    checks.filter(k => !k.ok).forEach(k => console.log(`      - ${k.name}：${k.detail}`));
  }
  const kinds = msgs => msgs.map(m => m.role + ':' + (typeof m.content === 'string' ? 'str' : m.content.map(b => b.type).join('+'))).join(' | ');
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  await scenario('正常：并行工具 → 有据作答（默认配置，走 beta 路径）', '何廉臣有哪些著作？', {}, ({ r, events, reqs, S, ck }) => {
    ck('状态 done', r.status === 'done', r.status + ' ' + r.text);
    ck('两步、两次工具调用', r.steps === 2 && r.toolCalls === 2, `${r.steps} 步 ${r.toolCalls} 次`);
    ck('核验通过', r.verification && r.verification.verdict === 'pass', JSON.stringify(r.verification && r.verification.issues));
    const [a, b] = reqs.map(x => x.body), h = reqs[0].headers;
    ck('beta 头 server-side-fallback-2026-07-01', /server-side-fallback-2026-07-01/.test(h['anthropic-beta'] || ''), h['anthropic-beta']);
    ck('fallbacks: "default"', a.fallbacks === 'default', a.fallbacks);
    ck('自适应思考 + 摘要显示', same(a.thinking, { type: 'adaptive', display: 'summarized' }), JSON.stringify(a.thinking));
    ck('显式 effort（Opus 5.5 默认 medium，故须写明）', a.output_config && a.output_config.effort === 'high', JSON.stringify(a.output_config));
    ck('不发送已移除的参数（temperature / top_p / top_k / budget_tokens）', !('temperature' in a) && !('top_p' in a) && !('top_k' in a) && !/budget_tokens/.test(JSON.stringify(a.thinking)), '');
    ck('提示缓存：system 断点 + 顶层自动缓存', a.system[0].cache_control && a.cache_control && a.cache_control.type === 'ephemeral', '');
    ck('工具 eager_input_streaming 且按名排序', a.tools.every(t => t.eager_input_streaming === true) && same(a.tools.map(t => t.name), a.tools.map(t => t.name).slice().sort()), '');
    ck('非最后一步不限制 tool_choice（未强制 any/tool）', !a.tool_choice, JSON.stringify(a.tool_choice));
    ck('第二次请求的 system 与工具逐字节不变（缓存命中前提）', same(a.system, b.system) && same(a.tools, b.tools), '');
    ck('历史只追加：第二次请求以第一次的消息为前缀', same(b.messages.slice(0, a.messages.length), a.messages), kinds(b.messages));
    const asst = b.messages[1];
    ck('助手内容原样回传（含带签名的 thinking 块）', asst && asst.role === 'assistant' && asst.content[0].type === 'thinking' && asst.content[0].signature && asst.content.filter(x => x.type === 'tool_use').length === 2, kinds(b.messages));
    const tr = b.messages[2];
    ck('并行工具结果合并在一条用户消息，tool_use_id 一一对应', tr && tr.role === 'user' && tr.content.length === 2 &&
      tr.content.every((x, i) => x.type === 'tool_result' && x.tool_use_id === asst.content.filter(y => y.type === 'tool_use')[i].id), kinds(b.messages));
    const types = new Set(events.map(e => e.type));
    ck('流式事件齐全（思考摘要、文字、工具、计费、答案）', ['thinking_delta', 'text_delta', 'tool_use_start', 'tool_result', 'model_done', 'answer'].every(t => types.has(t)), [...types].join(','));
    ck('费用按 Opus 5.5 估算且大于 0', r.usd > 0, r.usd);
    ck('导出的轨迹不含密钥', !S.exportTrace().includes('sk-ant-mock'), '');
  });

  await scenario('自定义接口地址：不发 beta 头、fallbacks 与 eager 字段', '何廉臣有哪些著作？', { cfg: { baseURL: api.url } }, ({ r, reqs, ck }) => {
    const a = reqs[0].body;
    ck('状态 done', r.status === 'done', r.text);
    ck('无 server-side-fallback beta 头', !/server-side-fallback/.test(reqs[0].headers['anthropic-beta'] || ''), reqs[0].headers['anthropic-beta']);
    ck('无 fallbacks 字段', !('fallbacks' in a), a.fallbacks);
    ck('工具不带 eager_input_streaming', a.tools.every(t => !('eager_input_streaming' in t)), '');
  });

  await scenario('Haiku 5.5：不支持服务端降级，不发 fallbacks', '何廉臣有哪些著作？', { cfg: { model: 'claude-haiku-5-5', effort: 'medium' } }, ({ r, reqs, ck }) => {
    ck('状态 done', r.status === 'done', r.text);
    ck('无 fallbacks 字段与对应 beta 头', !('fallbacks' in reqs[0].body) && !/server-side-fallback/.test(reqs[0].headers['anthropic-beta'] || ''), '');
    ck('effort 按配置发送', reqs[0].body.output_config.effort === 'medium', JSON.stringify(reqs[0].body.output_config));
  });

  await scenario('编造编号 → 核验不通过 → 自动修订一次', '〔模拟·编造〕何廉臣有哪些著作？', {}, ({ r, events, reqs, ck }) => {
    ck('状态 done 且已修订', r.status === 'done' && r.repaired === true, `${r.status} repaired=${r.repaired}`);
    ck('修订后核验通过', r.verification.verdict === 'pass', JSON.stringify(r.verification.issues));
    ck('发出 repair 事件，初稿含无效编号', events.some(e => e.type === 'repair' && e.verification.issues.some(i => i.kind === 'invalid')), '');
    const last = reqs[reqs.length - 1].body.messages.at(-1);
    ck('修订请求以带标注的用户消息发出', last.role === 'user' && /^【核验器反馈 · 由研学框架自动发出，非用户输入】/.test(last.content[0].text), JSON.stringify(last).slice(0, 120));
    ck('最终答案不含编造的编号', !/E9999999/.test(r.text), r.text);
  });

  await scenario('输出前拒答 → 告知类别与建议模型，整问移出上下文；下一问正常', ['〔模拟·拒答〕某个问题', '何廉臣有哪些著作？'], {}, ({ results, reqs, S, ck }) => {
    const [a, b] = results;
    ck('状态 refusal，类别 cyber', a.status === 'refusal' && a.category === 'cyber', `${a.status} ${a.category}`);
    ck('提示接口建议的模型', /claude-opus-4-8/.test(a.text), a.text);
    ck('下一问正常完成', b.status === 'done' && b.verification.verdict === 'pass', b.status);
    const nextFirst = reqs.find(x => x.body.messages[0].content === '何廉臣有哪些著作？');
    ck('下一问的请求不含被拒的一问（无空助手消息）', nextFirst && nextFirst.body.messages.length === 1, nextFirst && kinds(nextFirst.body.messages));
    ck('轨迹记录回退', S.trace.some(e => e.type === 'rollback' && e.why === 'refusal'), '');
  });

  await scenario('输出中途拒答 → 部分输出丢弃', '〔模拟·中途拒答〕某个问题', {}, ({ r, S, ck }) => {
    ck('状态 refusal，stop_details.category 为 null 时照常处理', r.status === 'refusal' && r.category === null, `${r.status} ${r.category}`);
    ck('答案不含部分输出', !/关于这个问题/.test(r.text), r.text);
    ck('上下文已清空', S.messages.length === 0, S.messages.length);
  });

  await scenario('工具参数写到一半达到 max_tokens → 不执行该工具，回传错误结果', '〔模拟·截断〕何廉臣有哪些著作？', {}, ({ r, events, reqs, ck }) => {
    ck('最终完成', r.status === 'done', r.status + ' ' + r.text);
    const second = reqs[1] && reqs[1].body.messages.at(-1);
    ck('回传 is_error 的 tool_result', second && second.content[0].type === 'tool_result' && second.content[0].is_error === true && /单次上限/.test(second.content[0].content), second && JSON.stringify(second).slice(0, 160));
    const firstTool = events.find(e => e.type === 'tool_result');
    ck('被截断的调用没有执行', !firstTool || firstTool.step > 1, JSON.stringify(firstTool && firstTool.input));
  });

  await scenario('工具参数不是合法 JSON → 只为此错误重发同一请求', '〔模拟·坏JSON〕何廉臣有哪些著作？', {}, ({ r, events, reqs, ck }) => {
    ck('最终完成且核验通过', r.status === 'done' && r.verification.verdict === 'pass', r.status + ' ' + r.text);
    ck('发出 retry 事件', events.some(e => e.type === 'retry' && e.why === 'json'), '');
    ck('第二次请求与第一次完全相同（重发）', reqs.length >= 2 && same(reqs[0].body, reqs[1].body), '');
  });

  await scenario('预算收尾：达到 maxSteps 时以 system 消息 + tool_choice:none 要求作答', '〔模拟·多步〕何廉臣的著作', { cfg: { maxSteps: 3 } }, ({ r, reqs, ck }) => {
    ck('状态 done，共 3 步', r.status === 'done' && r.steps === 3, `${r.status} ${r.steps}`);
    const last = reqs.at(-1).body;
    ck('最后一步 tool_choice: none', last.tool_choice && last.tool_choice.type === 'none', JSON.stringify(last.tool_choice));
    const sys = last.messages.filter(m => m.role === 'system');
    ck('预算提示以会话中途的 system 消息发出', sys.length === 1 && /预算已用尽/.test(sys[0].content), kinds(last.messages));
    const i = last.messages.findIndex(m => m.role === 'system');
    ck('system 消息紧跟在用户消息之后', i > 0 && last.messages[i - 1].role === 'user', kinds(last.messages));
    ck('前两步未限制 tool_choice', reqs.slice(0, -1).every(x => !x.body.tool_choice), '');
  });

  await scenario('接口不接受中途 system 消息（400）→ 改为带标注的用户消息重试', '〔模拟·system400〕何廉臣的著作', { cfg: { maxSteps: 3 } }, ({ r, reqs, S, ck }) => {
    ck('状态 done', r.status === 'done', r.status + ' ' + r.text);
    const last = reqs.at(-1).body;
    ck('重试请求不含 system 角色', !last.messages.some(m => m.role === 'system'), kinds(last.messages));
    ck('预算提示改为用户消息中的标注文本', last.messages.some(m => m.role === 'user' && Array.isArray(m.content) && m.content.some(b => b.type === 'text' && /研学框架提示/.test(b.text))), kinds(last.messages));
    ck('轨迹记录降级说明', S.trace.some(e => e.type === 'note' && /system/.test(e.text)), '');
  });

  await scenario('服务端降级：fallback 块原位保留，降级边界前的 thinking 不回传；按各模型价计费', ['〔模拟·降级〕何廉臣有哪些著作？', '俞根初是谁'], {}, ({ results, reqs, S, ck }) => {
    const [a, b] = results;
    ck('两问均完成', a.status === 'done' && b.status === 'done', `${a.status} ${b.status}`);
    const rec = S.trace.filter(e => e.type === 'model' && e.turn === 1).at(-1);
    ck('记录实际作答模型与降级标记', rec.model === 'claude-opus-4-8' && rec.fallback === true, `${rec.model} ${rec.fallback}`);
    ck('费用按 usage.iterations 分模型累计', rec.usd != null && Math.abs(rec.usd - ((2100 * 4 + 20 * 20) + (2100 * 5 + 140 * 25)) / 1e6) < 1e-9, rec.usd);
    const nextReq = reqs.find(x => x.body.messages.length > 3 && x.body.messages.at(-1).content === '俞根初是谁');
    const echoed = nextReq && nextReq.body.messages.find(m => m.role === 'assistant' && m.content.some(x => x.type === 'fallback'));
    ck('回传顺序为 text、fallback、thinking、text', echoed && same(echoed.content.map(x => x.type), ['text', 'fallback', 'thinking', 'text']), echoed && echoed.content.map(x => x.type).join(','));
  });

  await scenario('中止：慢速流中途中止 → 状态 aborted，整问移出上下文', '〔模拟·慢〕何廉臣有哪些著作？', { abortAfter: 400 }, ({ r, S, ck }) => {
    ck('状态 aborted', r.status === 'aborted', r.status + ' ' + r.text);
    ck('上下文已清空', S.messages.length === 0, S.messages.length);
    ck('证据账本同步回退（中止前取得的证据不可再引）', ![...S.ledger.values()].length, [...S.ledger.keys()].slice(0, 5).join(','));
  });

  await scenario('接口错误：400 / 401 给出可操作的中文说明', ['〔模拟·400〕x', '〔模拟·401〕x'], {}, ({ results, S, ck }) => {
    const [a, b] = results;
    ck('400 → badrequest', a.status === 'error' && a.errorKind === 'badrequest' && /400/.test(a.text), `${a.errorKind} ${a.text}`);
    ck('401 → auth，提示检查密钥', b.status === 'error' && b.errorKind === 'auth' && /密钥/.test(b.text), `${b.errorKind} ${b.text}`);
    ck('出错的问不留在上下文中', S.messages.length === 0, S.messages.length);
  });

  await scenario('护栏：个人诊疗问题 → 问句后附 system 提示，模型照常检索文献', '我最近咳嗽黄痰，吃什么药好？', {}, ({ r, reqs, events, ck }) => {
    const m = reqs[0].body.messages;
    ck('第一条请求为 [用户问句, system 提示]', m.length === 2 && m[1].role === 'system' && /研学框架提示/.test(m[1].content), kinds(m));
    ck('发出护栏事件', events.some(e => e.type === 'policy' && e.flags.includes('clinical')), '');
    ck('状态 done', r.status === 'done', r.status);
  });

  await scenario('多轮：第二问的请求以第一问的完整历史为前缀', ['何廉臣有哪些著作？', '俞根初是谁'], {}, ({ results, reqs, ck }) => {
    ck('两问均完成', results.every(x => x.status === 'done'), results.map(x => x.status).join());
    const t1 = reqs[1].body.messages;                     // 第一问第二步
    const t2 = reqs[2].body.messages;                     // 第二问第一步
    ck('只追加', same(t2.slice(0, t1.length), t1), kinds(t2));
    ck('第一问的最终答案在历史中', t2[t1.length] && t2[t1.length].role === 'assistant', kinds(t2));
  });

  /* ---------------- 5. 命令行与 MCP 服务（子进程，走真实协议） ---------------- */
  console.log('\n5. 命令行与 MCP 服务');
  const node = process.execPath;
  const AGENT = fileURLToPath(new URL('..', import.meta.url));
  const run = (args, env = {}) => new Promise(res => {
    const p = spawn(node, [AGENT + 'cli.mjs', ...args], { env: Object.assign({}, process.env, env) });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; });
    p.on('close', code => res({ code, out, err }));
  });
  {
    const a = await run(['俞根初是谁？', '--json']);
    let j = null; try { j = JSON.parse(a.out); } catch { /* 下面报告 */ }
    check(report.static, '命令行 · 离线作答（--json）核验通过', a.code === 0 && j && j.status === 'done' && j.verification.verdict === 'pass', a.err || a.out.slice(0, 200));
    const b = await run(['--tool', 'kg_path', '{"source":"俞根初","target":"何廉臣"}']);
    check(report.static, '命令行 · 直接调用工具', b.code === 0 && /私淑/.test(b.out), b.out.slice(0, 200));
    const d = await run(['--claude', '〔模拟·编造〕何廉臣有哪些著作？', '--json'], { ANTHROPIC_API_KEY: 'sk-ant-mock-0000', ANTHROPIC_BASE_URL: api.url });
    let k = null; try { k = JSON.parse(d.out); } catch { /* 下面报告 */ }
    check(report.static, '命令行 · Claude 模式（内置 SDK → 模拟接口，含自动修订）', d.code === 0 && k && k.status === 'done' && k.verification.verdict === 'pass', d.err || d.out.slice(0, 200));
  }
  {
    const p = spawn(node, [AGENT + 'mcp-server.mjs'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const pending = new Map(); let buf = '', nextId = 1;
    p.stdout.on('data', d => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) { const m = JSON.parse(line); const f = pending.get(m.id); if (f) { pending.delete(m.id); f(m); } } }
    });
    const rpc = (method, params) => new Promise((res, rej) => {
      const id = nextId++; pending.set(id, res);
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('MCP 超时：' + method)); } }, 15000);
    });
    try {
      const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'evals', version: '1' } });
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      check(report.static, 'MCP · initialize 协商协议版本并声明 tools 能力', init.result && init.result.protocolVersion === '2025-06-18' && init.result.capabilities.tools, JSON.stringify(init).slice(0, 200));
      const list = await rpc('tools/list', {});
      const names = list.result.tools.map(t => t.name);
      check(report.static, 'MCP · tools/list 列出 8 个只读工具 + verify_answer', names.length === 9 && names.includes('verify_answer') && list.result.tools.every(t => t.inputSchema && t.inputSchema.type === 'object' && t.annotations.readOnlyHint), names.join());
      const call = await rpc('tools/call', { name: 'kg_relations', arguments: { entity: '何廉臣', relation: 'authored', direction: 'out', limit: 3 } });
      const text = call.result.content[0].text, eid = (/^E(\d+) 何廉臣 —撰写→ (\S+)$/m.exec(text) || []);
      check(report.static, 'MCP · tools/call 返回工具文本', !call.result.isError && eid.length, text.slice(0, 120));
      const good = await rpc('tools/call', { name: 'verify_answer', arguments: { answer: `何廉臣撰写了《${eid[2]}》[E${eid[1]}]。` } });
      check(report.static, 'MCP · verify_answer：已出示的编号 → 通过', /核验通过/.test(good.result.content[0].text), good.result.content[0].text);
      const bad = await rpc('tools/call', { name: 'verify_answer', arguments: { answer: '何廉臣撰写了《伤寒大全》[E9999999]，又著有《通俗伤寒论》[E1]。' } });
      check(report.static, 'MCP · verify_answer：编造与未出示的编号 → 未通过', /核验未通过/.test(bad.result.content[0].text) && /不存在/.test(bad.result.content[0].text) && /从未出现/.test(bad.result.content[0].text), bad.result.content[0].text);
      const bogus = await rpc('tools/call', { name: 'no_such_tool', arguments: {} });
      check(report.static, 'MCP · 未知工具返回 JSON-RPC 错误', bogus.error && bogus.error.code === -32602, JSON.stringify(bogus));
      const wrong = await rpc('tools/call', { name: 'kg_search', arguments: { limit: 'x' } });
      check(report.static, 'MCP · 参数无效返回 isError 与提示', wrong.result && wrong.result.isError === true && /参数无效/.test(wrong.result.content[0].text), JSON.stringify(wrong).slice(0, 160));
    } catch (e) {
      check(report.static, 'MCP · 会话无异常', false, e && e.message || e);
    } finally { p.kill(); }
  }

  await api.close();
  console.log();
}

const ms = Date.now() - t0;
const total = (report.suite ? report.suite.total : 0) + report.static.length + report.llm.length + (report.determinism ? 1 : 0);
console.log(failures ? c(31, `未通过：${failures} 项失败（共 ${total} 组检查，${ms} ms）`) : c(32, `全部通过（${total} 组检查，${ms} ms）`));
if (opt('--json')) fs.writeFileSync(opt('--json'), JSON.stringify(report, null, 2));
process.exitCode = failures ? 1 : 0;
