/* ============================================================
   绍派伤寒 · 研学智能体 —— 页面交互
   依赖：SPKG（kg-tools.js）· SPHarness（harness.js）· SPPlanner（planner.js）· Anthropic（官方 SDK 浏览器包）
   所有来自数据或模型的文字一律先转义再插入页面。
   ============================================================ */
(function () {
  'use strict';
  const $ = (s, el) => (el || document).querySelector(s);
  const $$ = (s, el) => [...(el || document).querySelectorAll(s)];
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ESC[c]);
  const H = window.SPHarness, PL = window.SPPlanner, KGM = window.SPKG;
  const CLS_VAR = { Physician: 'phy', Work: 'wrk', Doctrine: 'doc', DiagnosticSign: 'sign', Pattern: 'pat', Formula: 'fml', Herb: 'herb',
    TreatmentPrinciple: 'prin', CaseRecord: 'case', Disease: 'dis', Symptom: 'sym', HerbProperty: 'prop', Institution: 'inst', Place: 'place',
    MedicalFamily: 'fam', WesternDiagnosis: 'wd', Procedure: 'proc', WesternDrug: 'drug', Examination: 'exam', Dosage: 'prop' };
  const TOOL_ZH = { kg_search: '图谱检索', kg_entity: '实体档案', kg_relations: '关系与证据', kg_path: '关联路径', kg_case_stats: '医案统计',
    corpus_search: '原文检索', corpus_passage: '读取原文', kg_overview: '图谱总览' };
  const INTENT_ZH = { profile: '实体档案', path: '关联路径', stats: '医案统计', composition: '方剂组成', treats: '方剂主治', sign: '征象提示',
    works: '著作', doctrine: '学术主张', lineage: '传承', source: '原文出处', overview: '本库概况', search: '原文检索', school: '学派论述',
    school_people: '代表医家', clinical: '诊疗护栏' };
  const POLICY_ZH = { clinical: '护栏·个人诊疗', dose: '护栏·剂量', reid: '护栏·身份信息', inject: '护栏·提示注入' };
  const EXAMPLES = [
    ['人物', '俞根初是谁？他有哪些著作？'], ['渊源', '俞根初与何廉臣是什么关系？'], ['医案统计', '何廉臣治疗湿温常用哪些药？'],
    ['征象', '舌苔黄腻提示什么证候？'], ['方剂', '蒿芩清胆汤主治什么？'], ['当代病案', '腰椎间盘突出常用哪些方？'],
    ['学说', '何廉臣的学术思想'], ['原文', '“寒温统一”出自哪里？'], ['本库', '这个知识图谱有哪些局限？'],
  ];

  /* ---------- 设置与密钥 ---------- */
  const LS = 'sp-agent-settings', KEY = 'sp-agent-key';
  const DEF = Object.assign({ mode: 'offline', customModel: '', baseURL: '', fallbacks: true }, H.DEFAULTS);
  const store = {
    get(k, s) { try { return (s || localStorage).getItem(k); } catch (e) { return null; } },
    set(k, v, s) { try { (s || localStorage).setItem(k, v); } catch (e) { /* 隐私模式 */ } },
    del(k, s) { try { (s || localStorage).removeItem(k); } catch (e) { /* 隐私模式 */ } },
  };
  let settings = Object.assign({}, DEF);
  try { settings = Object.assign({}, DEF, JSON.parse(store.get(LS) || '{}')); } catch (e) { /* 保持默认 */ }
  const saveSettings = () => store.set(LS, JSON.stringify(settings));
  const getKey = () => store.get(KEY, sessionStorage) || store.get(KEY) || '';
  const setKey = (k, remember) => { store.del(KEY, sessionStorage); store.del(KEY); if (k) store.set(KEY, k, remember ? localStorage : sessionStorage); };
  const modelId = () => settings.model === '__custom' ? (settings.customModel || '').trim() : settings.model;
  const modelLabel = id => (H.MODELS.find(m => m.id === id) || { label: id || '未选模型' }).label;
  const llmReady = () => settings.mode === 'claude' && !!getKey() && !!window.Anthropic && !!modelId();
  const urlMode = new URLSearchParams(location.search).get('mode');
  if (urlMode === 'offline' || urlMode === 'claude') settings.mode = urlMode;

  /* ---------- 状态 ---------- */
  let kg, session, offline, llm, evalSuite;
  let busy = false, abortCtl = null, current = null, selected = null;
  const answers = new Map();
  let client = null, clientSig = '';

  function getClient() {
    const key = getKey(), base = (settings.baseURL || '').trim();
    const sig = key + '|' + base;
    if (!client || sig !== clientSig) {
      client = new window.Anthropic({ apiKey: key, baseURL: base || undefined, dangerouslyAllowBrowser: true, maxRetries: 2 });
      clientSig = sig;
    }
    return client;
  }
  const getConfig = () => ({ model: modelId(), effort: settings.effort, maxSteps: +settings.maxSteps || H.DEFAULTS.maxSteps,
    maxToolCalls: +settings.maxToolCalls || H.DEFAULTS.maxToolCalls, maxTokens: +settings.maxTokens || H.DEFAULTS.maxTokens,
    baseURL: (settings.baseURL || '').trim(), fallbacks: settings.fallbacks !== false });

  function newSession() {
    session = H.createSession(kg);
    offline = PL.createOfflineAgent({ kg, session, onEvent });
    llm = H.createLLMAgent({ kg, session, getClient, getConfig, onEvent, Anthropic: window.Anthropic || {} });
    answers.clear(); current = null; selected = null;
    $$('#log .msg').forEach(el => el.remove());
    $('#welcome').hidden = false;
    $('#pfor').textContent = '尚无答案';
    ['evidence', 'verify', 'trace'].forEach(t => { $('#n-' + t).textContent = ''; });
    $('#pv-evidence').innerHTML = '<div class="empty">提问后，答案引用的每条证据会列在这里：<br>图谱关系的原文句、出处章节与核验标记，<br>原文段落全文，以及工具的完整输出。</div>';
    $('#pv-verify').innerHTML = '<div class="empty">核验器会检查答案里的每个引用：<br>编号是否存在、是否确曾出现在工具结果中、<br>是否与所述内容相符、直接引文是否逐字一致、数字是否有据。</div>';
    renderTrace();
  }

  /* =================================================================
     Markdown（安全子集：先转义，再识别格式；引用编号渲染为可点的标记）
     ================================================================= */
  const CITE_G = /\[((?:\s*(?:E\d+|P:[A-Za-z0-9_#.\-]+|T\d+)\s*[,，、;；]?\s*)+)\]/g;
  function chip(id, ctx) {
    const kind = id[0] === 'E' ? 'e' : id[0] === 'P' ? 'p' : 't';
    const bad = ctx && ctx.bad && ctx.bad.has(id);
    return `<button type="button" class="cite ${kind}${bad ? ' bad' : ''}" data-cite="${esc(id)}" data-turn="${ctx ? ctx.turn : ''}" title="${esc(citeTitle(id))}">${esc(id)}</button>`;
  }
  function citeTitle(id) {
    if (!kg) return id;
    if (id[0] === 'E') { const e = kg.edgeById(id); return e ? `${kg.nodes[e.s].name} —${e.tZh}→ ${kg.nodes[e.o].name}` : `${id}：编号无效`; }
    if (id[0] === 'P') { const p = kg.passageById(id.slice(2)); return p ? `${kg.corpusZh(p.cp)} · ${p.sec}` : `${id}：段落不存在`; }
    const c = session && session.calls.get(+id.slice(1));
    return c ? `${id} · ${TOOL_ZH[c.name] || c.name}` : `${id}：工具结果不存在`;
  }
  function inline(s, ctx) {
    s = esc(s);
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*]+?)\*\*/g, '<b>$1</b>');
    s = s.replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\*)/g, '$1<i>$2</i>');
    s = s.replace(/\[([^\]\n]{1,80})\]\((https?:\/\/[^\s)]+|explorer\.html\?[^\s)]+|agent\.html\?[^\s)]+)\)/g,
      (m, t, u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${t}</a>`);
    s = s.replace(CITE_G, (m, inner) => inner.split(/[\s,，、;；]+/).filter(Boolean).map(id => chip(id, ctx)).join(''));
    return s;
  }
  function md(src, ctx) {
    const lines = String(src || '').replace(/\r/g, '').split('\n');
    let out = '', i = 0;
    const isTable = l => /^\s*\|.*\|\s*$/.test(l);
    const isItem = l => /^\s*([-*+]|\d+[.、)])\s+/.test(l);
    while (i < lines.length) {
      const l = lines[i];
      if (/^\s*```/.test(l)) {
        const buf = []; i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++]);
        i++; out += `<pre><code>${esc(buf.join('\n'))}</code></pre>`; continue;
      }
      const h = /^(#{1,6})\s+(.*)$/.exec(l);
      if (h) { const n = Math.min(6, h[1].length + 2); out += `<h${n}>${inline(h[2], ctx)}</h${n}>`; i++; continue; }
      if (/^\s*(-{3,}|\*{3,})\s*$/.test(l)) { out += '<hr>'; i++; continue; }
      if (isTable(l)) {
        const rows = [];
        while (i < lines.length && isTable(lines[i])) rows.push(lines[i++]);
        const cells = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
        let head = null, body = rows;
        if (rows.length > 1 && /^\s*\|?\s*:?-{2,}/.test(rows[1])) { head = cells(rows[0]); body = rows.slice(2); }
        const td = c => `<td${/^[\d.,%\s\-+−]+$/.test(c) && /\d/.test(c) ? ' class="num"' : ''}>${inline(c, ctx)}</td>`;
        out += '<div class="tw"><table>' + (head ? `<thead><tr>${head.map(c => `<th>${inline(c, ctx)}</th>`).join('')}</tr></thead>` : '') +
          `<tbody>${body.map(r => `<tr>${cells(r).map(td).join('')}</tr>`).join('')}</tbody></table></div>`;
        continue;
      }
      if (/^\s*>/.test(l)) {
        const buf = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ''));
        out += `<blockquote>${buf.map(x => inline(x, ctx)).join('<br>')}</blockquote>`; continue;
      }
      if (isItem(l)) {
        const ordered = /^\s*\d/.test(l);
        const items = [];
        while (i < lines.length && (isItem(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
          const x = lines[i++];
          if (isItem(x)) items.push(x.replace(/^\s*([-*+]|\d+[.、)])\s+/, ''));
          else items[items.length - 1] += '\n' + x.trim();
        }
        const tag = ordered ? 'ol' : 'ul';
        out += `<${tag}>${items.map(x => `<li>${x.split('\n').map(y => inline(y, ctx)).join('<br>')}</li>`).join('')}</${tag}>`; continue;
      }
      if (!l.trim()) { i++; continue; }
      const buf = [];
      while (i < lines.length && lines[i].trim() && !isTable(lines[i]) && !isItem(lines[i]) && !/^\s*(>|```|#{1,6}\s)/.test(lines[i])) buf.push(lines[i++]);
      out += `<p>${buf.map(x => inline(x, ctx)).join('<br>')}</p>`;
    }
    return out;
  }

  /* =================================================================
     对话视图
     ================================================================= */
  const log = () => $('#log');
  const scrollDown = (force) => { const el = log(); if (force || el.scrollHeight - el.scrollTop - el.clientHeight < 160) el.scrollTop = el.scrollHeight; };
  function addUser(q) {
    const d = document.createElement('div');
    d.className = 'msg user';
    d.innerHTML = `<div class="bubble">${esc(q)}</div>`;
    log().appendChild(d); scrollDown(true);
  }
  function fmtMs(ms) { return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`; }
  function fmtUsd(u) { return u == null ? '—' : u < 0.01 ? `$${u.toFixed(4)}` : `$${u.toFixed(3)}`; }
  function inputBrief(inp) {
    if (!inp) return '';
    const L = x => kg.label(x);
    const v = (inp.entity && L(inp.entity)) || inp.query || inp.passage_id || (inp.source && `${L(inp.source)} ⇢ ${L(inp.target)}`) ||
      (inp.filters && Object.values(inp.filters).filter(Boolean).join(' + ')) || inp.topic || '';
    const extra = [inp.relation, inp.group_by, inp.corpus].filter(Boolean).join(' · ');
    return [v, extra].filter(Boolean).join(' · ');
  }

  class BotView {
    constructor(q, mode) {
      this.q = q; this.mode = mode; this.turn = 0; this.tools = new Map(); this.draft = ''; this.raf = 0; this.t0 = performance.now();
      this.tok = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }; this.usd = 0; this.usdKnown = true;
      const d = this.el = document.createElement('div');
      d.className = 'msg bot';
      const eng = mode === 'llm' ? `${esc(modelLabel(modelId()))} · effort ${esc(settings.effort)}` : '离线引擎';
      d.innerHTML = `<div class="mhead"><span class="who"><i>绍</i>研学智能体</span><span class="eng">${eng}</span><span class="badges"></span><span class="meta"></span></div>
        <div class="proc"></div><div class="md cursor"></div><div class="mfoot" hidden></div>`;
      this.proc = $('.proc', d); this.body = $('.md', d); this.meta = $('.meta', d); this.badges = $('.badges', d); this.foot = $('.mfoot', d);
      d.addEventListener('click', e => { if (!e.target.closest('button,a,summary')) select(this.turn); });
      log().appendChild(d); scrollDown(true);
    }
    row(k, v, cls, id) {
      const r = document.createElement('div');
      r.className = 'row ' + (cls || '');
      if (id) r.dataset.id = id;
      r.innerHTML = `<span class="k">${esc(k)}</span><span class="v">${esc(v || '')}</span><span class="t"></span>`;
      this.proc.appendChild(r); scrollDown();
      return r;
    }
    badge(text, cls, title) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'badge ' + (cls || ''); b.textContent = text; if (title) b.title = title;
      this.badges.appendChild(b); return b;
    }
    tick() {
      const s = fmtMs(Math.round(performance.now() - this.t0));
      const tk = this.tok.input + this.tok.cacheRead + this.tok.cacheWrite;
      this.meta.textContent = this.mode === 'llm' && tk ? `${s} · 输入 ${tk.toLocaleString()}（缓存 ${this.tok.cacheRead.toLocaleString()}）· 输出 ${this.tok.output.toLocaleString()} · ${this.usdKnown ? fmtUsd(this.usd) : '费用未知'}` : s;
    }
    thinkStart() {
      this.think = document.createElement('details');
      this.think.innerHTML = '<summary>思考摘要</summary><div class="think"></div>';
      this.think.open = true;
      this.proc.appendChild(this.think);
      this.thinkEl = $('.think', this.think);
    }
    thinkAppend(t) { if (!this.thinkEl) this.thinkStart(); this.thinkEl.textContent += t; this.thinkEl.scrollTop = this.thinkEl.scrollHeight; scrollDown(); }
    stepStart(step, final) {
      if (this.think) { this.think.open = false; this.think = null; this.thinkEl = null; }
      if (this.draft.trim()) { const r = this.row('说明', this.draft.trim().slice(0, 120)); r.title = this.draft; this.draft = ''; this.paint(); }
      if (final) this.row('预算', '已达本轮检索上限，要求基于已有结果作答', 'err');
    }
    toolPending(id, name) { this.tools.set(id, this.row(`${TOOL_ZH[name] || name}`, '…', 'run', id)); }
    toolDone(ev) {
      let r = this.tools.get(ev.id);
      if (!r) { r = this.row(TOOL_ZH[ev.name] || ev.name, '', '', ev.id); this.tools.set(ev.id, r); }
      r.className = 'row ' + (ev.ok ? 'ok' : 'err');
      $('.k', r).textContent = `T${ev.callNo} ${TOOL_ZH[ev.name] || ev.name}`;
      $('.v', r).textContent = inputBrief(ev.input) + (ev.ok ? '' : ' · ' + ev.text.split('\n')[0].replace(/^T\d+ · \w+ · /, ''));
      $('.t', r).textContent = `${ev.ms} ms`;
      r.style.cursor = 'pointer';
      r.onclick = () => { select(this.turn); showTab('evidence'); flash('ev-T' + ev.callNo); };
    }
    modelDone(rec) {
      this.tok.input += rec.tokens.input; this.tok.output += rec.tokens.output; this.tok.cacheRead += rec.tokens.cacheRead; this.tok.cacheWrite += rec.tokens.cacheWrite;
      if (rec.usd == null) this.usdKnown = false; else this.usd += rec.usd;
      if (rec.model && rec.requested && !rec.model.startsWith(rec.requested)) this.row('模型', `由 ${rec.model} 作答`);
      this.tick();
    }
    /** 把仍在等待的工具行标为未执行（重发请求、出错、中止时） */
    dropPending(why) {
      $$('.row.run', this.proc).forEach(r => { r.className = 'row err'; $('.v', r).textContent = why; });
    }
    retry(why) {
      this.dropPending('未执行（参数无法解析）');
      this.row('重试', why === 'json' ? '模型输出的工具参数不是合法 JSON，已重新请求' : '已重新请求', 'err');
      this.reset();
    }
    draftAppend(t) { this.draft += t; if (!this.raf) this.raf = requestAnimationFrame(() => { this.raf = 0; this.paint(); }); }
    paint() { this.body.innerHTML = md(this.draft, { turn: this.turn, bad: new Set() }); scrollDown(); }
    reset() { this.draft = ''; this.paint(); }
    final(ev) {
      cancelAnimationFrame(this.raf); this.raf = 0;
      this.body.classList.remove('cursor');
      if (this.think) this.think.open = false;
      const v = ev.verification;
      const bad = new Set(v ? v.issues.filter(i => i.level === 'fail' && i.id).map(i => i.id) : []);
      this.dropPending('未执行');
      if (ev.status === 'error' || ev.status === 'refusal' || ev.status === 'aborted') {
        /* 拒答时的部分输出不展示（不应被当作完整回答）；出错或中止时保留已生成的部分，供参考 */
        const keep = ev.status !== 'refusal' && this.draft.trim();
        this.body.innerHTML = `<p class="note-err">${esc(ev.text)}</p>` +
          (keep ? `<div class="partial">${md(this.draft, { turn: this.turn, bad })}</div>` : '') +
          '<p class="note-dim">本问已从对话上下文中移除，不影响后续提问。</p>';
        if (ev.status === 'error' && /密钥|401/.test(ev.text)) this.body.insertAdjacentHTML('beforeend', '<p><button class="b" type="button" data-act="settings">打开设置</button></p>');
      } else {
        this.body.innerHTML = md(ev.text, { turn: this.turn, bad }) || '<p class="note-err">模型没有给出文字回答。</p>';
        if (ev.status === 'truncated') this.body.insertAdjacentHTML('beforeend', '<p class="note-err">（输出达到单次上限，答案可能不完整；可在设置中调高「单次输出上限」。）</p>');
      }
      if (v) {
        const lab = { pass: '核验通过', warn: '核验有提示', fail: '核验未通过' }[v.verdict];
        const b = this.badge(`${lab} · ${v.valid}/${v.citations}`, v.verdict, '点击查看核验详情');
        b.onclick = e => { e.stopPropagation(); select(this.turn); showTab('verify'); };
      }
      if (ev.repaired) this.badge('已自动修订', 'warn', '初稿未通过核验，已自动修订一次');
      if (ev.redacted) this.badge('已隐去敏感信息', 'pol');
      const n = this.proc.querySelectorAll('.row').length;
      if (n) {
        const sumTxt = `过程：${ev.steps ? ev.steps + ' 次模型调用 · ' : ''}${ev.toolCalls || 0} 次工具调用`;
        const t = document.createElement('button');
        t.type = 'button'; t.className = 'badge'; t.textContent = sumTxt + ' ▾';
        t.onclick = e => { e.stopPropagation(); this.el.classList.toggle('collapsed'); t.textContent = sumTxt + (this.el.classList.contains('collapsed') ? ' ▸' : ' ▾'); };
        this.badges.prepend(t);
        this.el.classList.add('collapsed'); t.textContent = sumTxt + ' ▸';
      }
      this.tick();
      if (ev.status === 'done' || ev.status === 'truncated') {
        this.foot.hidden = false;
        this.foot.innerHTML = `<button class="b" type="button" data-act="copy">复制答案与证据</button>
          <button class="b" type="button" data-act="evidence">查看证据</button>
          ${this.mainEntity ? `<a class="b" href="explorer.html?q=${encodeURIComponent(this.mainEntity)}" target="_blank" rel="noopener">在图谱中查看「${esc(this.mainEntity)}」</a>` : ''}`;
      }
      scrollDown();
    }
  }

  /* ---------- 事件 → 视图 ---------- */
  function onEvent(ev) {
    const v = current;
    if (!v) return;
    switch (ev.type) {
      case 'turn_start': v.turn = ev.turn; v.el.dataset.turn = ev.turn; break;
      case 'policy': ev.flags.forEach(f => v.badge(POLICY_ZH[f] || f, 'pol', '问题触发了护栏，框架已提示模型按规则作答')); break;
      case 'plan': v.row('规划', `${INTENT_ZH[ev.plan.intent] || ev.plan.intent}${ev.plan.mentions.length ? ' · 实体：' + ev.plan.mentions.join('、') : ''}${ev.plan.coref ? '（承接上文）' : ''}`); break;
      case 'step_start': v.stepStart(ev.step, ev.final); break;
      case 'thinking_start': v.thinkStart(); break;
      case 'thinking_delta': v.thinkAppend(ev.text); break;
      case 'text_delta': v.draftAppend(ev.text); break;
      case 'tool_use_start': v.toolPending(ev.id, ev.name); break;
      case 'tool_result': v.toolDone(ev); if (!v.mainEntity && ev.ok && ev.data && ev.data.node) v.mainEntity = ev.data.node.name; break;
      case 'model_done': v.modelDone(ev.record); break;
      case 'fallback': v.row('降级', `${ev.from || '原模型'} 拒答，由 ${ev.to || '备用模型'} 继续`, 'err'); break;
      case 'retry': v.retry(ev.why); break;
      case 'repair': v.row('核验', `初稿未通过（${ev.verification.issues.filter(i => i.level === 'fail').length} 处问题），自动修订中…`, 'err'); v.reset(); break;
      case 'answer': {
        const a = { turn: ev.turn, q: v.q, text: ev.text, verification: ev.verification, calls: ev.calls || [], status: ev.status, mode: v.mode, el: v.el, usd: ev.usd };
        answers.set(ev.turn, a);
        v.final(ev);
        select(ev.turn);
        break;
      }
      default: break;
    }
    if (ev.type === 'model_done' || ev.type === 'tool_result' || ev.type === 'answer') renderTraceSoon();
  }

  /* =================================================================
     侧栏：证据 · 核验 · 轨迹
     ================================================================= */
  function showTab(t) {
    $$('.tab').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
    $$('.pv').forEach(p => p.classList.toggle('on', p.id === 'pv-' + t));
    if (matchMedia('(max-width:1100px)').matches) $('#panel').classList.add('open');
  }
  function flash(id) {
    const el = document.getElementById(id);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1600);
    const det = el.querySelector('details'); if (det) det.open = true;
  }
  function select(turn) {
    const a = answers.get(turn);
    if (!a) return;
    selected = turn;
    $$('#log .msg.bot').forEach(el => el.classList.toggle('sel', +el.dataset.turn === turn));
    $('#pfor').textContent = `第 ${turn} 问：${a.q}`;
    renderEvidence(a); renderVerify(a);
  }
  const nodeLink = n => `<a class="nd" style="--c:var(--c-${CLS_VAR[n.cls] || 'case'})" href="explorer.html?q=${encodeURIComponent(n.name)}" target="_blank" rel="noopener" title="${esc(n.clsZh)} · 在图谱中查看">${esc(n.name.length > 40 ? n.name.slice(0, 39) + '…' : n.name)}</a>`;
  function highlight(text, needle) {
    if (!needle) return esc(text);
    const fx = kg.foldSameLen(text), nk = kg.foldSameLen(String(needle).trim());
    const i = nk.length >= 2 ? fx.indexOf(nk) : -1;
    if (i < 0) return esc(text);
    return esc(text.slice(0, i)) + '<mark>' + esc(text.slice(i, i + nk.length)) + '</mark>' + esc(text.slice(i + nk.length));
  }
  function passageHTML(pid, needle) {
    const p = kg.passageById(pid);
    if (!p) return '';
    const tx = p.tx.length > 6000 ? p.tx.slice(0, 6000) + '…' : p.tx;
    return highlight(tx, needle);
  }
  function cardE(id, cited) {
    const e = kg.edgeById(id);
    if (!e) return `<div class="card" id="ev-${esc(id)}"><div class="ch"><span class="cid">${esc(id)}</span><span class="flag bad">编号无效</span></div></div>`;
    const d = kg.edgeData(e);
    const flags = [];
    if (!d.verbatim) flags.push('<span class="flag" title="上游抽取时自报为归纳性表述">非逐字</span>');
    if (d.inPassage === false) flags.push('<span class="flag bad" title="本站独立核验：原文句未在所引段落中找到">原文未见于所引段落</span>');
    if (d.pid && !d.pidOk) flags.push('<span class="flag" title="《绍派伤寒》专著的关系沿用上游旧段落编号，本站语料无法逐条对应">旧段落编号</span>');
    if (!session.ledger.has(id)) flags.push('<span class="flag bad">未在工具结果中出示</span>');
    const src = [esc(d.corpusZh), esc(d.ch), d.pid ? (d.pidOk ? `<button class="lnk" type="button" data-pid="${esc(d.pid)}" data-needle="${esc(d.ev)}">P:${esc(d.pid)} 原文</button>` : esc(d.pid)) : '',
      esc(d.layerZh), d.support > 1 ? `支撑 ${d.support} 处` : '', d.engine ? `抽取 ${esc(d.engine)}` : ''].filter(Boolean).join(' · ');
    return `<div class="card" id="ev-${esc(id)}"><div class="ch"><span class="cid">${esc(id)}</span><span class="rel">${esc(d.typeZh)}</span>${flags.join('')}${cited ? '' : '<span>（检索到，未引用）</span>'}</div>
      <div class="tri">${nodeLink(d.s)}<span class="arrow">—${esc(d.typeZh)}→</span>${nodeLink(d.o)}</div>
      ${d.ev ? `<div class="evq">${esc(d.ev)}</div>` : ''}<div class="src">${src}</div><div class="ptx" hidden></div></div>`;
  }
  function cardP(id, needle) {
    const pid = id.slice(2), p = kg.passageById(pid);
    if (!p) return `<div class="card" id="ev-${esc(id)}"><div class="ch"><span class="cid">${esc(id)}</span><span class="flag bad">段落不存在</span></div></div>`;
    const seen = session.ledger.has(id);
    const refs = kg.edges.filter(e => e.pid === pid).length;
    return `<div class="card" id="ev-${esc(id)}"><div class="ch"><span class="cid">${esc(id)}</span><span class="rel">原文段落</span>${seen ? '' : '<span class="flag bad">未在工具结果中出示</span>'}</div>
      <div class="src">${esc(kg.corpusZh(p.cp))} · ${esc(p.sec)} · ${p.tx.length} 字${refs ? ` · 被 ${refs} 条关系引用` : ''}</div>
      <div class="ptx">${passageHTML(pid, needle)}</div></div>`;
  }
  function cardT(n, cited) {
    const c = session.calls.get(n);
    if (!c) return `<div class="card" id="ev-T${n}"><div class="ch"><span class="cid">T${n}</span><span class="flag bad">工具结果不存在</span></div></div>`;
    return `<div class="card" id="ev-T${n}"><div class="ch"><span class="cid">T${n}</span><span class="rel">${esc(TOOL_ZH[c.name] || c.name)}</span><code class="tin">${esc(c.name)}</code>${c.ok ? '' : '<span class="flag bad">出错</span>'}${cited ? '' : '<span>（未直接引用）</span>'}</div>
      <div class="tin">${esc(JSON.stringify(c.input))}</div>
      <details${cited ? ' open' : ''}><summary class="src">工具完整输出（${c.text.length} 字）</summary><div class="tout">${esc(c.text)}</div></details></div>`;
  }
  function renderEvidence(a) {
    const cites = H.parseCitations(a.text || '');
    const ids = [...new Set(cites.flatMap(c => c.ids))];
    const quotes = {};
    /* 若答案中有「直接引文」紧挨着某个 P 引用，读取原文时高亮该引文 */
    (a.text || '').replace(/[「“『]([^」”』]{4,})[」”』][^[\n]{0,6}((?:\[[^\]]+\])+)/g, (m, q, refs) => { H.parseCitations(refs).forEach(c => c.ids.forEach(id => { if (!quotes[id]) quotes[id] = q; })); return m; });
    const parts = [];
    if (!ids.length) parts.push('<div class="empty">这条答案没有引用编号。</div>');
    else {
      parts.push(`<div class="sect">答案引用的证据 · ${ids.length}</div>`);
      ids.forEach(id => parts.push(id[0] === 'E' ? cardE(id, true) : id[0] === 'P' ? cardP(id, quotes[id]) : cardT(+id.slice(1), true)));
    }
    const uncited = (a.calls || []).filter(n => !ids.includes('T' + n));
    if (uncited.length) {
      parts.push(`<div class="sect">本问的其他工具结果 · ${uncited.length}</div>`);
      uncited.forEach(n => parts.push(cardT(n, false)));
    }
    $('#pv-evidence').innerHTML = parts.join('');
    $('#n-evidence').textContent = ids.length || '';
    $$('#pv-evidence .lnk[data-pid]').forEach(b => b.onclick = () => {
      const box = b.closest('.card').querySelector('.ptx');
      box.hidden = !box.hidden;
      if (!box.hidden && !box.innerHTML) box.innerHTML = passageHTML(b.dataset.pid, b.dataset.needle);
    });
  }
  function renderVerify(a) {
    const v = a.verification;
    const el = $('#pv-verify');
    if (!v) { el.innerHTML = `<div class="empty">${a.status === 'aborted' ? '本问已中止。' : '本问没有可核验的答案。'}</div>`; $('#n-verify').textContent = ''; return; }
    const lab = { pass: '通过', warn: '有提示', fail: '未通过' }[v.verdict];
    const desc = { pass: '所有引用均存在、确曾出现在工具结果中，且与所述内容相符。', warn: '引用都有效，但有需要留意之处（见下）。', fail: '存在无效或未出示的引用、或与原文不一致的引文。' }[v.verdict];
    const pctCov = Math.round(100 * v.coverage);
    el.innerHTML = `<div class="verd ${v.verdict}"><div class="big">${lab}</div><div class="d">${desc}</div></div>
      <div class="sum"><div><b>${v.valid}/${v.citations}</b>有效引用</div><div><b>${v.cited}/${v.factual}</b>带出处的陈述</div><div><b>${pctCov}%</b>引用覆盖</div><div><b>${v.issues.length}</b>处提示</div></div>
      <div class="meter"><i style="width:${pctCov}%"></i></div>
      ${v.issues.length ? `<div class="sect">提示</div><ul class="iss">${v.issues.map(i => `<li><span class="lv ${i.level}">${i.level === 'fail' ? '错误' : '提示'}</span><span>${inline(i.msg.replace(/\b(E\d+|T\d+|P:[A-Za-z0-9_#.\-]+)\b/g, '[$1]'), { turn: a.turn, bad: new Set() })}</span></li>`).join('')}</ul>` : ''}
      ${v.uncited.length ? `<div class="sect">未标注出处的陈述</div><ul class="iss">${v.uncited.map(u => `<li><span class="lv warn">无出处</span><span>${esc(u)}</span></li>`).join('')}</ul>` : ''}
      <div class="checks"><b>核验器检查了什么：</b>① 编号存在（E 为图谱关系下标、P 为语料段落、T 为本次对话的工具调用）；② 编号确曾出现在本次对话的工具结果中（防止臆造）；③ 引用与陈述相符——E 至少提到关系一端的实体，P 与原文有四字以上重合；④「」中的直接引文逐字见于所引证据；⑤ 陈述中的数字见于所引证据。Claude 模式下初稿未通过会自动修订一次。核验是机械检查，不能替代对原文的学术判断。</div>`;
    $('#n-verify').textContent = v.verdict === 'pass' ? '✓' : v.verdict === 'warn' ? '!' : '✕';
  }

  let traceRaf = 0;
  const renderTraceSoon = () => { if (!traceRaf) traceRaf = requestAnimationFrame(() => { traceRaf = 0; renderTrace(); }); };
  function renderTrace() {
    const el = $('#pv-trace');
    if (!session || !session.trace.length) {
      el.innerHTML = '<div class="empty">这里记录本次对话的全过程：<br>每次模型调用的 token、缓存命中、耗时与估算费用，<br>每次工具调用的参数与结果。可导出为 JSON。</div>';
      $('#n-trace').textContent = ''; return;
    }
    const tr = session.trace;
    const models = tr.filter(x => x.type === 'model'), tools = tr.filter(x => x.type === 'tool');
    const usd = models.every(m => m.usd != null) ? models.reduce((s, m) => s + m.usd, 0) : null;
    const tin = models.reduce((s, m) => s + m.tokens.input + m.tokens.cacheRead + m.tokens.cacheWrite, 0);
    const cr = models.reduce((s, m) => s + m.tokens.cacheRead, 0);
    const parts = [`<div class="tbar"><button class="b" type="button" data-act="export">导出轨迹 JSON</button><button class="b" type="button" data-act="newchat">新对话</button></div>
      <div class="sum"><div><b>${tr.filter(x => x.type === 'turn').length}</b>问</div><div><b>${models.length}</b>模型调用</div><div><b>${tools.length}</b>工具调用</div><div><b>${models.length ? fmtUsd(usd) : '$0'}</b>估算费用</div></div>`];
    if (models.length) parts.push(`<div class="src" style="margin:-4px 2px 10px">输入共 ${tin.toLocaleString()} token，其中缓存读取 ${cr.toLocaleString()}（${tin ? Math.round(100 * cr / tin) : 0}%）。费用按公开价目估算，以账单为准。</div>`);
    let turnEl = null;
    const turns = [];
    tr.forEach(x => {
      if (x.type === 'turn') { turnEl = { q: x.question, mode: x.mode, model: x.model, effort: x.effort, turn: x.turn, rows: [] }; turns.push(turnEl); return; }
      if (!turnEl) return;
      const r = turnEl.rows;
      if (x.type === 'model') r.push(['模型', `第 ${x.step} 步 · ${esc(x.model || x.requested)} · ${esc(x.stop)}${x.fallback ? ' · 已降级' : ''}<br><code>输入 ${x.tokens.input} · 缓存读 ${x.tokens.cacheRead} · 缓存写 ${x.tokens.cacheWrite} · 输出 ${x.tokens.output} · ${fmtMs(x.ms)}${x.ttfbMs ? '（首字 ' + fmtMs(x.ttfbMs) + '）' : ''} · ${fmtUsd(x.usd)}</code>${x.toolUses.length ? '<br>请求工具：' + x.toolUses.map(esc).join('、') : ''}${x.thinking ? `<details><summary>思考摘要</summary><div class="think">${esc(x.thinking)}</div></details>` : ''}`]);
      else if (x.type === 'tool') r.push([`T${x.callNo}`, `${esc(TOOL_ZH[x.name] || x.name)} <code>${esc(JSON.stringify(x.input))}</code><br><code>${x.ok ? '成功' : '出错'} · ${x.ms} ms · ${x.chars} 字 · 证据 E${x.nE} / P${x.nP}</code>`]);
      else if (x.type === 'plan') r.push(['规划', `${esc(INTENT_ZH[x.intent] || x.intent)}${x.mentions.length ? ' · ' + x.mentions.map(esc).join('、') : ''}`]);
      else if (x.type === 'policy') r.push(['护栏', x.flags.map(f => esc(POLICY_ZH[f] || f)).join('、')]);
      else if (x.type === 'verify') r.push(['核验', `${x.round ? '修订稿' : '初稿'}：${{ pass: '通过', warn: '有提示', fail: '未通过' }[x.verdict]} · ${x.issues} 处提示 · 覆盖 ${Math.round(100 * x.coverage)}%`]);
      else if (x.type === 'budget') r.push(['预算', '检索预算用尽，要求直接作答']);
      else if (x.type === 'error') r.push(['错误', esc(x.text)]);
      else if (x.type === 'note') r.push(['说明', esc(x.text)]);
      else if (x.type === 'redact') r.push(['过滤', `隐去 ${x.n} 处疑似个人信息`]);
      else if (x.type === 'turn_end') r.push(['结束', `${esc(x.status)} · ${fmtMs(x.ms)}${x.usd != null && x.usd ? ' · ' + fmtUsd(x.usd) : ''}`]);
    });
    turns.forEach(t => parts.push(`<div class="turn"><div class="q">第 ${t.turn} 问：${esc(t.q)}</div><div class="src">${t.mode === 'llm' ? esc(modelLabel(t.model)) + ' · effort ' + esc(t.effort) : '离线引擎'}</div>${t.rows.map(([k, v]) => `<div class="ev"><span class="k">${esc(k)}</span><span class="v">${v}</span></div>`).join('')}</div>`));
    el.innerHTML = `<div class="tl">${parts.join('')}</div>`;
    $('#n-trace').textContent = tools.length + models.length || '';
  }

  /* =================================================================
     提问
     ================================================================= */
  async function ask(q) {
    q = String(q || '').trim();
    if (!q || busy) return;
    if (settings.mode === 'claude' && !llmReady()) {
      openSettings(!window.Anthropic ? 'SDK 未能加载，暂时只能使用离线引擎。' : '请先填写 API 密钥与模型，或改用离线引擎。');
      return;
    }
    $('#welcome').hidden = true;
    addUser(q);
    const mode = settings.mode === 'claude' ? 'llm' : 'offline';
    current = new BotView(q, mode);
    busy = true; $('#composer').classList.add('busy');
    abortCtl = new AbortController();
    try {
      await (mode === 'llm' ? llm : offline).ask(q, { signal: abortCtl.signal });
    } catch (e) {
      current.final({ status: 'error', text: '出错了：' + (e && e.message || e) });
    } finally {
      busy = false; abortCtl = null; $('#composer').classList.remove('busy');
      $('#q').focus();
    }
  }

  /* 复制：答案 + 证据清单 */
  function copyAnswer(turn) {
    const a = answers.get(turn);
    if (!a) return;
    const ids = [...new Set(H.parseCitations(a.text).flatMap(c => c.ids))];
    const lines = ids.map(id => {
      if (id[0] === 'E') { const e = kg.edgeById(id); if (!e) return `[${id}] （无效）`; const d = kg.edgeData(e); return `[${id}] ${d.s.name} —${d.typeZh}→ ${d.o.name}｜原文「${d.ev}」｜${d.corpusZh} · ${d.ch}${d.pid ? ' · ' + d.pid : ''}`; }
      if (id[0] === 'P') { const p = kg.passageById(id.slice(2)); return p ? `[${id}] ${kg.corpusZh(p.cp)} · ${p.sec}` : `[${id}] （无效）`; }
      const c = session.calls.get(+id.slice(1)); return c ? `[${id}] 工具 ${c.name} ${JSON.stringify(c.input)}` : `[${id}] （无效）`;
    });
    const txt = `问：${a.q}\n\n${a.text}\n\n—— 证据 ——\n${lines.join('\n')}\n\n来源：绍派伤寒 · 研学智能体 ${location.origin}${location.pathname}（仅供学术研究，不作为临床诊疗依据）`;
    const done = () => toast('已复制答案与证据清单');
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(txt).then(done, () => fallbackCopy(txt, done));
    else fallbackCopy(txt, done);
  }
  function fallbackCopy(txt, done) {
    const t = document.createElement('textarea'); t.value = txt; t.style.position = 'fixed'; t.style.opacity = '0';
    document.body.appendChild(t); t.select();
    try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败，请手动选择文本'); }
    t.remove();
  }
  function exportTrace() {
    if (!session || !session.trace.length) { toast('还没有可导出的轨迹'); return; }
    const json = session.exportTrace({ build: document.querySelector('#about .sub').textContent.replace(/^.*build\s*/, ''),
      settings: { mode: settings.mode, model: modelId(), effort: settings.effort, maxSteps: settings.maxSteps, maxToolCalls: settings.maxToolCalls, customBaseURL: !!settings.baseURL } });
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    const a = document.createElement('a');
    const ts = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13);
    a.href = url; a.download = `shaopai-agent-trace-${ts}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  let toastT = 0;
  function toast(t) { const el = $('#toast'); el.textContent = t; el.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('on'), 2200); }

  /* =================================================================
     设置
     ================================================================= */
  function applyMode() {
    const pill = $('#modepill');
    const isLLM = settings.mode === 'claude';
    pill.classList.toggle('llm', isLLM);
    pill.classList.toggle('nokey', isLLM && !llmReady());
    const lab = isLLM ? (llmReady() ? modelLabel(modelId()) : 'Claude · 未设密钥') : '离线引擎';
    const pre = /^(Claude(?: ·)? )(.+)$/.exec(lab);          // 窄屏隐去「Claude」前缀，只留型号
    $('#modetxt').innerHTML = pre ? `<span class="ml">${esc(pre[1])}</span>${esc(pre[2])}` : esc(lab);
    $('#modepill').title = '切换引擎 / 设置 · ' + lab;
    $('#hintmode').innerHTML = isLLM
      ? (llmReady() ? `<b>${esc(modelLabel(modelId()))}</b> · effort ${esc(settings.effort)} · 密钥只存于本机` : '<b>Claude 模式</b> · 请在设置中填写密钥')
      : '<b>离线引擎</b> · 确定性规划 · 无需密钥';
  }
  function openSettings(msg) {
    const m = $('#settings');
    $$('input[name=mode]', m).forEach(r => { r.checked = r.value === settings.mode; });
    $('#s-key').value = getKey();
    /* 页面经明文 HTTP 打开（本机除外）：传输途中可被篡改，填写的密钥可能被窃取，提示改用 HTTPS */
    const insecure = location.protocol === 'http:' && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
    const iw = $('#s-insecure');
    iw.hidden = !insecure;
    if (insecure) {
      const https = 'https://' + location.host + location.pathname + location.search;
      iw.innerHTML = `本页是经<b>未加密的 HTTP</b> 打开的，网络途中可能被篡改，填写的密钥有被窃取的风险。请改用 <a href="${esc(https)}">HTTPS 地址</a>后再填写密钥。离线引擎不受影响。`;
    }
    $('#s-remember').checked = !!store.get(KEY);
    const sel = $('#s-model');
    sel.innerHTML = H.MODELS.map(x => `<option value="${esc(x.id)}">${esc(x.label)} · ${esc(x.note)}</option>`).join('') + '<option value="__custom">自定义…</option>';
    sel.value = H.MODELS.some(x => x.id === settings.model) || settings.model === '__custom' ? settings.model : '__custom';
    $('#s-model-custom').value = settings.customModel || (sel.value === '__custom' && settings.model !== '__custom' ? settings.model : '');
    $('#custommodel').hidden = sel.value !== '__custom';
    $('#s-effort').value = settings.effort;
    $('#s-steps').value = settings.maxSteps; $('#s-tools').value = settings.maxToolCalls; $('#s-maxtok').value = settings.maxTokens;
    $('#s-base').value = settings.baseURL || ''; $('#s-fallbacks').checked = settings.fallbacks !== false;
    $('#s-msg').textContent = msg || '';
    syncLLMFields();
    m.classList.add('open');
    setTimeout(() => ($('input[name=mode]:checked', m) || $('#s-key')).focus(), 30);
  }
  function syncLLMFields() {
    const on = ($('input[name=mode]:checked') || {}).value === 'claude';
    $('#llmfields').style.opacity = on ? '1' : '.45';
    $$('#llmfields input, #llmfields select').forEach(x => { x.disabled = !on; });
    $('#s-test').disabled = !on;
  }
  function readSettingsForm() {
    const s = Object.assign({}, settings);
    s.mode = ($('input[name=mode]:checked') || {}).value || 'offline';
    s.model = $('#s-model').value;
    s.customModel = $('#s-model-custom').value.trim();
    s.effort = $('#s-effort').value;
    const clamp = (v, a, b, d) => { v = parseInt(v, 10); return Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : d; };
    s.maxSteps = clamp($('#s-steps').value, 2, 20, H.DEFAULTS.maxSteps);
    s.maxToolCalls = clamp($('#s-tools').value, 1, 60, H.DEFAULTS.maxToolCalls);
    s.maxTokens = clamp($('#s-maxtok').value, 2000, 64000, H.DEFAULTS.maxTokens);
    s.baseURL = $('#s-base').value.trim();
    s.fallbacks = $('#s-fallbacks').checked;
    return s;
  }
  function saveSettingsForm() {
    const s = readSettingsForm();
    const key = $('#s-key').value.trim();
    if (s.mode === 'claude' && !key) { $('#s-msg').textContent = 'Claude 模式需要 API 密钥。'; return; }
    if (s.mode === 'claude' && s.model === '__custom' && !s.customModel) { $('#s-msg').textContent = '请填写自定义模型 ID。'; return; }
    if (s.baseURL && !/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(s.baseURL)) { $('#s-msg').textContent = '自定义接口须为 https 地址（本机调试可用 http://localhost）。'; return; }
    const modeChanged = s.mode !== settings.mode;
    settings = s; saveSettings();
    setKey(key, $('#s-remember').checked);
    client = null;
    $('#settings').classList.remove('open');
    applyMode();
    if (modeChanged && answers.size) { newSession(); toast('引擎已切换，已开始新对话'); } else toast('设置已保存');
  }
  async function testConnection() {
    const s = readSettingsForm(), key = $('#s-key').value.trim();
    const msg = $('#s-msg');
    if (!window.Anthropic) { msg.textContent = 'SDK 未能加载。'; return; }
    if (!key) { msg.textContent = '请先填写密钥。'; return; }
    const model = s.model === '__custom' ? s.customModel : s.model;
    msg.textContent = '连接中…';
    try {
      const c = new window.Anthropic({ apiKey: key, baseURL: s.baseURL || undefined, dangerouslyAllowBrowser: true, maxRetries: 0, timeout: 20000 });
      const info = await c.models.retrieve(model);
      msg.textContent = `连接成功：${info.display_name || info.id || model}`;
    } catch (e) {
      msg.textContent = H.describeError(e, { Anthropic: window.Anthropic, model }).text;
    }
  }

  /* =================================================================
     框架说明 · 自检
     ================================================================= */
  function renderAboutKV() {
    const m = kg.meta;
    const kv = [['图谱', `${kg.nodes.length.toLocaleString()} 节点 · ${kg.edges.length.toLocaleString()} 关系 · 本体 ${m.ontology_version || ''}`],
      ['语料', `${kg.passages.size.toLocaleString()} 段 · ${Object.keys(kg.CORPUS_ZH).length} 种文献`], ['数据导入', m.imported_at || ''],
      ['工具', kg.toolNames.join('、')], ['抽取', `${m.agreement === 'single_engine' ? '单模型抽取，未交叉验证' : m.agreement || ''}`],
      ['评测集', `${evalSuite ? evalSuite.cases.length : 0} 例`], ['出版', esc(m.publisher || '')]];
    $('#aboutkv').innerHTML = kv.map(([k, v]) => `<b>${esc(k)}</b><span>${esc(v)}</span>`).join('');
  }
  async function selfTest() {
    const btn = $('#selftest'), out = $('#selftest-out'), msg = $('#selftest-msg');
    btn.disabled = true; out.innerHTML = ''; msg.textContent = '运行中…';
    const t0 = performance.now();
    const rows = [];
    try {
      const res = await PL.runEvals(kg, evalSuite, { onCase: r => { rows.push(r); msg.textContent = `运行中… ${rows.length}/${evalSuite.cases.length}`; } });
      msg.textContent = `${res.passed}/${res.total} 例通过 · ${fmtMs(Math.round(performance.now() - t0))}`;
      out.innerHTML = `<table><thead><tr><th>用例</th><th>结果</th><th>检查</th></tr></thead><tbody>${res.results.map(r =>
        `<tr><td>${esc(r.id)}<br><span class="src">${esc(r.q || r.kind)}</span></td><td class="${r.ok ? 'ok' : 'no'}">${r.ok ? '通过' : '未通过'}</td><td>${r.checks.map(c => `<span class="${c.ok ? 'ok' : 'no'}">${c.ok ? '✓' : '✕'}</span> ${esc(c.name)}${c.ok ? '' : '：' + esc(c.detail || '')}`).join('<br>')}</td></tr>`).join('')}</tbody></table>`;
    } catch (e) {
      msg.textContent = '自检出错：' + (e && e.message || e);
    } finally { btn.disabled = false; }
  }

  /* =================================================================
     启动与交互绑定
     ================================================================= */
  function setThemeIcon() {
    const paper = document.documentElement.dataset.theme === 'paper';
    $('#theme .ic-sun').style.display = paper ? 'none' : '';
    $('#theme .ic-moon').style.display = paper ? '' : 'none';
  }
  function bind() {
    const q = $('#q');
    const grow = () => { q.style.height = 'auto'; q.style.height = Math.min(180, q.scrollHeight) + 'px'; };
    q.addEventListener('input', grow);
    q.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#composer').requestSubmit(); } });
    $('#composer').addEventListener('submit', e => { e.preventDefault(); const v = q.value; q.value = ''; grow(); ask(v); });
    $('#stop').onclick = () => { if (abortCtl) abortCtl.abort(); };
    $('#newchat').onclick = () => { if (busy) { toast('请先中止当前回答'); return; } newSession(); q.focus(); };
    $('#modepill').onclick = () => openSettings();
    $('#settingsbtn').onclick = () => openSettings();
    $('#aboutbtn').onclick = () => $('#about').classList.add('open');
    $('#about-close').onclick = () => $('#about').classList.remove('open');
    $('#selftest').onclick = selfTest;
    $('#s-cancel').onclick = () => $('#settings').classList.remove('open');
    $('#s-save').onclick = saveSettingsForm;
    $('#s-test').onclick = testConnection;
    $('#s-model').onchange = e => { $('#custommodel').hidden = e.target.value !== '__custom'; };
    $$('input[name=mode]').forEach(r => r.onchange = syncLLMFields);
    $$('.modal').forEach(m => m.addEventListener('click', e => { if (e.target === m) m.classList.remove('open'); }));
    $('#theme').onclick = () => {
      const t = document.documentElement.dataset.theme === 'paper' ? 'ink' : 'paper';
      document.documentElement.dataset.theme = t; store.set('sp-theme', t); setThemeIcon();
    };
    $$('.tab').forEach(b => b.onclick = () => showTab(b.dataset.tab));
    $('#panelbtn').onclick = () => $('#panel').classList.toggle('open');
    $('#pclose').onclick = () => $('#panel').classList.remove('open');
    document.addEventListener('click', e => {
      const c = e.target.closest('.cite');
      if (c) {
        e.preventDefault(); e.stopPropagation();
        const turn = +c.dataset.turn || selected;
        if (turn && answers.has(turn)) select(turn);
        showTab('evidence'); flash('ev-' + c.dataset.cite);
        return;
      }
      const act = e.target.closest('[data-act]');
      if (act) {
        const msgEl = act.closest('.msg'); const turn = msgEl ? +msgEl.dataset.turn : selected;
        if (act.dataset.act === 'copy') copyAnswer(turn);
        else if (act.dataset.act === 'evidence') { select(turn); showTab('evidence'); }
        else if (act.dataset.act === 'export') exportTrace();
        else if (act.dataset.act === 'newchat') $('#newchat').click();
        else if (act.dataset.act === 'settings') openSettings();
      }
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') { $$('.modal.open').forEach(m => m.classList.remove('open')); $('#panel').classList.remove('open'); }
      if (e.key === '/' && document.activeElement && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) { e.preventDefault(); q.focus(); }
    });
    $('#examples').innerHTML = EXAMPLES.map(([k, t]) => `<button class="ex" type="button" data-q="${esc(t)}"><small>${esc(k)}</small>${esc(t)}</button>`).join('');
    $$('#examples .ex').forEach(b => b.onclick = () => ask(b.dataset.q));
    setThemeIcon();
  }

  function boot() {
    try {
      if (!KGM || !H || !PL) throw new Error('页面脚本未完整加载');
      kg = KGM.createKG(JSON.parse($('#kg').textContent));
      evalSuite = JSON.parse($('#evals').textContent);
    } catch (e) {
      $('#loaderr').textContent = '加载失败：' + (e && e.message || e) + '。请刷新页面重试。';
      return;
    }
    bind();
    newSession();
    renderAboutKV();
    applyMode();
    $('#load').classList.add('gone');
    /* ?q= 深链接：离线引擎直接作答；Claude 模式只填入问题，由用户按回车发送——外站链接不得替用户花费 API 额度 */
    const p = (new URLSearchParams(location.search).get('q') || '').trim().slice(0, 500);
    if (p && settings.mode !== 'claude') ask(p);
    else {
      if (p) { $('#q').value = p; $('#q').dispatchEvent(new Event('input')); toast('已填入问题：Claude 模式会产生 API 费用，按回车发送'); }
      $('#q').focus();
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(boot, 16));
  else setTimeout(boot, 16);
})();
