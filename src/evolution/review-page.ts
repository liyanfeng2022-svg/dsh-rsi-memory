/**
 * Stage 2 human review page: one self-contained local HTML file listing every pending patch
 * with its evidence and zero-token backtest, plus approve / edit / reject controls.
 *
 * The page embeds session-derived text (commands, paths, user feedback), so it is written to
 * `<rsiDir>/review/` for local viewing only and never published. Decisions are kept in the
 * browser's localStorage and exported as `review-decisions.json`, which becomes the human
 * baseline for Stage 3 automatic validation.
 */

import type { PendingPatchRecord } from '../types.ts'
import type { PatchBacktest } from './backtest.ts'

export interface ReviewItem {
  record: PendingPatchRecord
  backtest?: PatchBacktest
  flags: string[]
}

/** Signature for a guard is a broad match on clean calls; above this share it is flagged. */
const BROAD_CLEAN_SHARE = 0.8
const BROAD_MIN_MATCHES = 10

/** Automatic warnings shown on a patch card, derived from its backtest. */
export function deriveReviewFlags(record: PendingPatchRecord, bt: PatchBacktest | undefined): string[] {
  const flags: string[] = []
  if (!bt) return flags
  const { dev, test } = bt.splits
  if (bt.pattern) {
    if (dev.clusterEpisodes > 0 && dev.clusterEpisodesCaught === 0) {
      flags.push(`签名没有命中自己的证据：开发集里本簇 ${dev.clusterEpisodes} 次摩擦，一次都没匹配上`)
    }
    const matched = dev.matched + test.matched
    const clean = dev.matchedClean + test.matchedClean
    if (bt.pattern.source === 'guard' && clean > 0) {
      flags.push(`作为 guard 会误拦 ${clean} 次正常调用（开发集 ${dev.matchedClean}，测试集 ${test.matchedClean}）`)
    } else if (matched >= BROAD_MIN_MATCHES && clean / matched > BROAD_CLEAN_SHARE) {
      flags.push(`签名过宽：${matched} 次匹配里 ${clean} 次是正常调用`)
    }
  } else if (bt.patternNote) {
    flags.push(`无法回测：${bt.patternNote}`)
  }
  if (test.clusterEpisodes === 0) {
    flags.push('测试集中没有复发：可能是一次性问题，或适用面很小')
  }
  if (record.conflictingExistingEntry) {
    flags.push('与已有条目冲突，合入前请对照')
  }
  if (record.patch.conflictsWith) {
    flags.push(`与外部记忆冲突（${record.patch.conflictsWith}），需人工确认后再合入`)
  }
  return flags
}

export function buildReviewItems(
  records: readonly PendingPatchRecord[],
  backtests: readonly PatchBacktest[],
): ReviewItem[] {
  const byId = new Map(backtests.map(b => [b.patchId, b]))
  return records.map(record => {
    const backtest = byId.get(record.id)
    return { record, ...(backtest ? { backtest } : {}), flags: deriveReviewFlags(record, backtest) }
  })
}

/** JSON safe to embed in a `<script type="application/json">` block. */
function embedJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}

