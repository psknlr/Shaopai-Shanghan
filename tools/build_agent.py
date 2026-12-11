#!/usr/bin/env python3
"""
生成 agent.html「绍派伤寒 · 研学智能体」。

  python3 tools/build_agent.py            # 生成 agent.html
  python3 tools/build_agent.py --check    # 只校验：agent.html 是否与 data/ 与 agent/src/ 一致（CI 用）

页面与站点其余部分一样是零外链单文件：模板 agent/src/page.html，
内联 agent/src/*.js、agent/vendor/anthropic-sdk.min.js（官方 @anthropic-ai/sdk 的浏览器打包），
以及两段 JSON——列式编码的图谱与语料（<script id="kg">）、评测集（<script id="evals">）。

图谱载荷与 explorer.html 同源（build_payload.compact），为体积改作列式 + 字典编码：
章节路径、类名、关系名、来源文献键、层名各存一份字典，关系端点存节点下标。
关系的证据编号 E{k} 即其在载荷中的下标——同一份 data/ 重建时稳定不变。

build_payload.py 末尾会自动调用本脚本，改数据后只需运行那一个命令。
"""
import hashlib, json, re, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / 'data'
AGENT = ROOT / 'agent'
SRC = AGENT / 'src'
OUT = ROOT / 'agent.html'
sys.path.insert(0, str(Path(__file__).resolve().parent))

PV_CAP = 2            # 每节点内嵌的出处条数（关系本身已带原文，节点出处主要服务于孤点）
JS_FILES = ['kg-tools.js', 'harness.js', 'planner.js', 'ui.js']
SDK_FILE = AGENT / 'vendor' / 'anthropic-sdk.min.js'
EVALS_FILE = AGENT / 'evals' / 'cases.json'

META_KEYS = ('title', 'source_book', 'corpora', 'engines', 'ontology_version', 'year', 'layers', 'layers_zh', 'layer_coverage', 'coverage_note',
             'corpora_zh', 'engine_by_layer', 'agreement', 'cross_validation', 'publisher', 'publisher_url',
             'imported_at', 'n_nodes', 'n_edges')

# 《何廉臣医案》底本转换遗留的目录超链接行（「HYPERLINK \l _Toc… 案35 … PAGEREF _Toc… \h 20」）
TOC_LINE = re.compile(r'^\s*HYPERLINK\s+\\l\s+_Toc\d+.*?PAGEREF\s+_Toc\d+\s+\\h\s+\d+\s*$', re.M)


def clean_text(s):
    s = TOC_LINE.sub('', s or '')
    s = re.sub(r'\n{3,}', '\n\n', s).strip()
    return s or '（此段只有目录残留，已略）'


def passages():
    """两份语料合为一张表：pid、来源文献键、章节、正文。《绍派伤寒》专著的参考文献段略去。"""
    from import_upstream import corpus_of
    rows = []
    cy = json.loads((DATA / 'corpus_yueyi.json').read_text(encoding='utf-8'))
    for p in cy['passages']:
        sec = re.sub(r'\t\d+$', '', p.get('section') or '').strip()
        sub = (p.get('subsection') or '').strip()
        path = ' / '.join(x for x in (p.get('source') or '', sec, sub) if x)
        rows.append((p['pid'], corpus_of(p.get('source') or ''), path, clean_text(p['text'])))
    cs = json.loads((DATA / 'corpus_shaopai.json').read_text(encoding='utf-8'))
    for p in cs['passages']:
        if p.get('is_reference'):
            continue
        rows.append((p['id'], 'shaopai', p.get('chapter_path') or '', clean_text(p['text'])))
    return rows


def encode(payload):
    """explorer 的紧凑载荷 → 列式编码。解码见 agent/src/kg-tools.js: decode()。"""
    meta = {k: payload['meta'][k] for k in META_KEYS if k in payload['meta']}
    nodes, edges = payload['nodes'], payload['edges']
    cls = sorted({n['c'] for n in nodes})
    rel = sorted({e['t'] for e in edges})
    cps = sorted({e['cp'] for e in edges if e.get('cp')} | set(meta.get('corpora_zh', {})))
    lays = [l for l in meta.get('layers', [])] + sorted({e['l'] for e in edges} - set(meta.get('layers', [])))
    chap, chap_idx = [], {}

    def ci(s):
        s = s or ''
        if s not in chap_idx:
            chap_idx[s] = len(chap)
            chap.append(s)
        return chap_idx[s]

    nidx = {n['i']: k for k, n in enumerate(nodes)}
    N = {'i': [], 'n': [], 'c': [], 'm': [], 'pvn': [], 'a': {}, 'at': {}, 'pv': {}}
    for k, n in enumerate(nodes):
        N['i'].append(n['i']); N['n'].append(n['n']); N['c'].append(cls.index(n['c']))
        N['m'].append(n.get('m', 0)); N['pvn'].append(n.get('pvn', 0))
        if n.get('a'):
            N['a'][str(k)] = n['a']
        if n.get('at'):
            N['at'][str(k)] = n['at']
        pv = [[p.get('s', ''), ci(p.get('c')), p.get('p', ''), 0 if p.get('v') is False else 1]
              for p in (n.get('pv') or [])[:PV_CAP]]
        if pv:
            N['pv'][str(k)] = pv

    E = {'s': [], 'o': [], 't': [], 'n': [], 'l': [], 'cp': [], 'ev': [], 'ch': [], 'pid': [],
         'nv': [], 'ip': [], 'en': {}, 'x': {}}
    for k, e in enumerate(edges):
        E['s'].append(nidx[e['s']]); E['o'].append(nidx[e['o']]); E['t'].append(rel.index(e['t']))
        E['n'].append(e.get('n', 1)); E['l'].append(lays.index(e['l']) if e.get('l') in lays else -1)
        E['cp'].append(cps.index(e['cp']) if e.get('cp') in cps else -1)
        E['ev'].append(e.get('ev', '')); E['ch'].append(ci(e.get('ch'))); E['pid'].append(e.get('pid', ''))
        if not e.get('v', True):
            E['nv'].append(k)                      # 只列「上游标为非逐字」者
        if e.get('ip') == 0:
            E['ip'].append(k)                      # 独立核验：原文未见于所引段落
        if e.get('en'):
            E['en'][str(k)] = e['en']
        x = {kk: e[kk] for kk in ('d', 'dn', 'r', 'cd') if e.get(kk)}
        if x:
            E['x'][str(k)] = x

    rows = passages()
    srcs = sorted({r[1] for r in rows})
    P = {'id': [r[0] for r in rows], 'cp': [srcs.index(r[1]) for r in rows],
         'sec': [r[2] for r in rows], 'tx': [r[3] for r in rows], 'cps': srcs}

    onto_src = payload['onto']
    return {'v': 1, 'meta': meta,
            'onto': {'classes': onto_src['classes'], 'props': onto_src['props']},
            'cls': cls, 'rel': rel, 'cps': cps, 'lays': lays, 'chap': chap,
            'N': N, 'E': E, 'P': P}


