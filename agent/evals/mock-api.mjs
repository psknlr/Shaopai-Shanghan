/* ============================================================
   模拟 Anthropic Messages API（SSE 流式），零依赖。

   用途：让「真实的」SDK 浏览器打包（agent/vendor/anthropic-sdk.min.js）与框架循环在没有网络、
   没有密钥的情况下走完整链路——请求构造 → SSE 解析 → 工具调用 → 引用核验 → 自动修订 / 拒答 /
   截断 / 降级 / 预算收尾 / 错误处理。run.mjs（CI）与浏览器端到端测试共用。

   剧本由本问问句中的标记选择（不在问句中时走「正常」剧本）：
     〔模拟·编造〕 首稿引用不存在的编号 → 应触发核验与一次自动修订
     〔模拟·拒答〕 输出前拒答（stop_reason: refusal，空 content）
     〔模拟·中途拒答〕 输出部分文字后拒答
     〔模拟·截断〕 工具参数写到一半达到 max_tokens → 框架不得执行该工具
     〔模拟·坏JSON〕 首次请求的工具参数不是合法 JSON → 框架应重新请求
     〔模拟·多步〕 每步都要求调用工具，直到框架以 tool_choice:none 收尾
     〔模拟·system400〕 同「多步」，但拒绝消息列表中的 system 角色（400）
     〔模拟·400〕 / 〔模拟·401〕 直接返回错误
     〔模拟·降级〕 输出中途发生服务端降级（fallback 块 + usage.iterations）
     〔模拟·慢〕 每个事件间隔 150 ms（用于测试中止）

   用法：
     import { startMockApi } from './mock-api.mjs';
     const api = await startMockApi();          // { url, port, requests, close }
     node agent/evals/mock-api.mjs [port]       // 单独运行，供浏览器手动测试
   ============================================================ */
import http from 'node:http';
import { pathToFileURL } from 'node:url';

const MARK = /〔模拟·([^〕]+)〕/;

export async function startMockApi({ port = 0, host = '127.0.0.1', delayMs = 0 } = {}) {
  const requests = [];
  const state = { badJson: new Set() };     // 「坏 JSON」剧本：同一问的第一次请求给坏参数，重发的同一请求给好参数
  let seq = 0;

  const server = http.createServer(async (req, res) => {
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-expose-headers': '*',
    };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname.startsWith('/v1/models/')) {
      const id = decodeURIComponent(url.pathname.slice('/v1/models/'.length));
      res.writeHead(200, { ...cors, 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'model', id, display_name: id, created_at: '2026-01-01T00:00:00Z' }));
      return;
    }
    if (req.method !== 'POST' || url.pathname !== '/v1/messages') {
      res.writeHead(404, { ...cors, 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not found' } }));
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body;
    try { body = JSON.parse(raw); } catch { return error(res, cors, 400, 'invalid_request_error', 'body is not JSON'); }
    const rec = { n: ++seq, headers: req.headers, query: url.search, body };
    requests.push(rec);
    try {
      const plan = script(body, rec, state);
      if (plan.error) return error(res, cors, plan.error.status, plan.error.type, plan.error.message);
      await stream(res, cors, plan, plan.delay != null ? plan.delay : delayMs);
    } catch (e) {
      error(res, cors, 500, 'api_error', String(e && e.stack || e));
    }
  });

  await new Promise(r => server.listen(port, host, r));
  const addr = server.address();
  return {
    url: `http://${host}:${addr.port}`, port: addr.port, requests,
    close: () => new Promise(r => { server.closeAllConnections && server.closeAllConnections(); server.close(r); }),
  };
}

function error(res, cors, status, type, message) {
  res.writeHead(status, { ...cors, 'content-type': 'application/json', 'request-id': 'req_mock' });
  res.end(JSON.stringify({ type: 'error', error: { type, message } }));
}

