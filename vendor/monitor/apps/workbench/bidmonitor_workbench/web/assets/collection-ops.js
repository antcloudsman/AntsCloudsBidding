/* Guizhou collection operations panel: read overview/alerts, admin actions. */
(function () {
  'use strict';
  const state = { data: null, seq: 0, loading: false, loaded: false, actionBusy: false };
  const q = (selector) => document.querySelector(selector);
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const pad = (n) => String(n).padStart(2, '0');
  // The API emits UTC ISO timestamps (e.g. 2026-12-24T12:00:00+00:00). Never slice the
  // string: format the instant in Asia/Shanghai so 12:00Z renders as 20:00 (not 12:00).
  const SHANGHAI = (() => {
    try { return new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'}); }
    catch { return null; }
  })();
  function parseInstant(value) {
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
    if (typeof value === 'number' && Number.isFinite(value)) {
      const date = new Date(value < 1e12 ? value * 1000 : value);
      return Number.isNaN(date.getTime()) ? null : date;
    }
    let text = String(value ?? '').trim();
    if (!text) return null;
    // Naive timestamps come from the server and are UTC; make that explicit.
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?(\.\d+)?$/.test(text)) text = text.replace(' ', 'T') + 'Z';
    const date = new Date(text);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  function formatTime(value) {
    const date = parseInstant(value);
    if (!date) return '—';
    if (SHANGHAI) {
      const parts = Object.fromEntries(SHANGHAI.formatToParts(date).filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
      // Intl may emit hour "24" for midnight in some engines; normalise it.
      const hour = parts.hour === '24' ? '00' : parts.hour;
      return `${parts.year}-${parts.month}-${parts.day} ${hour}:${parts.minute}:${parts.second}`;
    }
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }
  const time = (value) => value ? formatTime(value) : '—';
  const duration = (ms) => {
    const n = Number(ms) || 0;
    if (n < 1000) return n + 'ms';
    if (n < 60000) return (n / 1000).toFixed(1) + 's';
    return Math.floor(n / 60000) + 'm ' + Math.round((n % 60000) / 1000) + 's';
  };
  const statusLabel = {success:'成功', empty:'窗口无新增', partial:'部分成功', blocked:'限流/访问受限', error:'失败', needs_adapter:'需适配', pending:'待运行', running:'运行中', stopped:'已停止', interrupted:'已中断'};
  const levelLabel = {critical:'严重', warning:'警告', info:'提示'};
  const alertKind = {rate_limited:'限流', source_failing:'来源失败', source_blocked:'来源停用', stale:'采集停滞', disk:'磁盘', budget:'预算'};
  function showNotice(message, error = false) {
    const box = q('#opsNotice');
    if (!box) return;
    box.hidden = !message;
    box.textContent = message || '';
    box.classList.toggle('error-box', !!error);
  }
  function renderRuns(runs) {
    const items = runs?.items || [];
    if (q('#opsRuns')) q('#opsRuns').innerHTML = items.length
      ? `<table class="lead-table"><thead><tr><th>开始（北京时间）</th><th>来源</th><th>状态</th><th>列表/新增</th><th>耗时</th><th>HTTP</th><th>限流</th><th>消息</th></tr></thead><tbody>${items.map(r => `<tr><td>${esc(time(r.started_at))}</td><td>${esc(r.source_id)}</td><td>${esc(statusLabel[r.status] || r.status)}</td><td>${esc(r.listed_count)} / ${esc(r.new_count)}</td><td>${esc(duration(r.duration_ms))}</td><td>${esc(r.http_status ?? '—')}</td><td>${r.rate_limited ? '是' : '否'}</td><td>${esc((r.message || '').slice(0, 80))}</td></tr>`).join('')}</tbody></table>`
      : '<div class="notice">最近 24 小时没有运行记录。</div>';
  }
  function render(data) {
    state.data = data;
    const profile = data.profile || {}, scheduler = data.scheduler || {};
    const dueAt = (data.sources || []).map(s => s.next_due_at).filter(Boolean).sort()[0];
    const stats = [
      ['调度线程', scheduler.alive ? '运行中' : '未运行', scheduler.alive ? '后台调度存活' : '请检查服务状态'],
      ['贵州自动采集', profile.enabled ? '已启用' : '已暂停', `下一次检查：${dueAt ? time(dueAt) : '—'}（北京时间）`],
      ['活跃告警', data.alerts_open || 0, `严重 ${data.alerts_critical || 0} 条`],
      ['当前轮次', scheduler.running ? '采集中' : '空闲', scheduler.job?.message || '等待到期来源'],
    ];
    if (q('#opsStats')) q('#opsStats').innerHTML = stats.map(([label, value, hint]) => `<div class="stat"><div class="stat-label">${esc(label)}</div><div class="stat-number">${esc(value)}</div><div class="stat-foot">${esc(hint)}</div></div>`).join('');
    if (q('#opsProfileNote')) q('#opsProfileNote').textContent = `当前 Profile：${profile.profile_id || 'guizhou'} / ${profile.region || '贵州'} · ${data.profile_active ? '调度入口已激活（全局自动更新已让位）' : 'Profile 调度未激活（使用全局自动更新）'} · 时间均为北京时间（Asia/Shanghai）`;
    if (q('#opsToggleProfile')) q('#opsToggleProfile').textContent = profile.enabled ? '暂停自动采集' : '恢复自动采集';
    const sources = data.sources || [];
    if (q('#opsSources')) q('#opsSources').innerHTML = `<table class="lead-table"><thead><tr><th>来源</th><th>状态</th><th>最近成功 / 尝试（北京时间）</th><th>24h 成功 / 运行</th><th>24h 新增</th><th>24h 限流</th><th>冷却剩余</th><th>周期 / 页数</th><th>操作</th></tr></thead><tbody>${sources.map(s => {
      const cooling = Number(s.cooldown_remaining_seconds) > 0;
      const cfg = s.config || {};
      return `<tr><td><strong>${esc(s.name)}</strong><small>${esc(s.source_id)} · ${esc(s.adapter || '')}</small></td>
        <td>${esc(statusLabel[s.status] || s.status)}${s.enabled ? '' : ' <small>已停用</small>'}</td>
        <td>${esc(time(s.last_success))}<small>尝试 ${esc(time(s.last_attempt))}</small></td>
        <td>${s.runs_24h ? esc(Math.round((s.success_rate_24h || 0) * 100)) + '%' : '—'}<small>${esc(s.runs_24h || 0)} 次 / 平均 ${esc(duration(s.avg_duration_ms_24h))}</small></td>
        <td>${esc(s.new_24h || 0)}</td><td>${esc(s.rate_limited_24h || 0)}</td>
        <td>${cooling ? `<span class="tag orange">${esc(Math.ceil(s.cooldown_remaining_seconds / 60))} 分钟</span><small>${esc(time(s.retry_at))}</small>` : '—'}</td>
        <td>${esc(cfg.interval_minutes || '—')} 分钟 / ${esc(cfg.pages || '—')} 页</td>
        <td class="admin-only"><button class="button" type="button" data-ops-run="${esc(s.source_id)}">单独采集</button>${cooling || s.status === 'blocked' ? `<button class="button" type="button" data-ops-clear="${esc(s.source_id)}">清冷却</button>` : ''}</td></tr>`;
    }).join('')}</tbody></table>`;
    const alerts = data.alerts || [];
    if (q('#opsAlertCount')) q('#opsAlertCount').textContent = `${alerts.length} 条`;
    if (q('#opsAlerts')) q('#opsAlerts').innerHTML = alerts.length ? alerts.map(a => `<article class="panel"><div class="dialog-heading"><div><strong>${esc(a.title)}</strong> <span class="tag ${a.level === 'critical' ? 'red' : a.level === 'warning' ? 'orange' : ''}">${esc(levelLabel[a.level] || a.level)}</span> <span class="muted">${esc(alertKind[a.kind] || a.kind)} · 出现 ${esc(a.occurrences)} 次 · ${esc(time(a.last_seen_at))}</span></div><div class="admin-only">${a.state === 'open' ? `<button class="button" type="button" data-alert-action="ack" data-alert-id="${esc(a.id)}">确认</button>` : ''}<button class="button" type="button" data-alert-action="resolve" data-alert-id="${esc(a.id)}">标记解决</button></div></div><p>${esc(a.message || '')}</p></article>`).join('') : '<div class="notice">当前没有未解决的采集告警。</div>';
    const limits = data.rate_limits || [];
    if (q('#opsRateLimits')) q('#opsRateLimits').innerHTML = limits.length ? `<table class="lead-table"><thead><tr><th>时间（北京时间）</th><th>来源</th><th>类型</th><th>HTTP</th><th>Retry-After</th><th>冷却至</th><th>消息</th></tr></thead><tbody>${limits.map(r => `<tr><td>${esc(time(r.detected_at))}</td><td>${esc(r.source_id)}</td><td>${esc(r.kind)}</td><td>${esc(r.http_status ?? '—')}</td><td>${esc(r.retry_after_seconds || 0)}s</td><td>${esc(time(r.cooldown_until))}</td><td>${esc((r.message || '').slice(0, 80))}</td></tr>`).join('')}</tbody></table>` : '<div class="notice">最近 24 小时没有限流事件。</div>';
    // Tell the legacy "自动更新" form whether the Guizhou profile currently owns scheduling.
    if (typeof window.workbenchSyncOpsProfile === 'function') window.workbenchSyncOpsProfile(!!data.profile_active);
  }
  // Latest request always wins: an action-triggered refresh bumps `seq`, so an older
  // in-flight poll cannot overwrite fresh data. Polls skip while a request is pending;
  // forced refreshes (user click / after an action) are never dropped.
  async function refresh(options = {}) {
    const { silent = false, force = false } = options;
    if (state.loading && silent && !force) return false;
    const seq = ++state.seq;
    state.loading = true;
    try {
      const [overview, runs] = await Promise.all([
        api('/api/collection/ops/guizhou'),
        api('/api/collection/ops/guizhou/runs?hours=24&limit=30'),
      ]);
      if (seq !== state.seq) return false;
      render(overview);
      renderRuns(runs);
      state.loaded = true;
      showNotice('');
      return true;
    } catch (error) {
      if (seq !== state.seq) return false;
      // A failing background poll must not replace already-rendered data with an error.
      if (!silent || !state.loaded) showNotice(error.message || '采集监控加载失败', true);
      return false;
    } finally {
      if (seq === state.seq) state.loading = false;
    }
  }
  async function action(button, promise, message) {
    // Guard against double clicks / re-entrant submissions across the whole panel.
    if (state.actionBusy || button?.dataset.busy === 'true') return;
    state.actionBusy = true;
    const label = button?.textContent;
    if (button) { button.dataset.busy = 'true'; button.disabled = true; button.textContent = '处理中…'; }
    try {
      await promise();
      toast(message);
      await refresh({force:true});
    } catch (error) {
      toast(error.message || '操作失败', true);
      showNotice(error.message || '操作失败', true);
    } finally {
      state.actionBusy = false;
      if (button?.isConnected) { delete button.dataset.busy; button.disabled = false; button.textContent = label; }
    }
  }
  function bind() {
    if (q('#opsRefresh')) q('#opsRefresh').addEventListener('click', () => refresh({force:true}));
    if (q('#opsRunNow')) q('#opsRunNow').addEventListener('click', event => action(event.currentTarget, () => api('/api/collection/ops/guizhou/run', 'POST', {}), '已开始贵州采集'));
    if (q('#opsToggleProfile')) q('#opsToggleProfile').addEventListener('click', event => {
      const button = event.currentTarget;
      const next = !(state.data?.profile?.enabled);
      action(button, () => api('/api/collection/ops/guizhou/profile', 'PATCH', {enabled: next}), next ? '贵州自动采集已恢复' : '贵州自动采集已暂停');
    });
    if (q('#opsSources')) q('#opsSources').addEventListener('click', event => {
      const run = event.target.closest('[data-ops-run]'), clear = event.target.closest('[data-ops-clear]');
      if (run) action(run, () => api('/api/collection/ops/guizhou/run', 'POST', {source_ids: [run.dataset.opsRun]}), '已开始单独采集');
      if (clear) action(clear, () => api('/api/collection/ops/sources/' + encodeURIComponent(clear.dataset.opsClear) + '/clear-cooldown', 'POST', {}), '冷却已清除');
    });
    if (q('#opsAlerts')) q('#opsAlerts').addEventListener('click', event => {
      const button = event.target.closest('[data-alert-action]');
      if (button) action(button, () => api('/api/collection/ops/alerts/' + encodeURIComponent(button.dataset.alertId) + '/' + button.dataset.alertAction, 'POST', {}), button.dataset.alertAction === 'ack' ? '告警已确认' : '告警已解决');
    });
    setInterval(() => {
      if (location.hash === '#collection-ops' && !document.hidden && q('#page-collection-ops')?.classList.contains('active')) refresh({silent:true});
    }, 8000);
  }
  window.collectionOps = { refresh, formatTime, render, state };
  window.loadCollectionOpsPage = () => refresh({force:true});
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind); else bind();
})();
