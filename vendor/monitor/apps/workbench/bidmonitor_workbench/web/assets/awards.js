/* Historical award analysis page; reads GET /api/awards/* only. */
(function () {
  'use strict';
  const state = { offset: 0, limit: 10, total: 0, seq: 0 };
  const $a = (selector) => document.querySelector(selector);
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  // External award links are only rendered for http(s) URLs; anything else (javascript:,
  // data:, malformed input) is shown as plain text and never becomes an href.
  const safeURL = (value) => {
    try {
      const url = new URL(String(value ?? '').trim());
      return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
    } catch { return ''; }
  };
  const money = (cents) => {
    if (cents === null || cents === undefined) return '—';
    return '¥' + (Number(cents) / 100).toLocaleString('zh-CN', {maximumFractionDigits: 2});
  };
  const KIND_LABELS = {total_price: '中标总价', composite_total: '分项合计', rate: '费率/下浮率', unknown: '原文金额'};
  // 中标分析接口仅 admin/operator 可读；页面守卫与路由守卫保持一致。
  function roleAllowed() {
    if (!['admin', 'operator'].includes(String(document.body?.dataset?.role || ''))) return false;
    if (typeof window.workbenchCurrentRole === 'function') return ['admin', 'operator'].includes(String(window.workbenchCurrentRole() || ''));
    return true;
  }
  function validDate(value) {
    if (!value) return true;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [y, m, d] = value.split('-').map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
  }
  function params() {
    const p = new URLSearchParams();
    const q = $a('#awardsQuery')?.value.trim() || '';
    const purchaser = $a('#awardsPurchaser')?.value.trim() || '';
    const from = $a('#awardsFrom')?.value || '';
    const to = $a('#awardsTo')?.value || '';
    if (q) p.set('q', q);
    if (purchaser) p.set('purchaser', purchaser);
    if (from) p.set('date_from', from);
    if (to) p.set('date_to', to);
    return p;
  }
  function dateError(from, to) {
    if (!validDate(from) || !validDate(to)) return '日期格式无效，请使用日期选择器重新选择开始日期和截止日期';
    if (from && to && from > to) return '开始日期不能晚于结束日期';
    return '';
  }
  function rowHtml(notice) {
    const entries = (notice.entries || []).map(entry => `
      <tr><td>${esc(entry.supplier)}</td><td>${esc(entry.amount_text || '未披露')}</td>
      <td>${esc(KIND_LABELS[entry.amount_kind] || entry.amount_kind || '')}</td>
      <td>${esc(entry.amount_value_cents != null ? money(entry.amount_value_cents) : '—')}</td>
      <td>${esc(entry.score || '—')}</td></tr>`).join('');
    const href = safeURL(notice.url);
    const title = href
      ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(notice.title)}</a>`
      : `${esc(notice.title)} <small class="muted">原文链接不可用</small>`;
    return `<article class="panel award-notice">
      <div class="award-head"><div><h3>${title}</h3>
      <small>${esc(notice.published_at || '日期未知')} · ${esc(notice.purchaser || '采购人未知')}${notice.project_code ? ' · 编号 ' + esc(notice.project_code) : ''}</small></div>
      <span class="tag">${esc(notice.source || '')}</span></div>
      ${entries ? `<div class="table-wrap"><table><thead><tr><th>中标供应商</th><th>中标金额（原文）</th><th>金额口径</th><th>归一化金额</th><th>评审得分</th></tr></thead><tbody>${entries}</tbody></table></div>`
        : '<p class="muted">该公告未解析到中标供应商/金额明细，可打开官方原文核对。</p>'}
    </article>`;
  }
  function showError(message) {
    const box = $a('#awardsError');
    if (box) { box.textContent = message; box.hidden = false; }
    else if ($a('#awardsResults')) $a('#awardsResults').innerHTML = `<div class="error-box" role="alert">${esc(message)}</div>`;
  }
  function clearError() {
    const box = $a('#awardsError');
    if (box) { box.textContent = ''; box.hidden = true; }
  }
  // On any failure (invalid date, request error, malformed payload) wipe every derived
  // view so stale stats/ranking/count/pagination never sit next to an error message.
  function clearResults(message) {
    state.total = 0;
    for (const id of ['awardsStats', 'awardsRanking']) { const node = $a('#' + id); if (node) node.innerHTML = ''; }
    if ($a('#awardsResults')) $a('#awardsResults').innerHTML = '';
    if ($a('#awardsCount')) $a('#awardsCount').textContent = '';
    if ($a('#awardsPageInfo')) $a('#awardsPageInfo').textContent = '';
    if ($a('#awardsPrev')) $a('#awardsPrev').disabled = true;
    if ($a('#awardsNext')) $a('#awardsNext').disabled = true;
    showError(message);
  }
  async function loadAwardsPage() {
    if (!roleAllowed()) {
      state.seq++;
      clearResults('当前账号无权访问「中标分析」，请使用管理员或来源运营账号。');
      return false;
    }
    const seq = ++state.seq;
    const p = params();
    const from = p.get('date_from') || '', to = p.get('date_to') || '';
    clearError();
    const invalid = dateError(from, to);
    if (invalid) { clearResults(invalid); return; }
    p.set('limit', state.limit); p.set('offset', state.offset);
    const analysis = new URLSearchParams(p); analysis.delete('limit'); analysis.delete('offset'); analysis.set('limit', 20);
    const box = $a('#awardsResults');
    if (box) box.innerHTML = '<div class="loading">正在查询历史中标数据…</div>';
    try {
      const [data, stats] = await Promise.all([
        api('/api/awards/search?' + p.toString()),
        api('/api/awards/analyze?' + analysis.toString()),
      ]);
      if (seq !== state.seq) return;
      if (!data || !Array.isArray(data.items) || !stats || !Array.isArray(stats.top_suppliers)) throw new Error('中标数据返回格式异常，请稍后重试');
      state.total = Number(data.total) || 0;
      const statCards = [
        ['历史中标公告', stats.notice_count, '按当前条件统计'],
        ['中标/成交条目', stats.entry_count, '含多供应商/多标项'],
        ['可汇总中标总金额', money(stats.total_amount_cents), '仅总价类条目合计'],
        ['数据来源', '浙江政府采购网', '演示数据源；更多来源后续接入'],
      ];
      if ($a('#awardsStats')) $a('#awardsStats').innerHTML = statCards.map(([label, value, hint]) =>
        `<div class="stat"><div class="stat-label">${esc(label)}</div><div class="stat-number">${esc(value)}</div><div class="stat-foot">${esc(hint)}</div></div>`).join('');
      if ($a('#awardsRanking')) $a('#awardsRanking').innerHTML = stats.top_suppliers.length
        ? `<table class="lead-table"><thead><tr><th>中标供应商</th><th>涉及公告</th><th>中标条目</th><th>可汇总总金额</th><th>平均金额</th><th>最近中标</th></tr></thead><tbody>${stats.top_suppliers.map(s => `<tr><td>${esc(s.supplier)}</td><td>${esc(s.notice_count)}</td><td>${esc(s.win_count)}</td><td>${esc(money(s.total_amount_cents))}</td><td>${esc(money(s.avg_amount_cents))}</td><td>${esc(s.latest || '—')}</td></tr>`).join('')}</tbody></table>`
        : '<div class="notice">暂无已采集的中标数据。请先由管理员运行采集命令补充历史数据。</div>';
      if ($a('#awardsCount')) $a('#awardsCount').textContent = `${state.total} 条`;
      if ($a('#awardsResults')) $a('#awardsResults').innerHTML = data.items.length
        ? data.items.map(rowHtml).join('')
        : '<div class="notice">没有匹配的中标公告。可先运行采集命令，或调整关键词/日期范围。</div>';
      if ($a('#awardsPageInfo')) $a('#awardsPageInfo').textContent = state.total ? `第 ${Math.floor(state.offset / state.limit) + 1} 页 · 本页 ${data.items.length} 条` : '暂无结果';
      if ($a('#awardsPrev')) $a('#awardsPrev').disabled = state.offset === 0;
      if ($a('#awardsNext')) $a('#awardsNext').disabled = state.offset + state.limit >= state.total;
    } catch (error) {
      if (seq !== state.seq) return;
      clearResults(error.message || '查询失败，请稍后重试');
    }
  }
  window.loadAwardsPage = loadAwardsPage;
  window.awardsInternals = { safeURL, validDate, dateError, state, roleAllowed };
  function bind() {
    $a('#awardsSearchForm')?.addEventListener('submit', event => { event.preventDefault(); state.offset = 0; loadAwardsPage(); });
    $a('#awardsReset')?.addEventListener('click', () => {
      for (const id of ['awardsQuery', 'awardsPurchaser', 'awardsFrom', 'awardsTo']) { const node = $a('#' + id); if (node) node.value = ''; }
      state.offset = 0; loadAwardsPage();
    });
    $a('#awardsPrev')?.addEventListener('click', () => { state.offset = Math.max(0, state.offset - state.limit); loadAwardsPage(); });
    $a('#awardsNext')?.addEventListener('click', () => { if (state.offset + state.limit < state.total) { state.offset += state.limit; loadAwardsPage(); } });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind); else bind();
})();