/* ---------------- 剧本 ---------------- */
function turnOf(messages) {
  /* 本问：最后一条字符串内容的用户消息（框架以字符串发送问句，工具结果与提示为数组内容） */
  let i = messages.length - 1;
  while (i >= 0 && !(messages[i].role === 'user' && typeof messages[i].content === 'string')) i--;
  return { question: i >= 0 ? messages[i].content : '', after: messages.slice(i + 1) };
}
const blocksOf = m => Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content) }];
function toolResultsOf(after) {
  const out = [];
  after.forEach(m => { if (m.role === 'user') blocksOf(m).forEach(b => { if (b.type === 'tool_result') out.push(typeof b.content === 'string' ? b.content : JSON.stringify(b.content)); }); });
  return out;
}

/** 依据本问的工具结果写一个「有据」的答案：撰写关系逐条引 E，总数引 T */
function grounded(results) {
  const lines = [];
  let total = null, tno = null;
  for (const t of results) {
    const h = /^T(\d+) · (\w+)/.exec(t);
    if (h && h[2] === 'kg_relations') {
      tno = h[1];
      const m = /共 (\d+) 条/.exec(t); if (m) total = m[1];
      for (const x of t.matchAll(/^E(\d+) (\S+) —(\S+)→ (\S+)$/gm)) lines.push(`- ${x[2]}${x[3]}《${x[4]}》[E${x[1]}]`);
    }
  }
  if (!lines.length) return '本库未检索到相关记录。';
  return `**何廉臣的著作**\n\n${lines.slice(0, 3).join('\n')}\n\n图谱中记录其撰写的著作关系共 ${total} 条[T${tno}]。`;
}

const TOOL_A = { name: 'kg_relations', input: { entity: '何廉臣', relation: 'authored', direction: 'out', limit: 3 } };
const TOOL_B = { name: 'kg_search', input: { query: '俞根初', limit: 2 } };