SDK_BANNER = ('/*! @anthropic-ai/sdk 1.19.0 · Apache-2.0 · 浏览器打包，未改动代码。'
              '来源、复现方法与第三方许可证见 agent/vendor/README.md、agent/vendor/THIRD_PARTY_LICENSES.txt */\n')

# HTML 解析器在 <script> 内仍会识别「</script」与「<!-- … <script」（后者会让下一个 </script> 失效）
SCRIPT_HAZARD = re.compile(r'</script|<!--|<script', re.I)


def _json(obj):
    s = json.dumps(obj, ensure_ascii=False, separators=(',', ':'))
    # JSON 字符串里把「<」改写为 \u003c 语义不变，只针对三种危险序列，其余原样
    return SCRIPT_HAZARD.sub(lambda m: '\\u003c' + m.group(0)[1:], s)


def _js(path):
    s = path.read_text(encoding='utf-8')
    m = SCRIPT_HAZARD.search(s)
    if m:
        line = s.count('\n', 0, m.start()) + 1
        sys.exit(f'{path}:{line}: 源码中出现「{m.group(0)}」，内联进 <script> 后会破坏页面结构')
    return s


# 模板占位符：一次替换完成，内联进来的代码与数据不会再被扫描
PLACEHOLDER = re.compile(r'<!--@(?:sdk|json:[\w-]+|js:[\w.-]+)-->|\{\{[A-Z_]+\}\}')


def render(payload):
    tpl = (SRC / 'page.html').read_text(encoding='utf-8')
    kg = encode(payload)
    evals = json.loads(EVALS_FILE.read_text(encoding='utf-8'))
    kg_json, ev_json = _json(kg), _json(evals)
    sdk = _js(SDK_FILE)
    js = {name: _js(SRC / name) for name in JS_FILES}

    h = hashlib.sha256()
    for part in (tpl, kg_json, ev_json, sdk, *js.values()):
        h.update(part.encode())
    build = h.hexdigest()[:12]

    reps = {
        '<!--@sdk-->': f'<script>{SDK_BANNER}{sdk}</script>',
        '<!--@json:kg-->': f'<script id="kg" type="application/json">{kg_json}</script>',
        '<!--@json:evals-->': f'<script id="evals" type="application/json">{ev_json}</script>',
        '{{BUILD}}': build,
        '{{N_NODES}}': f'{len(payload["nodes"]):,}',
        '{{N_EDGES}}': f'{len(payload["edges"]):,}',
        '{{N_PASSAGES}}': f'{len(kg["P"]["id"]):,}',
    }
    for name, code in js.items():
        reps[f'<!--@js:{name}-->'] = f'<script>\n{code}\n</script>'
    found = PLACEHOLDER.findall(tpl)
    missing = [k for k in reps if k not in found]
    unknown = sorted({k for k in found if k not in reps})
    if missing or unknown:
        sys.exit(f'agent/src/page.html 占位符不匹配：缺少 {missing}，未识别 {unknown}')
    js_once = [k for k in reps if k.startswith('<!--@') and found.count(k) != 1]
    if js_once:
        sys.exit(f'agent/src/page.html 中这些占位符应恰好出现一次：{js_once}')
    return PLACEHOLDER.sub(lambda m: reps[m.group(0)], tpl), kg, build


def build(payload=None, check=False):
    if payload is None:
        from build_payload import load, layout_new, compact
        kg, pos, comp = load()
        pos, n_new = layout_new(kg, pos)
        if n_new:
            sys.exit('有节点缺坐标：请先运行 tools/build_payload.py（它会补布局并自动调用本脚本）')
        payload = compact(kg, pos, comp)
    html, kg, build_id = render(payload)
    size = len(html.encode())
    if check:
        cur = OUT.read_text(encoding='utf-8') if OUT.exists() else ''
        if cur != html:
            sys.exit('agent.html 与 data/ 或 agent/src/ 不一致：请运行 python3 tools/build_agent.py 并提交结果')
        print(f'agent.html 一致（build {build_id}，{size / 1024 / 1024:.2f} MB）')
        return
    OUT.write_text(html, encoding='utf-8')
    print(f'agent.html（研学智能体）：节点 {len(kg["N"]["i"]):,}  关系 {len(kg["E"]["s"]):,}'
          f'  语料 {len(kg["P"]["id"]):,} 段  {size / 1024 / 1024:.2f} MB  build {build_id}')


if __name__ == '__main__':
    build(check='--check' in sys.argv[1:])