export function buildReviewPageHtml(items: readonly ReviewItem[], meta: { rsiDir: string; generatedAt: string }): string {
  const data = embedJson({ meta, items })
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RSI 补丁评审</title>
<style>
:root {
  --bg: #f7f7f5; --surface: #ffffff; --text: #1d1d1b; --muted: #6b6b66; --border: #e2e1dc;
  --accent: #2f5bd3; --ok: #1f7a4d; --ok-bg: #e5f4ec; --warn: #9a5b00; --warn-bg: #fdf1dc;
  --bad: #b3261e; --bad-bg: #fbe7e5; --code-bg: #f1f0ec;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #161615; --surface: #1f1f1d; --text: #ecebe6; --muted: #a09f98; --border: #33322f;
    --accent: #7f9cf5; --ok: #6fd3a0; --ok-bg: #173226; --warn: #f0b860; --warn-bg: #3a2c12;
    --bad: #f28b82; --bad-bg: #3d1c1a; --code-bg: #2a2a27;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.6 -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif; }
header { position: sticky; top: 0; z-index: 2; background: var(--surface); border-bottom: 1px solid var(--border); padding: 12px 16px; }
.bar { max-width: 1040px; margin: 0 auto; display: flex; flex-wrap: wrap; gap: 12px 20px; align-items: center; }
h1 { font-size: 17px; margin: 0; }
.stats { display: flex; gap: 14px; flex-wrap: wrap; color: var(--muted); font-variant-numeric: tabular-nums; }
.stats b { color: var(--text); }
.gate { padding: 2px 8px; border-radius: 6px; font-weight: 600; }
.gate.pass { background: var(--ok-bg); color: var(--ok); }
.gate.fail { background: var(--bad-bg); color: var(--bad); }
.gate.na { background: var(--code-bg); color: var(--muted); }
.actions { margin-left: auto; display: flex; gap: 8px; flex-wrap: wrap; }
button { font: inherit; cursor: pointer; border: 1px solid var(--border); background: var(--surface); color: var(--text); border-radius: 8px; padding: 6px 12px; }
button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
main, #list { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; }
main { max-width: 1040px; margin: 0 auto; padding: 16px; }
.guide ul { margin: 6px 0; padding-left: 20px; }
.card { min-width: 0; background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
.card.d-approve { border-left: 4px solid var(--ok); }
.card.d-edit { border-left: 4px solid var(--warn); }
.card.d-reject { border-left: 4px solid var(--bad); }
.card.d-unsure { border-left: 4px solid var(--muted); }
.head { display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; }
.head .idx { color: var(--muted); font-variant-numeric: tabular-nums; }
.head .id { font-weight: 600; }
.chip { font-size: 12px; padding: 1px 8px; border-radius: 999px; background: var(--code-bg); color: var(--muted); }
.chip.scope-user { color: var(--accent); }
.chip.scope-invariant { color: var(--bad); }
.chip.scope-domain { color: var(--ok); }
h3 { font-size: 13px; color: var(--muted); margin: 14px 0 4px; font-weight: 600; }
pre { margin: 0; background: var(--code-bg); border-radius: 8px; padding: 10px 12px; white-space: pre-wrap; word-break: break-word; font: 13px/1.55 ui-monospace, SFMono-Regular, Menlo, monospace; }
.rationale { white-space: pre-wrap; word-break: break-word; }
.flags { display: grid; gap: 6px; margin-top: 12px; }
.flag { background: var(--warn-bg); color: var(--warn); border-radius: 8px; padding: 6px 10px; font-size: 14px; }
.tablewrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 13px; font-variant-numeric: tabular-nums; }
th, td { text-align: right; padding: 5px 8px; border-bottom: 1px solid var(--border); white-space: nowrap; }
th:first-child, td:first-child { text-align: left; }
th { color: var(--muted); font-weight: 600; }
details summary { cursor: pointer; color: var(--muted); font-size: 13px; margin-top: 10px; }
ul.examples { margin: 6px 0 0; padding-left: 18px; font: 12px/1.5 ui-monospace, Menlo, monospace; word-break: break-all; }
.decide { margin-top: 14px; border-top: 1px dashed var(--border); padding-top: 12px; display: grid; gap: 10px; }
.choices { display: flex; gap: 8px; flex-wrap: wrap; }
.choices button[aria-pressed="true"].c-approve { background: var(--ok-bg); border-color: var(--ok); color: var(--ok); }
.choices button[aria-pressed="true"].c-edit { background: var(--warn-bg); border-color: var(--warn); color: var(--warn); }
.choices button[aria-pressed="true"].c-reject { background: var(--bad-bg); border-color: var(--bad); color: var(--bad); }
.choices button[aria-pressed="true"].c-unsure { background: var(--code-bg); border-color: var(--muted); color: var(--text); }
.reasons { display: flex; gap: 6px; flex-wrap: wrap; }
.reasons label { font-size: 13px; border: 1px solid var(--border); border-radius: 999px; padding: 2px 10px; cursor: pointer; }
.reasons input { margin-right: 4px; }
textarea { width: 100%; font: 13px/1.5 ui-monospace, Menlo, monospace; background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 8px; min-height: 64px; }
.hidden { display: none; }
.muted { color: var(--muted); font-size: 13px; }
@media (max-width: 640px) { .actions { margin-left: 0; } }
</style>
</head>
<body>
<header><div class="bar">
  <h1>RSI 补丁评审</h1>
  <div class="stats" id="stats"></div>
  <div class="actions">
    <button id="only-open">只看未评审</button>
    <button id="export" class="primary">导出评审结果</button>
  </div>
</div></header>
<main>
<section class="card guide">
  <b>判断标准：这段话从现在起写进 dsh 的长期记忆，每次都会被读到，你愿意吗？</b>
  <ul>
    <li><b>✅ 可用</b>：事实对、长期成立、范围合适、读到后能少犯错，四条都满足。</li>
    <li><b>✏️ 方向对，需要改</b>：大体对，但有一两处要改；直接在框里改成正确版本。</li>
    <li><b>❌ 不可用</b>：有关键事实错误、只是临时状态、范围不对，或者会误导；勾选原因。</li>
    <li><b>❓ 无法判断</b>：你也不确定事实对不对；写下缺什么信息，不计入可用率，之后再处理。</li>
  </ul>
  <span class="muted">理由是模型对证据的解读，只作参考；以你知道的实际情况为准。</span>
</section>
<div id="list"></div>
</main>
<script type="application/json" id="data">${data}</script>
<script>
(function () {
  var payload = JSON.parse(document.getElementById('data').textContent);
  var items = payload.items;
  var storeKey = 'rsi-review:' + payload.meta.rsiDir;
  var REJECT_REASONS = ['事实错误', '临时状态，会过期', '临时指令被当成规则', '范围过大', '证据不支持', '签名错误或过宽', '与已有条目重复', '其他'];
  var state = {};
  try { state = JSON.parse(localStorage.getItem(storeKey) || '{}') || {}; } catch (e) { state = {}; }
  function save() { try { localStorage.setItem(storeKey, JSON.stringify(state)); } catch (e) {} }
  var onlyOpen = false;

  function el(tag, attrs, children) {
    var n = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      if (k === 'text') n.textContent = attrs[k];
      else if (k === 'class') n.className = attrs[k];
      else n.setAttribute(k, attrs[k]);
    }
    (children || []).forEach(function (c) { if (c) n.appendChild(c); });
    return n;
  }

  function splitRow(label, s, hasPattern) {
    function cell(v) { return el('td', { text: hasPattern ? String(v) : '—' }); }
    return el('tr', null, [
      el('td', { text: label }),
      el('td', { text: s.clusterEpisodes + '（' + s.clusterSessions + ' 个会话）' }),
      cell(s.matched), cell(s.matchedFailed), cell(s.matchedFriction), cell(s.matchedClean),
      el('td', { text: hasPattern ? (s.clusterEpisodesCaught + ' / ' + s.clusterEpisodes) : '—' })
    ]);
  }

  function renderStats() {
    var n = items.length, a = 0, e = 0, r = 0, u = 0;
    items.forEach(function (it) {
      var d = (state[it.record.id] || {}).decision;
      if (d === 'approve') a++; else if (d === 'edit') e++; else if (d === 'reject') r++; else if (d === 'unsure') u++;
    });
    // Unsure decisions count as reviewed but stay out of the usable rate.
    var judged = a + e + r;
    var done = judged + u;
    var box = document.getElementById('stats');
    box.textContent = '';
    box.appendChild(el('span', null, [document.createTextNode('已评审 '), el('b', { text: done + ' / ' + n })]));
    box.appendChild(el('span', { text: '✅ ' + a + '　✏️ ' + e + '　❌ ' + r + '　❓ ' + u }));
    var rate = judged ? (a + e) / judged : 0;
    var cls = judged === 0 ? 'na' : rate >= 0.5 ? 'pass' : 'fail';
    var label = judged === 0 ? '可用率 —' : '可用率 ' + Math.round(rate * 100) + '%（门槛 50%，不含 ❓）';
    box.appendChild(el('span', { class: 'gate ' + cls, text: label }));
  }

  function renderCard(it, i) {
    var rec = it.record, p = rec.patch, bt = it.backtest;
    var st = state[rec.id] || (state[rec.id] = {});
    var card = el('section', { class: 'card' + (st.decision ? ' d-' + st.decision : ''), id: rec.id });
    if (onlyOpen && st.decision) card.classList.add('hidden');

    card.appendChild(el('div', { class: 'head' }, [
      el('span', { class: 'idx', text: '#' + (i + 1) }),
      el('span', { class: 'id', text: rec.id }),
      el('span', { class: 'chip scope-' + p.scope, text: p.scope }),
      el('span', { class: 'chip', text: p.target }),
      rec.projectKey ? el('span', { class: 'chip', text: rec.projectKey }) : null,
      el('span', { class: 'chip', text: p.op })
    ]));
    card.appendChild(el('div', { class: 'muted', text: '聚类 ' + rec.clusterId + ' · 证据 ' + p.evidenceEpisodeIds.length + ' 条' }));

    if (it.flags.length) card.appendChild(el('div', { class: 'flags' }, it.flags.map(function (f) { return el('div', { class: 'flag', text: '⚠ ' + f }); })));

    card.appendChild(el('h3', { text: '补丁内容' }));
    card.appendChild(el('pre', { text: rec.diffPreview || p.content }));
    if (rec.conflictingExistingEntry) {
      card.appendChild(el('h3', { text: '冲突的已有条目' }));
      card.appendChild(el('pre', { text: rec.conflictingExistingEntry }));
    }
    if (p.conflictsWith) {
      card.appendChild(el('h3', { text: '冲突的外部记忆（AGENTS.md / MCP）' }));
      card.appendChild(el('pre', { text: p.conflictsWith }));
    }
    card.appendChild(el('h3', { text: '理由' }));
    card.appendChild(el('div', { class: 'rationale', text: p.rationale }));

    if (bt) {
      card.appendChild(el('h3', { text: '历史回测' + (bt.pattern ? '（' + (bt.pattern.source === 'guard' ? 'guard 规则' : '错误签名') + ' · ' + bt.pattern.toolName + (bt.pattern.field ? '.' + bt.pattern.field : '') + '）' : '') }));
      if (bt.pattern) card.appendChild(el('pre', { text: bt.pattern.regex }));
      var has = !!bt.pattern;
      card.appendChild(el('div', { class: 'tablewrap' }, [el('table', null, [
        el('thead', null, [el('tr', null, ['语料', '本簇摩擦', '匹配调用', '其中报错', '其中摩擦', '正常调用', '抓住本簇'].map(function (h) { return el('th', { text: h }); }))]),
        el('tbody', null, [splitRow('开发集（样本内）', bt.splits.dev, has), splitRow('测试集（留出）', bt.splits.test, has)])
      ])]));
      var ex = bt.splits.dev.cleanExamples.concat(bt.splits.test.cleanExamples);
      if (ex.length) {
        var det = el('details', null, [el('summary', { text: '匹配到的正常调用示例（' + ex.length + '）' })]);
        det.appendChild(el('ul', { class: 'examples' }, ex.map(function (x) { return el('li', { text: x }); })));
        card.appendChild(det);
      }
    }

    var details = el('details', null, [el('summary', { text: '证据与签名原文' })]);
    details.appendChild(el('pre', { text: JSON.stringify({ evidenceEpisodeIds: p.evidenceEpisodeIds, errorSignature: p.errorSignature || null }, null, 2) }));
    card.appendChild(details);

    var decide = el('div', { class: 'decide' });
    var choices = el('div', { class: 'choices' });
    [['approve', '✅ 可用'], ['edit', '✏️ 方向对，需要改'], ['reject', '❌ 不可用'], ['unsure', '❓ 无法判断']].forEach(function (c) {
      var b = el('button', { class: 'c-' + c[0], 'aria-pressed': String(st.decision === c[0]), text: c[1] });
      b.addEventListener('click', function () {
        st.decision = st.decision === c[0] ? undefined : c[0];
        if (st.decision === 'edit' && st.editedContent === undefined) st.editedContent = p.content;
        save(); render();
        var again = document.getElementById(rec.id); if (again && !onlyOpen) again.scrollIntoView({ block: 'nearest' });
      });
      choices.appendChild(b);
    });
    decide.appendChild(choices);

    if (st.decision === 'reject') {
      var reasons = el('div', { class: 'reasons' });
      st.reasons = st.reasons || [];
      REJECT_REASONS.forEach(function (r) {
        var cb = el('input', { type: 'checkbox' });
        cb.checked = st.reasons.indexOf(r) >= 0;
        cb.addEventListener('change', function () {
          st.reasons = st.reasons.filter(function (x) { return x !== r; });
          if (cb.checked) st.reasons.push(r);
          save();
        });
        reasons.appendChild(el('label', null, [cb, document.createTextNode(r)]));
      });
      decide.appendChild(reasons);
    }
    if (st.decision === 'edit') {
      decide.appendChild(el('div', { class: 'muted', text: '修改后的补丁内容：' }));
      var ed = el('textarea', { rows: '4' });
      ed.value = st.editedContent || '';
      ed.addEventListener('input', function () { st.editedContent = ed.value; save(); });
      decide.appendChild(ed);
    }
    if (st.decision) {
      var note = el('textarea', { rows: '2', placeholder: st.decision === 'unsure' ? '缺什么信息才能判断？（例如：不记得当时的情况、需要查一下服务器）' : '备注（一句话说明原因，可选）' });
      note.value = st.note || '';
      note.addEventListener('input', function () { st.note = note.value; save(); });
      decide.appendChild(note);
    }
    card.appendChild(decide);
    return card;
  }

  function render() {
    renderStats();
    var list = document.getElementById('list');
    list.textContent = '';
    if (!items.length) { list.appendChild(el('p', { class: 'muted', text: '没有待评审的补丁。' })); return; }
    items.forEach(function (it, i) { list.appendChild(renderCard(it, i)); });
  }

  document.getElementById('only-open').addEventListener('click', function (ev) {
    onlyOpen = !onlyOpen;
    ev.target.textContent = onlyOpen ? '显示全部' : '只看未评审';
    render();
  });

  document.getElementById('export').addEventListener('click', function () {
    var decisions = items.map(function (it) {
      var st = state[it.record.id] || {};
      if (!st.decision) return null;
      var d = { patchId: it.record.id, clusterId: it.record.clusterId, scope: it.record.patch.scope, target: it.record.patch.target, decision: st.decision, flags: it.flags };
      if (st.decision === 'reject') d.reasons = st.reasons || [];
      if (st.decision === 'edit') d.editedContent = st.editedContent || '';
      if (st.note) d.note = st.note;
      return d;
    }).filter(Boolean);
    var out = { exportedAt: new Date().toISOString(), rsiDir: payload.meta.rsiDir, pageGeneratedAt: payload.meta.generatedAt, total: items.length, decisions: decisions };
    var blob = new Blob([JSON.stringify(out, null, 2) + '\\n'], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'review-decisions.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  });

  render();
})();
</script>
</body>
</html>
`
}