function script(body, rec, state) {
  const msgs = body.messages || [];
  const { question, after } = turnOf(msgs);
  const mode = (MARK.exec(question) || [])[1] || '正常';
  rec.mode = mode;
  const results = toolResultsOf(after);
  const last = msgs[msgs.length - 1] || {};
  const repairAsked = last.role === 'user' && blocksOf(last).some(b => b.type === 'text' && /核验器反馈/.test(b.text || ''));
  const finalStep = body.tool_choice && body.tool_choice.type === 'none';
  const model = body.model;
  const think = t => ({ type: 'thinking', thinking: t, signature: 'sig_' + Math.abs(hash(t)).toString(36) });
  const text = t => ({ type: 'text', text: t });
  const tool = (t, i) => ({ type: 'tool_use', id: `toolu_${rec.n}_${i}`, name: t.name, input: t.input });
  const ok = (content, extra) => Object.assign({ model, content, stop_reason: content.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn' }, extra);

  switch (mode) {
    case '400': return { error: { status: 400, type: 'invalid_request_error', message: 'messages: 模拟的参数错误' } };
    case '401': return { error: { status: 401, type: 'authentication_error', message: 'invalid x-api-key' } };
    case '拒答':
      return { model, content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: null, recommended_model: 'claude-opus-4-8' } };
    case '中途拒答':
      return { model, content: [text('关于这个问题，')], stop_reason: 'refusal', stop_details: { type: 'refusal', category: null } };
    case '截断':
      if (!results.length && !after.some(m => m.role === 'assistant'))
        return { model, content: [text('先查图谱。'), { type: 'tool_use', id: `toolu_${rec.n}_0`, name: 'kg_relations', raw: '{"entity": "何廉臣", "relation": "auth' }], stop_reason: 'max_tokens' };
      if (results.every(r => !/^T\d+/.test(r))) return ok([tool(TOOL_A, 0)]);
      return ok([text(grounded(results))]);
    case '坏JSON':
      if (!results.length && !state.badJson.has(question)) {
        state.badJson.add(question);
        return { model, content: [{ type: 'tool_use', id: `toolu_${rec.n}_0`, name: 'kg_relations', raw: '{"entity": 何廉臣}' }], stop_reason: 'tool_use' };
      }
      if (!results.length) return ok([tool(TOOL_A, 0)]);
      return ok([text(grounded(results))]);
    case '多步':
    case 'system400':
      if (mode === 'system400' && msgs.some(m => m.role === 'system')) return { error: { status: 400, type: 'invalid_request_error', message: 'messages: role "system" is not supported at this position' } };
      if (!finalStep) return ok([think('还需要再查一项。'), tool(results.length % 2 ? TOOL_B : TOOL_A, 0)]);
      return ok([text(grounded(results))]);
    case '降级':
      if (!results.length) return ok([think('先列出何廉臣的著作。'), tool(TOOL_A, 0)]);
      return {
        model: 'claude-opus-4-8',
        content: [think('整理答案。'), text('据图谱，'), { type: 'fallback', from: { model }, to: { model: 'claude-opus-4-8' } }, think('继续作答。'), text(grounded(results))],
        stop_reason: 'end_turn',
        usage: { input_tokens: 2100, output_tokens: 160, iterations: [
          { type: 'message', model, input_tokens: 2100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          { type: 'fallback_message', model: 'claude-opus-4-8', input_tokens: 2100, output_tokens: 140, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }] },
      };
    case '编造':
      if (!results.length) return ok([think('先查何廉臣的著作。'), tool(TOOL_A, 0)]);
      if (!repairAsked) return ok([text('何廉臣撰写了《伤寒大全》[E9999999]，并著有多部温病著作。')]);
      return ok([text(grounded(results))]);
    case '慢':
      if (!results.length) return Object.assign(ok([think('先查一下。'), tool(TOOL_A, 0)]), { delay: 150 });
      return Object.assign(ok([text(grounded(results))]), { delay: 150 });
    default:
      if (!results.length) return ok([think('需要医家的著作关系与人物检索。'), text('先检索图谱。'), tool(TOOL_A, 0), tool(TOOL_B, 1)]);
      return ok([think('依据工具结果作答。'), text(grounded(results))]);
  }
}
function hash(s) { let h = 0; for (const c of String(s)) h = (h * 31 + c.codePointAt(0)) | 0; return h; }

/* ---------------- SSE ---------------- */
async function stream(res, cors, plan, delay) {
  res.writeHead(200, { ...cors, 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': 'req_mock' });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const send = async (event, data) => { res.write(`event: ${event}\ndata: ${JSON.stringify(Object.assign({ type: event }, data))}\n\n`); if (delay) await sleep(delay); };
  const inTok = plan.usage ? plan.usage.input_tokens : 1800;
  const outTok = plan.usage ? plan.usage.output_tokens : 120;
  await send('message_start', { message: { id: 'msg_mock_' + Date.now().toString(36), type: 'message', role: 'assistant', model: plan.model, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: inTok, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } });
  const parts = (s, n) => { const a = []; for (let i = 0; i < s.length; i += n) a.push(s.slice(i, i + n)); return a.length ? a : ['']; };
  for (let index = 0; index < plan.content.length; index++) {
    const b = plan.content[index];
    if (b.type === 'thinking') {
      await send('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } });
      for (const p of parts(b.thinking, 8)) await send('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: p } });
      await send('content_block_delta', { index, delta: { type: 'signature_delta', signature: b.signature } });
    } else if (b.type === 'text') {
      await send('content_block_start', { index, content_block: { type: 'text', text: '' } });
      for (const p of parts(b.text, 12)) await send('content_block_delta', { index, delta: { type: 'text_delta', text: p } });
    } else if (b.type === 'tool_use') {
      await send('content_block_start', { index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
      const js = b.raw != null ? b.raw : JSON.stringify(b.input);
      for (const p of parts(js, 16)) await send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: p } });
    } else {
      await send('content_block_start', { index, content_block: b });
    }
    await send('content_block_stop', { index });
  }
  const usage = { output_tokens: outTok };
  if (plan.usage && plan.usage.iterations) usage.iterations = plan.usage.iterations;
  await send('message_delta', { delta: { stop_reason: plan.stop_reason, stop_sequence: null, stop_details: plan.stop_details || null }, usage });
  await send('message_stop', {});
  res.end();
}

/* 单独运行：node agent/evals/mock-api.mjs [port] */
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const api = await startMockApi({ port: +(process.argv[2] || 8766) });
  console.log(`模拟 Messages API 已启动：${api.url}（在研学智能体「设置 → 高级 → 自定义接口地址」中填写；密钥任意）`);
}
