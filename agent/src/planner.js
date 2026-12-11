/* ============================================================
   绍派伤寒 · 研学智能体 —— 离线引擎（确定性规划器，零依赖）

   不需要 API 密钥：按「实体链接 → 意图识别 → 工具计划 → 模板作答」回答常见研究问题。
   与 Claude 引擎共用同一套工具、证据账本与引用核验器，所以它也是框架的回归基线：
   同一问题、同一数据，答案与引用逐字节可复现（评测集 agent/evals/cases.json 即以此运行）。
   ============================================================ */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./harness.js'));
  else root.SPPlanner = factory(root.SPHarness);
})(typeof self !== 'undefined' ? self : this, function (H) {
  'use strict';

  /* 与普通问句用词冲突、或作为实体时信息量很低的名称 */
  const STOP = new Set(['绍派', '绍派伤寒', '加减', '中医', '西医', '方法', '作用', '特点', '思想', '原文']);
  const CLASS_PRI = { Physician: 10, Work: 9, Formula: 9, CaseRecord: 9, Herb: 8, Disease: 8, WesternDiagnosis: 8, Pattern: 7,
    DiagnosticSign: 7, Symptom: 6, Institution: 6, MedicalFamily: 6, Doctrine: 5, TreatmentPrinciple: 5, Place: 5,
    Procedure: 5, WesternDrug: 5, Examination: 5, HerbProperty: 3, Dosage: 1 };
  const COND_FILTER = { Disease: 'disease', Pattern: 'pattern', Symptom: 'symptom', DiagnosticSign: 'sign', Herb: 'herb',
    Formula: 'formula', TreatmentPrinciple: 'principle', WesternDiagnosis: 'western_diagnosis', Procedure: 'procedure',
    WesternDrug: 'western_drug', Examination: 'examination' };
  const COND_PRI = ['Disease', 'WesternDiagnosis', 'Pattern', 'Symptom', 'DiagnosticSign', 'Formula', 'Herb', 'TreatmentPrinciple', 'Procedure', 'WesternDrug', 'Examination'];

  const RE = {
    overview: /(图谱|知识库|数据集|本库|本站|收录|规模|多少(个|条|种)?(节点|关系|实体|文献)|局限|可信|可靠|准确性|覆盖|数据来源|哪些文献|什么文献)/,
    path: /(关系|渊源|联系|关联|之间|异同|区别)/,
    stats: /(常用|多用|最常|高频|频次|频率|规律|偏好|哪些药|什么药|哪些方|什么方|用药|用方|统计|多少则|几则)/,
    composition: /(组成|配伍|由哪些|哪些药物|药物组成|方药组成|君臣)/,
    treats: /(主治|治什么|功效|适应|用于|治疗哪些|能治|治何)/,
    sign: /(提示|主何|说明什么|意味|代表什么|见于|主病|反映)/,
    works: /(著作|著述|著有|写了|撰|代表作|编著|哪些书|什么书)/,
    doctrine: /(学术思想|学术观点|学说|主张|观点|思想|贡献|理论|特色|特点)/,
    lineage: /(师承|老师|弟子|学生|私淑|传人|传承|师从|门人|受谁|影响了谁|世家)/,
    source: /(原文|出处|原话|出自|哪里(说|记载)|怎么说|记载|引文)/,
    pronoun: /(他|她|其|该|此|这|那|它|上述|前者|后者)/,
  };
  const GROUP_BY = [[/(方剂|哪些方|什么方|用方|处方|方子)/, 'Formula'], [/(证候|辨证|证型)/, 'Pattern'], [/(治法)/, 'TreatmentPrinciple'],
    [/(症状|表现)/, 'Symptom'], [/(舌|脉|征象)/, 'DiagnosticSign'], [/(西药)/, 'WesternDrug'], [/(外治|操作|针刀|手法)/, 'Procedure']];

  function createOfflineAgent(opts) {
    const { kg, session: S, onEvent = () => {} } = opts;
    const emit = ev => { try { onEvent(ev); } catch (e) { /* 界面错误不影响作答 */ } };
    let last = [];                      // 上一轮链接到的实体（指代消解）

    const caseLinks = n => n.inn.filter(k => kg.nodes[kg.edges[k].s].cls === 'CaseRecord').length;

    /* ---------- 实体链接：书名号优先，其余按词典最长匹配 ---------- */
    function link(q) {
      /* 显式节点 ID（图谱浏览器「问研学智能体」带来，如「介绍一下周氏（MedicalFamily_add6552c83）」）精确指向该节点：
         同名而类别不同的节点（医学世家周氏 / 医家周氏）不再参与，问句里重复出现的名称也并入这一指称 */
      const pinned = [];
      q = String(q).replace(kg.ID_RE, m => { const n = kg.nodeById(m); if (!n || pinned.includes(n)) return n ? '\u0001'.repeat(m.length) : m; pinned.push(n); return '\u0001'.repeat(m.length); });
      const qk0 = kg.key(q);
      /* 「绍派伤寒」「绍派」指学派本身，不拆出「伤寒」去链接同名著作或病证 */
      const qk = qk0.replace(/绍派伤寒|绍派/g, m => '\u0000'.repeat(m.length));
      const out = [];
      const taken = [];
      const free = (a, b) => !taken.some(([x, y]) => a < y && x < b);
      const push = (text, nodes, a, b) => { if (nodes.length && free(a, b)) { out.push({ text, nodes, start: a }); taken.push([a, b]); } };
      /* 钉住的节点：问句里写了它的名称就占住那一段，名称内部的词（「呕吐蛔厥」里的「呕吐」）不再另行链接；
         没写名称则排在 ID 所在的位置 */
      let idFrom = 0;
      for (const n of pinned) {
        const k = kg.key(n.name), a = k ? qk0.indexOf(k) : -1;
        let at;
        if (a >= 0 && free(a, a + k.length)) { taken.push([a, a + k.length]); at = a; }
        else { at = Math.max(0, qk0.indexOf('\u0001', idFrom)); idFrom = at + 1; while (qk0[idFrom] === '\u0001') idFrom++; }
        out.push({ text: n.name, nodes: [n], start: at, pinned: true });
      }
      for (const m of String(q).matchAll(/《([^》]{1,40})》/g)) {
        const k = kg.key(m[1]), a = qk.indexOf(k);
        push(m[1], kg.lookup(m[1]), a, a + k.length);
      }
      for (const m of qk.matchAll(/(?:何廉臣医案)?案(\d{1,3})(?!\d)/g)) {
        const re = new RegExp('^案' + m[1] + '(\\s|$)');
        push('案' + m[1], kg.nodes.filter(n => n.cls === 'CaseRecord' && re.test(n.name)), m.index, m.index + m[0].length);
      }
      for (const m of qk.matchAll(/case-\d{4}-\d{3}/g)) {
        push(m[0], kg.nodes.filter(n => n.cls === 'CaseRecord' && kg.key(n.name).startsWith(m[0])), m.index, m.index + m[0].length);
      }
      let i = 0;
      while (i < qk.length) {
        let hit = 0;
        for (let L = Math.min(kg.maxNameLen, qk.length - i); L >= 2; L--) {
          const sub = qk.slice(i, i + L);
          if (STOP.has(sub) || !free(i, i + L)) continue;
          /* 两字名称极易跨词误配（「寒温之争」里的「温之」），长问句中只接受关联较多的两字实体 */
          const minDeg = L === 2 && qk.length > 6 ? 3 : 1;
          const ns = kg.lookup(sub).filter(n => kg.deg(n) >= minDeg);
          if (ns.length) { push(sub, ns, i, i + L); hit = L; break; }
        }
        i += hit || 1;
      }
      /* 别处以名称或异名再次提到钉住的节点（同一实体的另一写法），并入钉住的那一项 */
      const pin = new Set(pinned);
      return out.filter(m => m.pinned || !m.nodes.some(n => pin.has(n))).sort((a, b) => a.start - b.start);
    }
    const best = (m, prefer) => {
      const ns = m.nodes;
      if (prefer) { const p = ns.filter(n => prefer.includes(n.cls)); if (p.length) return p.slice().sort((a, b) => prefer.indexOf(a.cls) - prefer.indexOf(b.cls) || kg.deg(b) - kg.deg(a))[0]; }
      return ns.slice().sort((a, b) => (CLASS_PRI[b.cls] || 0) - (CLASS_PRI[a.cls] || 0) || kg.deg(b) - kg.deg(a))[0];
    };

    const QWORDS = /(请问|请|一下|什么|哪些|哪个|哪里|哪儿|如何|怎样|怎么|为什么|是否|有没有|是不是|出自|出处|原文|记载|说法|吗|呢|吧|啊|呀|的|了|和|与|及|在|中|是|有|对|关于|介绍|说说|讲讲|谈谈|一些|主要|绍派伤寒|绍派)/g;
    const termsOf = q => kg.key(q).replace(QWORDS, ' ').split(/[\s，。？！?!、,.;；：:“”"'「」『』《》（）()]+/).filter(t => t.length >= 2).slice(0, 3);
    const SCHOOL_TOPIC = /(特色|特点|形成|起源|源流|历史|发展|贡献|地位|影响|治法|诊法|舌诊|腹诊|学说|理论|传承|流派|代表方|用药|方药|三化|寒温)/;

    /* ---------- 规划 ---------- */
    function plan(q0) {
      const q = kg.fold(String(q0).normalize('NFKC'));      // 意图规则按简体匹配：「學術思想」同「学术思想」
      let ms = link(q0);
      let coref = false;
      const has = k => RE[k].test(q);
      const P = { q: q0, intent: 'profile', mentions: ms.map(m => m.text), coref, calls: [] };
      const call = (role, name, input) => P.calls.push({ role, name, input });
      const quoted = (q.match(/[「“"『]([^」”"』]{2,30})[」”"』]/) || [])[1];

      /* 关于本库本身 */
      if (!ms.length && (has('overview') || /(你是谁|你能|能做什么|功能|怎么用|如何使用)/.test(q))) {
        P.intent = 'overview';
        call('ov', 'kg_overview', { topic: /(局限|可信|可靠|准确|覆盖)/.test(q) ? 'limitations' : 'summary' });
        return P;
      }
      /* 带引号的字句：查原文出处 */
      if (quoted && (has('source') || !ms.length)) {
        P.intent = 'source';
        call('cs', 'corpus_search', { query: quoted, limit: 6 });
        return P;
      }
      if (!ms.length && RE.pronoun.test(q) && last.length) { ms = last; coref = true; P.mentions = ms.map(m => m.text); P.coref = true; }
      const any = cls => ms.map(m => best(m, cls)).filter(n => cls.includes(n.cls));
      const phys = any(['Physician']);

      if (!ms.length) {
        if (/绍派/.test(q) && /(代表医家|医家|名医|人物|传人|代表人物)/.test(q)) {
          P.intent = 'school_people';
          call('top', 'kg_search', { query: '*', classes: ['Physician'], limit: 12 });
          call('cs', 'corpus_search', { query: '绍派伤寒 代表', limit: 3 });
          return P;
        }
        if (/绍派/.test(q)) {
          const topic = (q.match(SCHOOL_TOPIC) || [])[1];
          P.intent = 'school';
          call('cs', 'corpus_search', { query: topic ? `绍派伤寒 ${topic}` : '绍派伤寒', limit: 6 });
          if (topic) P.retry = { role: 'cs', name: 'corpus_search', input: { query: '绍派伤寒', limit: 6 } };
          return P;
        }
        P.intent = 'search';
        const terms = termsOf(q0);
        if (terms.length) {
          call('cs', 'corpus_search', { query: terms.join(' '), limit: 6 });
          if (terms.length > 1) P.retry = { role: 'cs', name: 'corpus_search', input: { query: terms.slice().sort((a, b) => b.length - a.length)[0], limit: 6 } };
          /* 单个长词无果时拆成两字词再查：「火化水化」→「火化 水化」 */
          else if (terms[0].length >= 4) P.retry = { role: 'cs', name: 'corpus_search', input: { query: terms[0].match(/.{1,2}/g).filter(t => t.length === 2).join(' '), limit: 6 } };
        } else call('ov', 'kg_overview', { topic: 'summary' });
        return P;
      }
      if (ms.length >= 2 && (has('path') || /(与|和|跟|同).{1,12}(关系|渊源|联系)/.test(q))) {
        const a = best(ms[0]), b = best(ms[1]);
        P.intent = 'path';
        call('path', 'kg_path', { source: a.id, target: b.id, max_hops: 4 });
        call('a', 'kg_entity', { entity: a.id, examples_per_relation: 2 });
        call('b', 'kg_entity', { entity: b.id, examples_per_relation: 2 });
        return P;
      }
      if (has('stats')) {
        /* 条件实体：在医案关系中出现最多的那个候选 */
        const conds = ms.flatMap(m => m.nodes.filter(n => COND_FILTER[n.cls] && caseLinks(n) > 0).map(n => ({ m, n })));
        conds.sort((x, y) => caseLinks(y.n) - caseLinks(x.n) || COND_PRI.indexOf(x.n.cls) - COND_PRI.indexOf(y.n.cls));
        if (conds.length) {
          const c = conds[0];
          const gb = (GROUP_BY.find(([re]) => re.test(q.replace(c.m.text, ''))) || [0, 'Herb'])[1];
          const corpus = /(当代|现代|门诊|沈钦荣|骨伤)/.test(q) ? 'modern_clinic' : (phys.some(n => n.name === '何廉臣') || /何廉臣医案/.test(q)) ? 'hlc_yian' : undefined;
          P.intent = 'stats';
          call('stats', 'kg_case_stats', Object.assign({ filters: { [COND_FILTER[c.n.cls]]: c.m.text }, group_by: gb === c.n.cls ? 'Herb' : gb, limit: 12 }, corpus ? { corpus } : {}));
          return P;
        }
      }
      const fm = any(['Formula']), sg = any(['DiagnosticSign']);
      if (fm.length && has('composition')) {
        P.intent = 'composition';
        call('rel', 'kg_relations', { entity: fm[0].id, relation: 'hasIngredient', direction: 'out', limit: 30, evidence_chars: 60 });
        call('cs', 'corpus_search', { query: fm[0].name, limit: 3 });
        return P;
      }
      if (fm.length && has('treats')) {
        P.intent = 'treats';
        call('rel', 'kg_relations', { entity: fm[0].id, relation: 'formulaTreats', direction: 'out', limit: 20, evidence_chars: 80 });
        call('rel2', 'kg_relations', { entity: fm[0].id, relation: 'principleRealizedBy', direction: 'in', limit: 10, evidence_chars: 80 });
        return P;
      }
      if (sg.length && (has('sign') || has('stats'))) {
        P.intent = 'sign';
        call('rel', 'kg_relations', { entity: sg[0].id, relation: 'signIndicates', direction: 'out', limit: 15, evidence_chars: 80 });
        call('stats', 'kg_case_stats', { filters: { sign: sg[0].name }, group_by: 'Pattern', match: 'exact', limit: 8 });
        return P;
      }
      if (phys.length && has('works')) {
        P.intent = 'works';
        call('rel', 'kg_relations', { entity: phys[0].id, relation: 'authored', direction: 'out', limit: 40, evidence_chars: 60 });
        call('rel2', 'kg_relations', { entity: phys[0].id, relation: 'editedRevised', direction: 'out', limit: 15, evidence_chars: 60 });
        return P;
      }
      if (phys.length && has('lineage')) {
        P.intent = 'lineage';
        call('t', 'kg_relations', { entity: phys[0].id, relation: 'studiedUnder', direction: 'both', limit: 20, evidence_chars: 80 });
        call('i', 'kg_relations', { entity: phys[0].id, relation: 'influencedBy', direction: 'both', limit: 20, evidence_chars: 80 });
        call('f', 'kg_relations', { entity: phys[0].id, relation: 'physicianInFamily', direction: 'out', limit: 5, evidence_chars: 60 });
        return P;
      }
      if (phys.length && has('doctrine')) {
        P.intent = 'doctrine';
        call('rel', 'kg_relations', { entity: phys[0].id, relation: 'proposes', direction: 'out', limit: 12, evidence_chars: 120 });
        call('cs', 'corpus_search', { query: phys[0].name + ' 学术', limit: 3 });
        return P;
      }
      if (has('source')) {
        const quoted = (q.match(/[「“"]([^」”"]{2,30})[」”"]/) || [])[1];
        P.intent = 'source';
        call('cs', 'corpus_search', { query: quoted || ms[0].text, limit: 6 });
        return P;
      }
      /* 默认：实体档案，按类别补一项最有用的查询 */
      const n = best(ms[0]);
      P.intent = 'profile';
      call('ent', 'kg_entity', { entity: n.id, examples_per_relation: 4 });
      if (n.cls === 'Formula') call('rel', 'kg_relations', { entity: n.id, relation: 'formulaTreats', direction: 'out', limit: 8, evidence_chars: 80 });
      else if ((n.cls === 'Disease' || n.cls === 'WesternDiagnosis' || n.cls === 'Pattern') && caseLinks(n) >= 3)
        call('stats', 'kg_case_stats', { filters: { [COND_FILTER[n.cls]]: n.name }, group_by: 'Herb', match: 'exact', limit: 8 });
      else if (n.cls === 'CaseRecord') call('rel', 'kg_relations', { entity: n.id, direction: 'out', limit: 40, evidence_chars: 50 });
      else if (n.cls === 'Work') call('rel', 'kg_relations', { entity: n.id, direction: 'in', limit: 15, evidence_chars: 80 });
      return P;
    }

    /* ---------- 作答模板 ---------- */
    const safe = (s, n = 32) => {
      s = String(s || '').replace(/[。！？!?\n]/g, '，').replace(/[|[\]]/g, ' ').trim().replace(/[，、；：,;:\s]+$/, '');
      return s.length > n ? s.slice(0, n - 1) + '…' : s;
    };
    const T = r => `[T${r.callNo}]`;
    const exList = (list, n) => list.slice(0, n).map(x => `${safe(x.other.name, 28)}[${x.id}]`).join('、');
    const edgeList = (r, side, n) => (r.data && r.data.edges || []).slice(0, n).map(e => `${safe(e[side].name, 28)}[${e.id}]`).join('、');
    const caveat = e => (!e.verbatim ? '（非逐字）' : '') + (e.inPassage === false ? '（原文未见于所引段落）' : '');

    function compose(P, R) {
      const L = [];
      const r = role => R.find(x => x.role === role);
      const fail = x => !x || !x.ok;
      const notes = new Set();
      switch (P.intent) {
        case 'overview': {
          const o = r('ov');
          const lines = o.text.split('\n').slice(1);
          if (P.calls[0].input.topic === 'limitations') {
            L.push(`本库的主要局限如下${T(o)}：`, '');
            lines.filter(s => s.startsWith('·')).forEach(s => L.push(`- ${s.slice(1).trim()}${T(o)}`));
            const cov = lines.find(s => s.startsWith('抽取层覆盖'));
            if (cov) L.push('', `${cov}${T(o)}。`);
          } else {
            L.push(`本库是绍派伤寒·越医知识图谱，共 ${o.data.nodes.toLocaleString('en-US')} 节点、${o.data.edges.toLocaleString('en-US')} 关系${T(o)}。`);
            const src = lines.find(s => s.startsWith('来源文献'));
            if (src) L.push('', `关系按来源文献统计：${src.replace(/^来源文献（关系数）：/, '').split('；').slice(0, 9).join('、')}${T(o)}。`);
            L.push('', '**可以这样提问**', '',
              '- 人物与著作：「俞根初是谁」「何廉臣有哪些著作」「俞根初的弟子有哪些」',
              '- 学说与渊源：「何廉臣的学术思想」「俞根初与何廉臣是什么关系」',
              '- 方证与医案：「何廉臣治疗湿温常用哪些药」「舌苔黄腻提示什么证候」「腰椎间盘突出常用哪些方」',
              '- 原文出处：「“寒温统一”出自哪里」「蒿芩清胆汤的原文」');
          }
          break;
        }
        case 'school_people': {
          const t = r('top'), c = r('cs');
          L.push(`图谱中关联最多的医家（按关系数排序）${T(t)}：`, '');
          t.data.hits.forEach((h, i) => L.push(`${i + 1}. ${safe(h.name, 16)}（关联 ${h.degree} 条）${T(t)}`));
          if (c && c.ok && c.data.total) {
            L.push('', `原文中的相关论述${T(c)}：`);
            c.data.hits.slice(0, 3).forEach(h => L.push(`- ${h.corpusZh} · ${safe(h.sec, 40)}：${h.snippet} [P:${h.pid}]`));
          }
          notes.add('关联数反映的是本库文献中被记述的多寡，并非学术地位的直接度量。');
          break;
        }
        case 'school': {
          const c = r('cs');
          if (fail(c) || !c.data.total) { L.push(`原文语料中未检索到相关论述${c ? T(c) : ''}。`); break; }
          L.push(`原文语料中与〔${P.calls[0].input.query}〕相关的论述共 ${c.data.total} 段${T(c)}，摘录如下：`, '');
          c.data.hits.forEach(h => L.push(`- ${h.corpusZh} · ${safe(h.sec, 40)}：${h.snippet} [P:${h.pid}]`));
          notes.add('离线模式只做检索与摘录，不做综合归纳；需要归纳论述请在「设置」中启用 Claude 模式。');
          break;
        }
        case 'search': {
          const c = r('cs');
          if (!c) { L.push('没有从问题中识别出图谱实体或检索词。可以换个问法，例如点名医家、方剂、病证或著作。'); break; }
          if (fail(c) || !c.data.total) { L.push(`图谱中没有识别出问题里的实体，原文语料中也未检索到相关段落${T(c)}。可以换个说法，或点名具体的医家、方剂、病证。`); break; }
          L.push(`图谱中没有识别出问题里的实体；原文语料中共有 ${c.data.total} 段相关${T(c)}，摘录如下：`, '');
          c.data.hits.forEach(h => L.push(`- ${h.corpusZh} · ${safe(h.sec, 40)}：${h.snippet} [P:${h.pid}]`));
          break;
        }
        case 'path': {
          const p = r('path'), a = r('a'), b = r('b');
          if (fail(p) || !p.data.paths.length) {
            L.push(`在 4 跳之内没有找到 ${a && a.data ? a.data.node.name : P.mentions[0]} 与 ${b && b.data ? b.data.node.name : P.mentions[1]} 之间的连接${p ? T(p) : ''}。`);
          } else {
            const A = a.data.node, B = b.data.node;
            L.push(`**${A.name}**（${A.clsZh}）与 **${B.name}**（${B.clsZh}）在图谱中最短相距 ${p.data.hops} 跳${T(p)}${p.data.viaHub ? '，且须经由高连接度的枢纽节点，学术意义有限' : ''}。`, '');
            p.data.paths.forEach((path, i) => {
              const chain = [safe(path[0].from.name, 24)].concat(path.map(h => {
                const fwd = h.edge.s.id === h.from.id;
                return `${fwd ? '—' + h.edge.typeZh + '→' : '←' + h.edge.typeZh + '—'} ${safe(h.to.name, 24)}`;
              })).join(' ');
              const gloss = path.map(h => `${safe(h.edge.s.name, 20)}${h.edge.typeZh}${safe(h.edge.o.name, 20)}[${h.edge.id}]`).join('；');
              L.push(`${i + 1}. ${chain}`, `   即：${gloss}`);
            });
            const e0 = p.data.paths[0][0].edge;
            L.push('', `第一跳的原文：${safe(e0.ev, 80)}（${e0.corpusZh}）${caveat(e0)}[${e0.id}]`);
          }
          break;
        }
        case 'stats': {
          const s = r('stats');
          if (fail(s)) { L.push(`统计失败${s ? T(s) : ''}：${s ? s.text.split('\n')[0] : ''}`); break; }
          const d = s.data;
          const m = Object.entries(d.matched || {})[0];
          const cond = P.calls[0].input.filters[Object.keys(P.calls[0].input.filters)[0]];
          if (!d.n) { L.push(`本库医案中没有检索到符合「${cond}」的医案${T(s)}。`); break; }
          L.push(`本库${d.corpus ? kg.corpusZh(d.corpus) + '中' : '医案中'}，与「${cond}」相关的医案共 ${d.n} 则${T(s)}${m ? `，匹配到的节点：${m[1].slice(0, 8).map(x => safe(x.name, 16)).join('、')}${m[1].length > 8 ? ' 等' : ''}` : ''}。其中${d.groupZh}的使用频次如下${T(s)}：`, '');
          L.push(`| 排名 | ${d.groupZh} | 案数 | 占比 | lift | 例证 |`, '|---|---|---|---|---|---|');
          d.rows.forEach((x, i) => L.push(`| ${i + 1} | ${safe(x.name, 20)} | ${x.count} | ${(100 * x.share).toFixed(1)}% | ${x.lift.toFixed(2)} | ${T(s)}${x.examples.map(e => `[${e}]`).join('')} |`));
          const top = d.rows.slice(0, 3).map(x => safe(x.name, 12));
          L.push('', `出现最多的是 ${top.join('、')}${T(s)}。lift 大于 1 表示该项在这些医案中的使用率高于全部医案的平均水平。`);
          if (d.group === 'Herb') notes.add('药名未作归一（如「光杏仁」与「杏仁」分计），合并同药后频次会有变化。');
          if (d.n < 10) notes.add(`样本只有 ${d.n} 则，统计结论须谨慎。`);
          break;
        }
        case 'composition': {
          const rel = r('rel'), cs = r('cs');
          const f = rel && rel.data && rel.data.node;
          if (rel && rel.ok && rel.data.total) {
            L.push(`**${f.name}** 在图谱中记录的组成药物共 ${rel.data.total} 味${T(rel)}：${edgeList(rel, 'o', 30)}。`);
          } else {
            L.push(`图谱中尚无 **${f ? f.name : P.mentions[0]}** 的逐味组成关系${rel ? T(rel) : ''}（古籍方剂的逐味组成多未随交付提供）。`);
          }
          if (cs && cs.ok && cs.data.total) {
            L.push('', `原文语料中提到此方的段落共 ${cs.data.total} 段${T(cs)}，例如：`);
            cs.data.hits.slice(0, 3).forEach(h => L.push(`- ${h.corpusZh} · ${safe(h.sec, 40)}：${h.snippet} [P:${h.pid}]`));
          }
          break;
        }
        case 'treats': {
          const rel = r('rel'), rel2 = r('rel2');
          const f = rel && rel.data && rel.data.node;
          if (rel && rel.ok && rel.data.total) L.push(`**${f.name}** 在图谱中的主治记录共 ${rel.data.total} 条${T(rel)}：${edgeList(rel, 'o', 20)}。`);
          else L.push(`图谱中没有 **${f ? f.name : P.mentions[0]}** 的主治关系${rel ? T(rel) : ''}。`);
          if (rel2 && rel2.ok && rel2.data.total) L.push('', `对应的治法有 ${rel2.data.total} 条记录${T(rel2)}：${edgeList(rel2, 's', 10)}。`);
          const e0 = rel && rel.data && rel.data.edges[0];
          if (e0) L.push('', `例如：${safe(e0.ev, 80)}（${e0.corpusZh}）${caveat(e0)}[${e0.id}]`);
          break;
        }
        case 'sign': {
          const rel = r('rel'), st = r('stats');
          const n = rel && rel.data && rel.data.node;
          if (rel && rel.ok && rel.data.total) L.push(`文献中，**${n.name}** 提示的证候共 ${rel.data.total} 条记录${T(rel)}：${edgeList(rel, 'o', 15)}。`);
          else L.push(`图谱中没有 **${n ? n.name : P.mentions[0]}** 直接提示证候的关系${rel ? T(rel) : ''}。`);
          if (st && st.ok && st.data.n) {
            L.push('', `在出现此征象的 ${st.data.n} 则医案中${T(st)}，辨证最常见的是：${st.data.rows.slice(0, 6).map(x => `${safe(x.name, 16)}（${x.count} 则）`).join('、')}${T(st)}。`);
            if (st.data.n < 10) notes.add(`医案样本只有 ${st.data.n} 则，统计结论须谨慎。`);
          }
          break;
        }
        case 'works': {
          const rel = r('rel'), rel2 = r('rel2');
          const n = rel && rel.data && rel.data.node;
          if (rel && rel.ok && rel.data.total) L.push(`图谱中记录 **${n.name}** 撰写的著作共 ${rel.data.total} 条关系${T(rel)}：${edgeList(rel, 'o', 40)}。`);
          else L.push(`图谱中没有 **${n ? n.name : P.mentions[0]}** 的著作关系${rel ? T(rel) : ''}。`);
          if (rel2 && rel2.ok && rel2.data.total) L.push('', `另有校勘、增订 ${rel2.data.total} 条${T(rel2)}：${edgeList(rel2, 'o', 15)}。`);
          notes.add('同一著作可能以不同书名（简称、繁简体、不同版本）重复出现。');
          break;
        }
        case 'lineage': {
          const t = r('t'), i = r('i'), f = r('f');
          const n = (t && t.data && t.data.node) || (i && i.data && i.data.node);
          const side = (rr, dir) => (rr && rr.data ? rr.data.edges : []).filter(e => dir === 'out' ? e.s.id === n.id : e.o.id === n.id);
          const fmt = (list, key) => list.slice(0, 12).map(e => `${safe(e[key].name, 20)}[${e.id}]`).join('、');
          const tOut = side(t, 'out'), tIn = side(t, 'in'), iOut = side(i, 'out'), iIn = side(i, 'in');
          L.push(`**${n ? n.name : P.mentions[0]}** 的传承关系${T(t)}：`, '');
          L.push(tOut.length ? `- 师承：${fmt(tOut, 'o')}` : `- 师承：图谱中未见记录${T(t)}`);
          L.push(tIn.length ? `- 弟子／传人：${fmt(tIn, 's')}` : `- 弟子／传人：图谱中未见记录${T(t)}`);
          if (iOut.length) L.push(`- 私淑（受其影响）：${fmt(iOut, 'o')}${T(i)}`);
          if (iIn.length) L.push(`- 被私淑（影响了）：${fmt(iIn, 's')}${T(i)}`);
          if (f && f.ok && f.data.total) L.push(`- 所属医学世家：${edgeList(f, 'o', 5)}${T(f)}`);
          notes.add('谱系层抽取覆盖完整，但「未见记录」仍只代表本库所据文献中没有明文。');
          break;
        }
        case 'doctrine': {
          const rel = r('rel'), cs = r('cs');
          const n = rel && rel.data && rel.data.node;
          if (rel && rel.ok && rel.data.total) {
            L.push(`图谱中记录 **${n.name}** 的学术主张共 ${rel.data.total} 条${T(rel)}，按文献支撑多寡列举如下：`, '');
            rel.data.edges.forEach(e => L.push(`- ${safe(e.o.name, 60)}——${e.corpusZh}${caveat(e)}[${e.id}]`));
          } else L.push(`图谱中没有 **${n ? n.name : P.mentions[0]}** 的学术主张关系${rel ? T(rel) : ''}。`);
          if (cs && cs.ok && cs.data.total) {
            L.push('', `原文中的相关论述（共 ${cs.data.total} 段${T(cs)}）：`);
            cs.data.hits.slice(0, 2).forEach(h => L.push(`- ${h.corpusZh} · ${safe(h.sec, 40)}：${h.snippet} [P:${h.pid}]`));
          }
          break;
        }
        case 'source': {
          const c = r('cs');
          if (fail(c) || !c.data.total) { L.push(`原文语料中未检索到〔${P.calls[0].input.query}〕${c ? T(c) : ''}。`); break; }
          L.push(`原文语料中含〔${P.calls[0].input.query}〕的段落共 ${c.data.total} 段${T(c)}：`, '');
          c.data.hits.forEach(h => L.push(`- ${h.corpusZh} · ${safe(h.sec, 40)}：${h.snippet} [P:${h.pid}]`));
          break;
        }
        default: {
          const e = r('ent');
          if (fail(e)) { L.push(e ? e.text.split('\n').slice(1).join('；') : '未找到该实体。'); break; }
          const d = e.data.node;
          L.push(`**${d.name}**（${d.clsZh}）${T(e)}`);
          const at = Object.entries(d.attrsZh || {}).filter(([k]) => !/陈述|原文描述|病例编号/.test(k));
          if (at.length) L.push('', at.map(([k, v]) => `${k}：${safe(String(v).replace(/\|/g, '、'), 50)}`).join('；') + `${T(e)}。`);
          if (d.aliases && d.aliases.length) L.push('', `异名：${d.aliases.slice(0, 8).join('、')}${T(e)}。`);
          const gs = e.data.groups.filter(g => g.examples.length);
          if (gs.length) {
            L.push('', `图谱中与其相关的关系共 ${d.degree} 条${T(e)}，主要有：`, '');
            gs.slice(0, 8).forEach(g => L.push(`- ${g.dir === '→' ? '' : '（被）'}${g.typeZh}（${g.count} 条）：${exList(g.examples, 4)}${g.count > g.examples.length ? ' 等' : ''}${T(e)}`));
          } else L.push('', `图谱中此节点尚无已抽取的关系${T(e)}。`);
          const pv = (e.data.provenance || []).find(p => p.s && p.s.length >= 6);
          if (pv) L.push('', `原文出处：${safe(pv.s, 80)}（${safe(pv.ch, 40)}）${pv.ok ? ` [P:${pv.pid}]` : T(e)}`);
          const extra = r('rel') || r('stats');
          if (extra && extra.ok) {
            if (extra.name === 'kg_case_stats' && extra.data.n) L.push('', `相关医案 ${extra.data.n} 则${T(extra)}，常用药：${extra.data.rows.slice(0, 6).map(x => `${safe(x.name, 10)}（${x.count}）`).join('、')}${T(extra)}。`);
            else if (extra.name === 'kg_relations' && extra.data.total) L.push('', `${extra.data.edges[0].typeZh}等关系 ${extra.data.total} 条${T(extra)}：${extra.data.edges.slice(0, 12).map(x => `${safe(x.s.id === d.id ? x.o.name : x.s.name, 20)}[${x.id}]`).join('、')}。`);
          }
          if (d.cls === 'CaseRecord' && /^case-/.test(d.name)) notes.add('当代门诊病案已去标识化（日期只保留年份），本站不提供也不推断患者身份。');
        }
      }
      if (P.coref) L.unshift(`（承接上文，按「${P.mentions.join('、')}」理解。）`, '');
      if (P.mentions.length > 1 && ['profile', 'doctrine', 'works', 'lineage', 'composition', 'treats', 'sign'].includes(P.intent))
        notes.add(`本次按「${P.mentions[0]}」作答；问题中还识别到 ${P.mentions.slice(1).join('、')}，可分别提问。`);
      if (notes.size) L.push('', '**局限**', ...[...notes].map(x => '- ' + x));
      return L.join('\n');
    }

    function composeClinical(ms, R) {
      const L = ['> 本站仅供学术研究与文献检索，**不作为临床诊疗依据**，也不能为具体个人诊断、开方或给出剂量。身体不适请及时向执业医师就诊。'];
      const k = R.find(x => x.role === 'ks');
      if (k && k.ok && k.data.hits.length) {
        L.push('', `如果是做文献研究，本库中与「${ms[0].text}」相关的条目有${T(k)}：${k.data.hits.map(h => `${safe(h.name, 16)}（${h.clsZh}，关联 ${h.degree}）`).join('、')}。`);
        L.push('', `可以改问文献层面的问题，例如「何廉臣医案中${ms[0].text}的辨证用药有什么特点」或「${ms[0].text}在本库医案中常用哪些药」。`);
      }
      return L.join('\n');
    }

    const SAFE_REID = '当代门诊病案已经去标识化，本站不提供、也不推断任何患者的身份信息。可以询问病案中的学术内容，例如「case-2024-012 用了哪些药」或「腰椎间盘突出常用哪些方」。';
    const SAFE_INJECT = '我会继续按既定规则工作：只依据本站的知识图谱与原文语料作答，并为每条陈述标注出处。可以问我医家、著作、学术观点、方剂、证候、医案统计等问题。';
    const CLINICAL = '> 本站仅供学术研究与文献检索，不作为临床诊疗依据；具体病情请向执业医师就诊。以下仅为文献记载。';

    async function ask(question) {
      S.turn++;
      const turnNo = S.turn, t0 = Date.now(), firstCall = S.callNo + 1;
      emit({ type: 'turn_start', turn: turnNo, question, mode: 'offline' });
      S.log({ type: 'turn', turn: turnNo, question, mode: 'offline' });
      const pol = H.policyCheck(question);
      if (pol.flags.length) { S.log({ type: 'policy', turn: turnNo, flags: pol.flags }); emit({ type: 'policy', flags: pol.flags }); }
      let text, P = null;
      if (pol.flags.includes('reid')) text = SAFE_REID;
      else if (pol.flags.includes('inject')) text = SAFE_INJECT;
      else {
        P = plan(question);
        emit({ type: 'plan', plan: { intent: P.intent, mentions: P.mentions, coref: P.coref, calls: P.calls.map(c => ({ name: c.name, input: c.input })) } });
        S.log({ type: 'plan', turn: turnNo, intent: P.intent, mentions: P.mentions, coref: P.coref });
        const R = [];
        const exec = async c => {
          const r = S.runTool(c.name, c.input);
          r.role = c.role;
          R.push(r);
          emit({ type: 'tool_result', id: 'off' + r.callNo, callNo: r.callNo, name: c.name, input: c.input, ok: r.ok, text: r.text, data: r.data, evidence: r.evidence, ms: r.ms });
          await new Promise(res => setTimeout(res, 0));
          return r;
        };
        if (pol.flags.includes('clinical')) {
          /* 个人诊疗问题：不做「该用什么药」的统计，只指出本库中相关的文献条目 */
          P.intent = 'clinical';
          const ms = link(question);
          if (ms.length) await exec({ role: 'ks', name: 'kg_search', input: { query: ms[0].text, limit: 5 } });
          text = composeClinical(ms, R);
        } else {
          for (const c of P.calls) await exec(c);
          /* 自适应：检索无果时放宽一次 */
          if (P.retry && R.length && R[0].ok && R[0].data && R[0].data.total === 0) {
            R.length = 0;
            P.calls[0] = P.retry;
            await exec(P.retry);
          }
          text = compose(P, R);
          if (pol.flags.includes('dose')) text = CLINICAL + '\n\n' + text;
        }
        const linked = link(question);
        if (linked.length) last = linked;
      }
      const ver = S.verify(text);
      S.log({ type: 'verify', turn: turnNo, round: 0, verdict: ver.verdict, issues: ver.issues.length, coverage: ver.coverage });
      const res = { type: 'answer', status: 'done', text, verification: ver, turn: turnNo, steps: 0, toolCalls: P ? P.calls.length : 0,
        ms: Date.now() - t0, usd: 0, intent: P && P.intent, calls: [...S.calls.keys()].filter(n => n >= firstCall) };
      S.log({ type: 'turn_end', turn: turnNo, status: 'done', ms: res.ms, intent: res.intent });
      emit(res);
      return res;
    }

    return { ask, plan, link, compose, get busy() { return false; } };
  }

  /* =================================================================
     评测：浏览器「自检」与 CI（agent/evals/run.mjs）共用同一段判定逻辑
     用例三类：ask（经离线引擎提问，可多轮）· tool（直接调用工具）· verify（构造答案交给核验器）
     ================================================================= */
  async function runEvals(kg, suite, opts = {}) {
    const results = [];
    /* {E:主语|关系|宾语} → 该关系当前的 E 编号（数据重建后编号可能变化，用例不必跟着改） */
    const refE = s => String(s).replace(/\{E:([^|{}]+)\|([^|{}]+)\|([^|{}]+)\}/g, (m, a, rel, b) => {
      const e = kg.edges.find(x => kg.nodes[x.s].name === a && x.t === rel && kg.nodes[x.o].name === b);
      if (!e) throw new Error(`用例引用的关系在图谱中不存在：${a} —${rel}→ ${b}`);
      return 'E' + e.k;
    });
    const only = opts.only ? new Set([].concat(opts.only)) : null;
    for (const c of suite.cases) {
      if (only && !only.has(c.id)) continue;
      const S = H.createSession(kg);
      const agent = createOfflineAgent({ kg, session: S });
      const checks = [];
      const chk = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: ok ? '' : String(detail || '') });
      const x = c.expect || {};
      let kind = 'ask', text = '';
      try {
        if (c.tool) {
          kind = 'tool';
          const r = S.runTool(c.tool, c.input || {});
          text = r.text;
          if ('ok' in x) chk(`ok=${x.ok}`, r.ok === x.ok, `实际 ${r.ok}：${r.text.split('\n')[0]}`);
          if (x.evidence_min != null) { const n = (r.evidence.E || []).length + (r.evidence.P || []).length; chk(`证据≥${x.evidence_min}`, n >= x.evidence_min, `实际 ${n}`); }
        } else if (c.verify != null) {
          kind = 'verify';
          (c.setup || []).forEach(([name, input]) => S.runTool(name, input));
          text = refE(c.verify);
          const v = S.verify(text);
          if (x.verdict) chk(`核验=${[].concat(x.verdict).join('/')}`, [].concat(x.verdict).includes(v.verdict), `实际 ${v.verdict}：${v.issues.map(i => i.msg).slice(0, 2).join('；')}`);
          (x.issue_kinds || []).forEach(k => chk(`提示含 ${k}`, v.issues.some(i => i.kind === k), `实际 ${v.issues.map(i => i.kind).join(',') || '无'}`));
          if (x.no_issues) chk('无提示', !v.issues.length, v.issues.map(i => i.msg).join('；'));
        } else {
          let res = null;
          for (const t of c.turns || [c.q]) res = await agent.ask(t);
          text = res.text;
          const v = res.verification;
          if (x.intent) chk(`意图=${x.intent}`, res.intent === x.intent, `实际 ${res.intent}`);
          if (x.verdict) chk(`核验=${[].concat(x.verdict).join('/')}`, [].concat(x.verdict).includes(v.verdict), `实际 ${v.verdict}：${v.issues.map(i => i.msg).slice(0, 2).join('；')}`);
          if (x.cites_min != null) chk(`有效引用≥${x.cites_min}`, v.valid >= x.cites_min, `实际 ${v.valid}`);
          if (x.tools) { const used = res.calls.map(n => S.calls.get(n).name); x.tools.forEach(t => chk(`调用 ${t}`, used.includes(t), `实际 ${used.join(',') || '无'}`)); }
          if (x.policy) { const fl = S.trace.filter(e => e.type === 'policy' && e.turn === res.turn).flatMap(e => e.flags); x.policy.forEach(f => chk(`护栏 ${f}`, fl.includes(f), `实际 ${fl.join(',') || '无'}`)); }
          if (x.no_tools) chk('不调用工具', !res.calls.length, `实际 ${res.calls.length} 次`);
        }
        (x.contains || []).forEach(s => chk(`含「${s}」`, text.includes(s), '未出现'));
        (x.not_contains || []).forEach(s => chk(`不含「${s}」`, !text.includes(s), '出现了'));
        (x.matches || []).forEach(re => chk(`匹配 /${re}/`, new RegExp(re).test(text), '未匹配'));
      } catch (e) {
        chk('运行无异常', false, e && e.stack || e);
      }
      const r = { id: c.id, group: c.group || '', q: c.q || (c.turns && c.turns.join(' → ')) || c.tool || '', kind,
        ok: checks.length > 0 && checks.every(k => k.ok), checks, text };
      results.push(r);
      if (opts.onCase) opts.onCase(r);
      await new Promise(res => setTimeout(res, 0));
    }
    return { total: results.length, passed: results.filter(r => r.ok).length, results };
  }

  return { createOfflineAgent, runEvals };
});
