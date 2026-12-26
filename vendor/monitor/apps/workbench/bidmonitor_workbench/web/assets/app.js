'use strict';
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const safeURL = value => { try { const u = new URL(value); return ['https:', 'http:'].includes(u.protocol) ? u.href : ''; } catch { return ''; } };
const prettyTime = value => value ? new Date(value).toLocaleString('zh-CN', {hour12:false}) : '未设置';
const state = {meta:null, page:'search', offset:0, total:0, project:null, tab:'article', searchSeq:0, detailSeq:0, leadSeq:0, running:false};
const selectedNoticeTypes = new Set();
let toastTimer, currentAccount=null, csrfToken='', catalogueLoadedAt=0, sourceDetailsLoading=false;
let opsProfileActive = null, opsProfileProbedAt = 0, opsProfileProbePending = false;
let identityCheckAt = 0, identitySyncing = false;
const sourceDetails=new Map();
function hasSourceAccess() {
  return currentAccount?.role === 'admin' || currentAccount?.source_access === true;
}
function sourceLocked(item) {
  return item.source_locked ?? !hasSourceAccess();
}
function unlockButton(item) {
  if (item.has_original === false) return '<span class="muted">暂无原文链接</span>';
  const label = item.source_access_status === 'pending' ? '查看核款进度' : '解锁本条原文';
  return `<button type="button" class="text-button source-lock" data-source-unlock="${esc(item.project_id || item.id)}">${label}</button>`;
}
function sourceLink(url, text) {
  const href = safeURL(url);
  return href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(text || url)}</a>` : '暂无原文链接';
}
function clearDialogStatus(dialog) {
  if (!dialog) return;
  for (const node of $$('.dialog-status', dialog)) { node.hidden = true; node.textContent = ''; node.classList.remove('error'); }
}
function toast(message, error = false) {
  const el = $('#toast'); el.textContent = message; el.classList.toggle('error', error); el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.hidden = true, error ? 8000 : 4000);
  const status = document.querySelector('dialog[open] .dialog-status');
  if (status) { status.textContent = message; status.classList.toggle('error', error); status.hidden = false; }
}
window.workbenchCurrentRole = () => currentAccount?.role || '';
async function fetchWithTimeout(url, options = {}, timeout = 30000) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer;
  if (controller) timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(url, {...options, ...(controller ? {signal: controller.signal} : {})});
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error('请求超时，请稍后重试');
    throw error;
  } finally { clearTimeout(timer); }
}
async function api(path, method = 'GET', body) {
  let response;
  const timeout = method === 'POST' && path === '/api/admin/alerts/review' ? 110000 : 30000;
  for (let attempt = 0; ; attempt++) {
    try {
      response = await fetchWithTimeout(path, {method, headers:{...(body === undefined ? {} : {'Content-Type':'application/json'}), ...(method !== 'GET' ? {'X-CSRF-Token':csrfToken} : {})}, body:body === undefined ? undefined : JSON.stringify(body)}, timeout);
      break;
    } catch (error) {
      if (method !== 'GET' || attempt >= 1) throw new Error('连接暂时中断，请稍后重试');
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
  if (response.status === 401) { location.replace('/login' + location.hash); throw new Error('登录已过期'); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = Array.isArray(data.detail) ? data.detail.map(e => `${e.loc.at(-1)}：${e.msg}`).join('；') : data.detail;
    const error = new Error(message || `请求失败（${response.status}），请检查服务后重试`); error.status = response.status; throw error;
  }
  if (method !== 'GET' && path.startsWith('/api/sources') && response.ok) {
    catalogueLoadedAt=0; sourceDetails.clear();
    try { await loadCatalogue(true); } catch { toast('已保存，但来源列表刷新失败，请重试刷新'); }
  }
  return data;
}
async function busy(button, action) {
  if (button?.disabled) return;
  const label = button?.textContent;
  if (button) { button.disabled = true; button.textContent = '处理中…'; }
  try { await action(); } catch (error) { toast(error.message || '连接失败，请重试', true); }
  finally { if (button?.isConnected) { button.disabled = false; button.textContent = label; } }
}
function selectOptions(element, values, placeholder, selected = element.value) {
  const key = JSON.stringify([placeholder, values]);
  if (element.dataset.optionValues !== key) {
    element.innerHTML = (placeholder === null ? '' : `<option value="">${esc(placeholder)}</option>`) + values.map(v => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
    element.dataset.optionValues = key;
  }
  if ([...element.options].some(o => o.value === selected)) element.value = selected;
}
function matchesSourceIndustry(source, industry = '') {
  if (!industry) return true;
  const wanted = state.meta?.source_industry_sectors?.[industry] || [industry];
  return (source.sectors || []).some(sector => wanted.includes(sector));
}
function industrySourceCandidates() {
  return (state.meta?.source_configs || []).filter(source => matchesSourceIndustry(source, $('#industry').value));
}
function industrySources() {
  return industrySourceCandidates().filter(source => matchesSourceIndustry(source, $('#sourceSector').value));
}
function sourceHasName(source, name) {
  return !name || [source.name, source.search_name, source.id === 'ccgp' ? '中国政府采购网' : ''].includes(name);
}
function updateSourceOptions() {
  if (!state.meta) return;
  const industry = $('#industry').value, sector = $('#sourceSector').value;
  if ($('#activeSourceScope')) $('#activeSourceScope').textContent = industry || sector || '全部行业';
  if (!hasSourceAccess()) {
    selectOptions($('#source'), [], '全部来源', '');
    sourcePicker.sync(false);
    $('#sourceScopeHint').textContent = '';
    return;
  }
  const sources = industrySources();
  const allowed = new Set(sources.flatMap(s => [s.name, s.search_name]).filter(Boolean));
  if (sources.some(s => s.id === 'ccgp')) allowed.add('中国政府采购网');
  const names = (state.meta.sources || []).filter(name => (!industry && !sector) || allowed.has(name) || (industry && name === '手动录入'));
  selectOptions($('#source'), names, (industry || sector) ? '全部相关来源' : '全部来源');
  sourcePicker.sync(true);
  const sites = new Set(sources.map(s => new URL(s.url).hostname.replace(/^www\./,''))).size;
  const eligible = sources.filter(s => s.enabled && sourceHasName(s, $('#source').value));
  $('#sourceScopeHint').textContent = (industry || sector)
    ? `当前行业：${[industry, sector].filter(Boolean).join(' / ')} · 来源已收紧为 ${sites} 个相关网站；搜索、导出与新发起采集使用同一行业范围，包含这些网站发布的各类采购公告。`
    : '当前为全部行业；选择行业后，来源选项、来源列表和新发起采集会同步缩小范围。';
  if (state.running) $('#sourceScopeHint').textContent += ` 后台现有任务：${state.meta.collection.scope_label || '全部行业'}。`;
  $('#collectButton').disabled = state.running || eligible.length === 0;
  $('#collectButton').title = eligible.length ? `采集当前范围内 ${eligible.length} 个已启用来源` : '当前范围内没有可采集的已启用网站';
}
function collectionParams(settings = false) {
  const params = new URLSearchParams();
  if ($('#industry').value) params.set('industry', $('#industry').value);
  if ($('#sourceSector').value) params.set('sector', $('#sourceSector').value);
  if (!settings && $('#source').value) params.set('source', $('#source').value);
  return params;
}

function tag(value, extra = '') { return `<span class="tag ${extra}">${esc(value)}</span>`; }
function typeTag(value) { return tag(value, value === '中标结果' ? 'green' : value === '变更公告' ? 'orange' : value === '采购意向' ? 'purple' : ''); }
function empty(title, description, button = '') { return `<div class="empty"><h3>${esc(title)}</h3><p>${esc(description)}</p>${button}</div>`; }

function updateNoticeTypeSummary() {
  const values = [...selectedNoticeTypes];
  const summary = $('#noticeTypeSummary');
  summary.textContent = values.length ? (values.length <= 2 ? values.join('、') : `已选 ${values.length} 种类型`) : '全部类型';
  summary.title = values.join('、') || '不限公告类型';
}
function renderNoticeTypes(types) {
  const options = $('#noticeTypeOptions');
  if (options.dataset.types !== JSON.stringify(types)) {
    options.innerHTML = types.map(type => `<label><input type="checkbox" value="${esc(type)}"><span>${esc(type)}</span></label>`).join('');
    options.dataset.types = JSON.stringify(types);
  }
  for (const input of $$('input', options)) input.checked = selectedNoticeTypes.has(input.value);
  updateNoticeTypeSummary();
}
function noticeTypesChanged() { updateNoticeTypeSummary(); state.offset = 0; search(); }
$('#noticeTypeOptions').addEventListener('change', e => {
  const input = e.target;
  if (!input.matches('input[type=checkbox]')) return;
  if (input.checked) selectedNoticeTypes.add(input.value); else selectedNoticeTypes.delete(input.value);
  noticeTypesChanged();
});
$('#noticeTypeAll').addEventListener('click', () => {
  for (const type of state.meta?.notice_types || []) selectedNoticeTypes.add(type);
  renderNoticeTypes(state.meta?.notice_types || []); noticeTypesChanged();
});
$('#noticeTypeClear').addEventListener('click', () => {
  selectedNoticeTypes.clear(); renderNoticeTypes(state.meta?.notice_types || []); noticeTypesChanged();
});
document.addEventListener('click', e => { if (!$('#noticeType').contains(e.target)) $('#noticeType').open = false; });
$('#noticeType').addEventListener('keydown', e => {
  if (e.key === 'Escape') { $('#noticeType').open = false; $('#noticeType summary').focus(); }
});

let lastMetaRefresh = 0;
let serviceUptimeTimer;
function syncServiceUptime(seconds) {
  clearInterval(serviceUptimeTimer);
  const label = $('#serviceUptime');
  label.hidden = !Number.isFinite(seconds) || seconds < 0;
  if (label.hidden) return;
  const receivedAt = performance.now();
  const value = $('#serviceUptimeValue');
  function render() {
    const total = Math.floor(seconds + (performance.now() - receivedAt) / 1000);
    const days = Math.floor(total / 86400);
    const hours = Math.floor(total / 3600) % 24;
    const minutes = Math.floor(total / 60) % 60;
    value.textContent = (days ? `${days} 天 ` : '') + `${hours} 小时 ${minutes} 分 ${total % 60} 秒`;
  }
  render();
  serviceUptimeTimer = setInterval(render, 1000);
}
async function refreshMeta() {
  const {uptime_seconds, ...meta} = await api('/api/meta?compact=true&include_sources=false');
  const previousRevision = currentAccount.source_access_revision;
  const grantsChanged = previousRevision !== undefined && meta.source_access_revision !== undefined && meta.source_access_revision !== previousRevision;
  if (meta.source_access_revision !== undefined) currentAccount.source_access_revision = meta.source_access_revision;
  const drafts = grantsChanged ? followDrafts() : null;
  const accessChanged = updateAccess(meta.source_access);
  // Keep the already-loaded source catalogue for admins/source managers while access is
  // unchanged; losing source access clears it, regaining access forces a fresh load.
  if (accessChanged && hasSourceAccess()) catalogueLoadedAt = 0;
  document.body.dataset.libraryReadOnly = String(!!meta.library_read_only);
  syncServiceUptime(meta.library_read_only ? null : uptime_seconds);
  meta.source_configs = hasSourceAccess() ? state.meta?.source_configs || [] : [];
  lastMetaRefresh = Date.now();
  const unchanged = JSON.stringify(meta) === JSON.stringify(state.meta);
  state.meta = meta; state.running = meta.collection.running;
  probeOpsProfile();
  if (unchanged && !accessChanged && !grantsChanged) return meta;
  $('#navProjects').textContent = meta.projects; $('#navLeads').textContent = meta.leads;
  const stats = [ ['全库已收录公告', meta.projects, '仅展示招采信息，排除中标成交公告', '▤'], ['当前来源行业', $('#industry').value || $('#sourceSector').value || '全部行业', '网站范围随行业同步收紧', '≡'], ['团队跟进中', meta.leads - ['成交','失标','放弃'].reduce((n,s) => n + (meta.stages[s] || 0),0), '从发现到投标统一管理', '↗'], ['到期未完成', meta.due, '已到下次跟进时间的线索', '◷'] ];
  $('#stats').innerHTML = stats.map(([label,count,foot,symbol],index) => `<div class="stat"><div class="stat-label">${label}</div><span class="stat-symbol">${symbol}</span><div class="stat-number" ${index === 1 ? 'id="activeSourceScope"' : ''}>${esc(count.toLocaleString())}</div><div class="stat-foot">${foot}</div></div>`).join('');
  selectOptions($('#industry'), Object.keys(meta.source_industry_sectors || {}).length ? Object.keys(meta.source_industry_sectors) : meta.industries, '全部行业');
  selectOptions($('#sourceIndustry'), Object.keys(meta.source_industry_sectors || {}), '全部行业', $('#industry').value);
  selectOptions($('#category'), meta.categories, '全部采购类别');
  $('#industryOptions').innerHTML = meta.industries.map(v => `<option value="${esc(v)}"></option>`).join('');
  selectOptions($('#region'), meta.regions, '全部地区'); renderNoticeTypes(meta.notice_types); updateSourceOptions();
  selectOptions($('#leadStage'), meta.stage_options, '全部阶段');
  const owner = $('#leadOwner').value;
  selectOptions($('#leadOwner'), meta.members, '所有负责人');
  if (!$('#leadOwner option[value="__unassigned"]')) $('#leadOwner').insertAdjacentHTML('beforeend','<option value="__unassigned">待分配</option>');
  $('#leadOwner').value = owner;
  selectOptions($('#newNoticeType'), meta.notice_types, null, $('#newNoticeType').value || '招标公告');
  $('#memberList').innerHTML = meta.members.length ? meta.members.map(m => `<span class="member-pill">${esc(m)}</span>`).join('') : '<span class="muted">尚无团队成员。</span>';
  $('#timezoneInfo').textContent = `本机时区：${meta.timezone}。下次跟进时间按本机时间判断，不会自动发送通知。`;
  $('#collectionStatus').textContent = formatCollectionStatus(meta.collection);
  for (const id of ['collectButton','settingsCollect']) { const el = $('#' + id); el.disabled = meta.collection.running; el.textContent = meta.collection.running ? '正在采集…' : id === 'collectButton' ? '↻ 采集最新公告' : '开始采集'; }
  $('#stopCollect').disabled = !meta.collection.running;
  if (hasSourceAccess()) $('#runList').innerHTML = meta.runs.length ? meta.runs.map(r => `<div class="run-row">${tag({success:'采集完成',error:'采集失败',stopped:'已停止',empty:'窗口内无公告',partial:'部分失败',needs_adapter:'待适配',blocked:'访问受限',interrupted:'上次中断'}[r.status] || r.status, r.status === 'success' ? 'green' : 'orange')}<div>${esc(r.source)}<small>${esc(r.message)}</small></div><span class="muted">${esc(prettyTime(r.created_at))}</span></div>`).join('') : '<div class="notice">暂无采集记录。</div>';
  if (state.page === 'settings') renderSources();
  renderSchedule();
  updateSourceOptions();
  renderStages();
  applyPermissions();
  if (accessChanged || grantsChanged) {
    state.searchSeq++;
    state.leadSeq++;
    $('#projectResults').replaceChildren();
    $('#leadRows').replaceChildren();
    workbenchPersonal.clearResults();
    await route();
    if (accessChanged && hasSourceAccess()) {
      try { await loadCatalogue(true); if (state.page === 'settings') renderSources(); } catch { /* 下一轮轮询重试 */ }
    }
    if ($('#projectDialog').open && $('#projectForm').dataset.editing) clearProjectEdit();
    if (drafts && drafts.project === state.project?.id) {
      drafts.fields.forEach(([id, name, value]) => { const field = document.getElementById(id)?.elements.namedItem(name); if (field) field.value = value; });
    }
    if ($('#sourceAccessDialog').open) await checkSourceRequest();
  }
  return meta;
}
function searchParams(paging = true) {
  const params = new URLSearchParams();
  for (const [key,id] of Object.entries({q:'query',scope:'scope',industry:'industry',category:'category',region:'region',source:'source',date_from:'dateFrom',date_to:'dateTo',availability:'availability',refine:'refineQuery',exclude:'excludeQuery'})) if ($('#'+id).value) params.set(key, $('#'+id).value.trim());
  const recentDays = Number($('#recentDays').value);
  if (recentDays > 0) params.set('recent_days', recentDays);
  if (!hasSourceAccess()) params.delete('source');
  if (hasSourceAccess() && $('#sourceSector').value) params.set('source_sector', $('#sourceSector').value);
  for (const type of selectedNoticeTypes) params.append('notice_type', type);
  if ($('#tracked').checked) params.set('tracked','true');
  if (paging) { params.set('offset', state.offset); params.set('limit', searchPageSize); }
  return params;
}
function projectCard(p, favorite) {
  const locked = sourceLocked(p);
  const link = locked ? unlockButton(p) : sourceLink(p.url);
  const direction = p.industry && p.industry !== '待分类' ? tag('项目方向 · ' + p.industry) : '';
  const category = p.category && p.category !== '待分类' ? tag(p.category, 'purple') : '';
  const stage = p.lead_id ? tag('已跟进 · ' + p.stage, 'green') : '';
  return `<article class="project-card">
    <div class="project-main">
      <div class="card-top">${typeTag(p.notice_type)}${direction}${category}${p.region ? tag(p.region) : ''}${stage}</div>
      <button class="project-title" data-open="${esc(p.id)}">${esc(p.title)}</button>
      <div class="project-meta"><span>发布 <b>${esc(p.published_at || '日期待补全')}</b></span><span>${link}</span></div>
    </div>
    <div class="card-actions">${locked ? '' : `<span class="muted">${esc(p.source || '来源待补全')}</span>`}
      ${workbenchPersonal.favoriteButton(p.id, favorite)}
      <button class="button ${p.lead_id ? '' : 'primary'}" ${p.lead_id ? 'data-follow' : 'data-convert'}="${esc(p.id)}">${p.lead_id ? '查看跟进 →' : '＋ 加入线索'}</button>
    </div>
  </article>`;
}

const searchPageSize = 20;
let appliedSearchParams = '';
let memberRequest = 0;

function searchCard(item) {
  const card = projectCard(item);
  if (!(item.record_count > 1)) return card;
  const id = esc(item.id);
  return `<div class="same-title-group" data-representative="${id}">
    ${card}
    <button type="button" class="text-button group-toggle" aria-expanded="false" aria-controls="group-${id}">同名发布记录（${esc(item.record_count)} 条）</button>
    <div class="group-members" id="group-${id}" hidden></div>
  </div>`;
}

async function loadGroupMembers(group, offset) {
  const panel = $('.group-members', group);
  const token = String(++memberRequest);
  panel.dataset.request = token;
  const current = () => panel.isConnected && !panel.hidden && panel.dataset.request === token;
  const params = new URLSearchParams(appliedSearchParams);
  const representative = group.dataset.representative;
  params.set('group_member_of', representative);
  params.set('offset', offset);
  params.set('limit', searchPageSize);
  panel.innerHTML = '<span role="status" class="muted">正在加载同名记录…</span>';
  try {
    const data = await api('/api/projects?' + params);
    if (!current()) return;
    const others = data.items.filter(item => item.id !== representative);
    const memberCards = others.map(item => projectCard(item)).join('');
    let pager = '';
    if (offset || data.has_more) {
      pager = `<div class="pagination"><span>同名记录 · 第 ${Math.floor(offset / searchPageSize) + 1} 页</span><div>
        <button type="button" class="button" data-member-offset="${offset - searchPageSize}" ${offset ? '' : 'disabled'}>上一页</button>
        <button type="button" class="button" data-member-offset="${offset + searchPageSize}" ${data.has_more ? '' : 'disabled'}>下一页</button>
      </div></div>`;
    }
    panel.innerHTML = (memberCards || '<span class="muted">本页没有其他同名记录。</span>') + pager;
    workbenchPersonal.loadFavoriteStatus(panel);
  } catch (error) {
    if (current()) panel.innerHTML = `<div class="error-box">${esc(error.message)} <button type="button" class="text-button" data-member-offset="${offset}">重试</button></div>`;
  }
}

$('#projectResults').addEventListener('click', event => {
  const button = event.target.closest('.group-toggle,[data-member-offset]');
  if (!button) return;
  const group = button.closest('.same-title-group');
  const panel = $('.group-members', group);
  if (button.hasAttribute('data-member-offset')) {
    loadGroupMembers(group, Number(button.dataset.memberOffset));
    return;
  }
  panel.hidden = !panel.hidden;
  button.setAttribute('aria-expanded', String(!panel.hidden));
  if (panel.hidden) panel.replaceChildren();
  else loadGroupMembers(group, 0);
});

async function search(params = searchParams()) {
  const sequence = ++state.searchSeq;
  params.set('offset', state.offset);
  params.set('group_titles', 'true');
  $('#prevPage').disabled = true;
  $('#nextPage').disabled = true;
  $('#projectResults').innerHTML = '<div class="loading">正在查询公告库…</div>';
  try {
    const data = await api('/api/projects?' + params);
    if (sequence !== state.searchSeq) return;
    if (Number.isSafeInteger(data.group_snapshot)) params.set('group_snapshot', data.group_snapshot);
    appliedSearchParams = params.toString();
    state.total = data.total;
    const grouped = typeof data.has_more === 'boolean';
    $('#resultHint').textContent = (params.has('industry') ? `当前仅搜索${params.get('industry')}相关来源 · ` : '') + '按发布日期排序' + (grouped ? ' · 同名发布记录可展开查看' : '');
    $('#resultCount').textContent = `${data.total.toLocaleString()} 条原始记录`;
    if (data.items.length) {
      $('#projectResults').innerHTML = data.items.map(searchCard).join('');
      workbenchPersonal.loadFavoriteStatus($('#projectResults'));
    } else if (state.meta?.projects) {
      $('#projectResults').innerHTML = empty('暂无符合条件的公告', '试试减少筛选条件，或使用更简短的关键词。');
    } else {
      const hint = currentAccount.role === 'admin' && !state.meta?.library_read_only ? '可以采集最新公告，也可以录入已有项目。' : '服务器收录公告后，就可以在这里检索。';
      $('#projectResults').innerHTML = empty('公告库暂无数据', hint);
    }
    $('#pageInfo').textContent = data.total ? `第 ${Math.floor(state.offset / searchPageSize) + 1} 页 · 本页 ${data.items.length} ${grouped ? '组' : '条'}` : '暂无结果';
    $('#prevPage').disabled = state.offset === 0;
    $('#nextPage').disabled = grouped ? !data.has_more : state.offset + searchPageSize >= data.total;
  } catch (error) { if (sequence === state.searchSeq) { $('#projectResults').innerHTML = `<div class="error-box">${esc(error.message)}。可再次点击搜索重试。</div>`; $('#prevPage').disabled = true; $('#nextPage').disabled = true; } }
}
function renderStages() {
  if (!state.meta) return;
  $('#stageSummary').innerHTML = state.meta.stage_options.map(stage => `<button class="stage-chip ${$('#leadStage').value === stage ? 'active' : ''}" data-stage="${esc(stage)}">${esc(stage)}<b>${state.meta.stages[stage] || 0}</b></button>`).join('');
}
function overdue(lead) { return lead.next_followup && new Date(lead.next_followup) <= new Date() && !['成交','失标','放弃'].includes(lead.stage); }
async function loadLeads() {
  const sequence = ++state.leadSeq;
  const params = new URLSearchParams({owner:$('#leadOwner').value, stage:$('#leadStage').value, q:$('#leadQuery').value.trim(), due:$('#dueOnly').checked});
  try {
    const data = await api('/api/leads?' + params);
    if (sequence !== state.leadSeq) return;
    $('#leadCount').textContent = `${data.total} 条`;
    $('#leadRows').innerHTML = data.items.map(l => `<tr><td><button class="project-title" data-follow="${esc(l.project_id)}">${esc(l.title)}</button><small>${sourceLocked(l) ? unlockButton(l) : esc(l.source || '来源待补全')}</small></td><td>${tag(l.stage, ['成交','已投标'].includes(l.stage) ? 'green' : '')}</td><td>${esc(l.owner || '待分配')}</td><td>${tag(l.priority, l.priority === '紧急' ? 'red' : l.priority === '重要' ? 'orange' : '')}</td><td class="${overdue(l) ? 'overdue' : ''}">${l.next_followup ? esc(l.next_followup.replace('T',' ')) : '未安排'}${overdue(l) ? '<small class="overdue">待跟进</small>' : ''}</td><td><button class="text-button" data-follow="${esc(l.project_id)}">跟进 →</button></td></tr>`).join('');
    $('#leadEmpty').innerHTML = data.items.length ? '' : empty('这里还没有待处理的线索', '从公告库加入线索，或调整负责人、阶段和到期筛选。', '<a class="button" href="#search">前往公告库</a>');
    renderStages();
  } catch (error) { if (sequence === state.leadSeq) { $('#leadRows').innerHTML = ''; $('#leadEmpty').innerHTML = `<div class="error-box">${esc(error.message)}</div>`; } }
}
async function route() {
  const hash = location.hash.slice(1);
  if (hash.startsWith('project/')) {
    await openProject(hash.slice(8)); return;
  }
  state.detailSeq++;
  if ($('#detailDialog').open) $('#detailDialog').close();
  const showAlerts = (hash === 'alerts' || hash === 'settings/alerts') && currentAccount?.role === 'admin';
  const previousPage = state.page;
  const valid = ['search','awards','collection-ops','leads','settings'].includes(hash) || workbenchPersonal.isPersonalPage(hash);
  const opsAllowed = ['admin','operator'].includes(currentAccount?.role);
  const awardsDenied = hash === 'awards' && !opsAllowed;
  const opsDenied = hash === 'collection-ops' && !opsAllowed;
  state.page = showAlerts ? 'settings' : (awardsDenied || opsDenied) ? 'search' : valid ? hash : 'search';
  if (awardsDenied) {
    // 中标分析仅 admin/operator 可读：其他角色直达时回落标讯搜索并提示（后端接口同样会 403）。
    if (location.hash === '#awards') history.replaceState(null, '', '#search');
    toast('当前账号无权访问「中标分析」，已返回标讯搜索', true);
  }
  if (opsDenied) {
    // 非管理员/运营直达采集监控：回落到标讯搜索并提示（后端接口同样会 403）。
    if (location.hash === '#collection-ops') history.replaceState(null, '', '#search');
    toast('当前账号无权访问「贵州采集监控」，已返回标讯搜索', true);
  }
  const section = workbenchPersonal.isPersonalPage(state.page) ? 'personal' : state.page;
  $$('.page').forEach(el => el.classList.toggle('active', el.id === 'page-'+section));
  $$('[data-page]').forEach(el => el.classList.toggle('active', el.dataset.page === state.page));
  $('#breadcrumb').textContent = {search:'标讯搜索',awards:'中标分析','collection-ops':'贵州采集监控',subscriptions:'我的订阅',favorites:'我的收藏',leads:'线索跟进',settings:'数据与成员'}[state.page];
  if (workbenchPersonal.isPersonalPage(state.page)) await workbenchPersonal.loadPage({reloadList:true, reset:previousPage !== state.page});
  if (state.page === 'search') await search();
  if (state.page === 'leads') await loadLeads();
  if (state.page === 'awards' && typeof window.loadAwardsPage === 'function') await window.loadAwardsPage();
  if (state.page === 'collection-ops' && typeof window.loadCollectionOpsPage === 'function') await window.loadCollectionOpsPage();
  if (state.page === 'settings' && state.meta) {
    if (showAlerts) $('#alertsPanel').scrollIntoView({block:'start'});
    const settingsError = $('#settingsError');
    if (settingsError) { settingsError.hidden = true; settingsError.textContent = ''; }
    const tasks = [
      ['智能预警', () => workbenchAlerts.refresh()],
      ['账号与健康信息', () => loadAccounts()],
      ['公告解锁申请', () => loadRequests()],
      ['来源目录', () => loadCatalogue(true).then(() => { if (state.page === 'settings') renderSources(); })],
      ['来源模板与栏目', () => openChannelPanel()]
    ];
    const results = await Promise.allSettled(tasks.map(([, run]) => run()));
    const failures = results.map((result, index) => result.status === 'rejected' ? `${tasks[index][0]}读取失败：${result.reason?.message || '请稍后重试'}` : '').filter(Boolean);
    if (failures.length && settingsError) { settingsError.textContent = failures.join('；'); settingsError.hidden = false; }
  }
}
function navigateProject(key, tab = 'article') { state.tab = tab; if (location.hash === '#project/'+key) openProject(key); else location.hash = 'project/'+key; }
async function openProject(key) {
  const sequence = ++state.detailSeq;
  const dialog = $('#detailDialog'); if (!dialog.open) { clearDialogStatus(dialog); dialog.showModal(); }
  $('#detailBody').innerHTML = '<div class="loading">正在打开项目…</div>';
  try { const p = await api('/api/projects/'+encodeURIComponent(key)); if (sequence !== state.detailSeq) return; state.project = p; renderDetail(); dialog.scrollTop = 0; }
  catch (error) { if (sequence === state.detailSeq) $('#detailBody').innerHTML = `<div class="error-box">${esc(error.message)}</div>`; }
}

function noticeArticle(project) {
  const fields = [
    ['项目编号', project.project_no], ['采购人', project.purchaser], ['代理机构', project.agency],
    ['地区', project.region], ['项目方向', project.industry], ['采购类别', project.category],
    ['预算', project.budget], ['截止时间', project.deadline],
  ].filter(([, value]) => value && value !== '待分类');
  const facts = fields.map(([label, value]) =>
    `<div class="info-item"><dt>${label}</dt><dd>${esc(value)}</dd></div>`).join('');
  const text = project.content?.trim();
  const attachments = sourceLocked(project) ? '' : '<div id="detailAttachments" class="attachment-block"></div>';
  return `${facts ? `<dl class="info-grid notice-facts">${facts}</dl>` : ''}
    <h3>公告正文</h3>${text ? `<p class="article-content">${esc(text)}</p>` : sourceLocked(project) ? '<p class="muted">解锁后可查看完整标题及原文链接。</p>' : '<p class="muted">暂未收录正文，可点击上方「抓取正文与附件」。</p>'}${attachments}`;
}
async function loadProjectAttachments(key) {
  const box = $('#detailAttachments');
  if (!box) return;
  try {
    const data = await api('/api/projects/' + encodeURIComponent(key) + '/attachments');
    if (state.project?.id !== key || !$('#detailAttachments')) return;
    if (!data.items.length) { box.innerHTML = '<h3>公告附件</h3><p class="muted">暂无附件。</p>'; return; }
    const labels = {done: '可下载', pending: '排队下载中', failed: '下载失败', skipped: '已跳过'};
    box.innerHTML = '<h3>公告附件</h3><ul class="attachment-list">' + data.items.map(item => {
      const name = esc(item.name || '公告附件');
      const size = item.size ? ` · ${(item.size / 1024).toFixed(0)} KB` : '';
      const status = labels[item.status] || item.status;
      return item.status === 'done'
        ? `<li><a href="/api/attachments/${esc(item.id)}/download">${name}</a><small>${esc(status)}${size}</small></li>`
        : `<li><span>${name}</span><small>${esc(status)}${item.error ? ' · ' + esc(item.error) : ''}</small></li>`;
    }).join('') + '</ul>';
  } catch (error) {
    box.innerHTML = `<p class="muted">附件列表暂不可用：${esc(error.message)}</p>`;
  }
}

function renderDetail() {
  const p = state.project, lead = p.lead, locked = sourceLocked(p);
  const url = locked ? '' : safeURL(p.url);
  const ownerOptions = [''].concat(state.meta?.members || []).map(m => `<option value="${esc(m)}" ${lead?.owner === m ? 'selected' : ''}>${esc(m || '待分配')}</option>`).join('');
  $('#detailBody').innerHTML = `<div class="detail-head"><div class="card-top">${typeTag(p.notice_type)}${lead ? tag(lead.stage,'green') : tag('尚未加入线索池')}</div><h2 id="detailTitle" tabindex="-1">${esc(p.title)}</h2><div class="project-meta">${locked ? '' : `<span>来源 <b>${esc(p.source || '待补全')}</b></span>`}<span>发布 <b>${esc(p.published_at || '日期待补全')}</b></span></div><div class="detail-actions">${locked ? unlockButton(p) : url ? `<a class="button" href="${esc(url)}" target="_blank" rel="noopener noreferrer">查看原始公告 ↗</a>` : ''}${lead ? '<button class="button primary" data-tab="follow">进入线索跟进 →</button>' : `<button class="button primary" data-convert="${esc(p.id)}">＋ 加入线索池</button>`}</div></div><div class="detail-tabs" role="tablist" aria-label="项目详情页签"><button type="button" role="tab" id="detailTabArticle" aria-controls="detail-article" aria-selected="${state.tab === 'article'}" tabindex="${state.tab === 'article' ? '0' : '-1'}" data-tab="article" class="${state.tab === 'article' ? 'active' : ''}">公告信息</button><button type="button" role="tab" id="detailTabFollow" aria-controls="detail-follow" aria-selected="${state.tab === 'follow'}" tabindex="${state.tab === 'follow' ? '0' : '-1'}" data-tab="follow" class="${state.tab === 'follow' ? 'active' : ''}">线索跟进${lead ? ' · '+p.notes.filter(n => n.kind === 'note').length : ''}</button></div><section id="detail-article" role="tabpanel" aria-labelledby="detailTabArticle" tabindex="0" class="detail-section ${state.tab === 'article' ? 'active' : ''}" ${state.tab === 'article' ? '' : 'hidden'}>${noticeArticle(p)}</section><section id="detail-follow" role="tabpanel" aria-labelledby="detailTabFollow" tabindex="0" class="detail-section ${state.tab === 'follow' ? 'active' : ''}" ${state.tab === 'follow' ? '' : 'hidden'}>${lead ? `<form id="leadForm"><div class="form-grid"><label>负责人<select name="owner">${ownerOptions}</select></label><label>跟进阶段<select name="stage">${state.meta.stage_options.map(s => `<option ${s === lead.stage ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></label><label>优先级<select name="priority">${['普通','重要','紧急'].map(s => `<option ${s === lead.priority ? 'selected' : ''}>${s}</option>`).join('')}</select></label><label>下次跟进（本机时间）<input name="next_followup" type="datetime-local" value="${esc(lead.next_followup)}"></label><label>业务联系人<input name="contact_name" maxlength="100" value="${esc(lead.contact_name)}" placeholder="例如：采购项目负责人"></label><label>联系方式<input name="contact_info" maxlength="300" value="${esc(lead.contact_info)}" placeholder="电话、邮箱或其他联系方式"></label></div><div class="form-footer"><span class="muted">负责人可在“数据与成员”中添加。</span><button type="submit" class="button primary">保存跟进信息</button></div></form><div class="notes"><h3>跟进记录</h3><form class="note-form" id="noteForm"><textarea name="body" required maxlength="10000" placeholder="记录沟通结果、客户需求，以及下一步计划…" aria-label="跟进记录内容"></textarea><button class="button" type="submit">＋ 添加记录</button></form><div class="timeline">${p.notes.map(n => `<div class="timeline-item ${n.kind === 'system' ? 'system' : ''}"><small>${esc(prettyTime(n.created_at))} · ${n.kind === 'system' ? '状态记录' : '沟通记录'}</small><p>${esc(n.body)}</p></div>`).join('')}</div></div>` : (state.meta?.library_read_only || currentAccount.role === 'viewer') ? '<p class="muted">本条公告尚无跟进记录。</p>' : empty('将项目加入线索池，开始跟进', '分配负责人、安排下次跟进，并记录每次沟通。', `<button class="button primary" data-convert="${esc(p.id)}">＋ 加入线索池</button>`)}</section>`;
  applyPermissions();
  if (!locked && p.collected_sources?.length > 1) $('.detail-head').insertAdjacentHTML('beforeend', `<p class="muted">收录频道：${p.collected_sources.map(esc).join(' · ')}（相同原文已合并）</p>`);
  $('.detail-actions').insertAdjacentHTML('beforeend', workbenchPersonal.favoriteButton(p.id));
  workbenchPersonal.loadFavoriteStatus($('#detailBody'));
  $('.detail-actions').insertAdjacentHTML('beforeend', '<button id="editProject" class="button library-write-only">补充 / 编辑信息</button>');
  if (!locked) {
    if (p.detail_status !== 'ready') {
      $('.detail-actions').insertAdjacentHTML('beforeend',
        `<button class="button" data-detail-fetch="${esc(p.id)}">抓取正文与附件</button>`);
    }
    loadProjectAttachments(p.id);
  }
  applyPermissions();
}
function chooseTab(tab) {
  state.tab = tab;
  $$('.detail-tabs [role="tab"]').forEach(b => {
    const active = b.dataset.tab === tab;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
    b.tabIndex = active ? 0 : -1;
  });
  $$('.detail-section').forEach(s => {
    const active = s.id === 'detail-' + tab;
    s.classList.toggle('active', active);
    s.hidden = !active;
  });
}
$('#detailBody').addEventListener('keydown', event => {
  const tab = event.target.closest('.detail-tabs [role="tab"]');
  if (!tab) return;
  const tabs = $$('.detail-tabs [role="tab"]');
  const index = tabs.indexOf(tab);
  let next = -1;
  if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
  else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = tabs.length - 1;
  if (next < 0) return;
  event.preventDefault();
  tabs[next].focus();
  chooseTab(tabs[next].dataset.tab);
});
async function refreshLists() { await refreshMeta(); if (state.page === 'leads') await loadLeads(); else if (state.page === 'search') await search(); }
async function convert(key, button) {
  await busy(button, async () => {
    const data = await api('/api/projects/'+key+'/lead','POST',{});
    await refreshLists(); toast(data.created ? '已加入线索池，可设置负责人和下次跟进' : '此项目已在线索池中');
    navigateProject(key,'follow');
  });
}
async function startCollection(button) {
  const settings = button.id === 'settingsCollect';
  const params = collectionParams(settings);
  const body = settings ? {source_ids:filteredSources().map(s => s.id)} : undefined;
  await busy(button, async () => {
    const result = await api('/api/collect?'+params, 'POST', body);
    await refreshMeta(); toast(`已开始采集：${result.scope_label || '全部行业'}，共 ${result.total} 个来源`);
  });
  if (state.running) { $('#collectButton').disabled = true; $('#settingsCollect').disabled = true; }
}

document.addEventListener('click', event => {
  const button = event.target.closest('button'); if (!button) return;
  if (button.hasAttribute('data-source-unlock')) {
    openSourceRequest(button.dataset.sourceUnlock);
    return;
  }
  if (button.dataset.open) navigateProject(button.dataset.open);
  if (button.dataset.detailFetch) {
    busy(button, async () => {
      const result = await api('/api/projects/' + encodeURIComponent(button.dataset.detailFetch) + '/detail', 'POST', {});
      toast(result.message || '已加入正文抓取队列');
    });
  }
  if (button.dataset.follow) navigateProject(button.dataset.follow,'follow');
  if (button.dataset.convert) convert(button.dataset.convert, button);
  if (button.dataset.tab) chooseTab(button.dataset.tab);
  if (button.dataset.stage) { $('#leadStage').value = $('#leadStage').value === button.dataset.stage ? '' : button.dataset.stage; loadLeads(); }
  if (button.id === 'editProject') {
    const form = $('#projectForm'), p = state.project;
    form.reset(); form.dataset.editing = p.id;
    for (const element of form.elements) if (element.name && p[element.name] !== undefined) {
      let value = p[element.name];
      if (element.type === 'date') value = value.slice(0,10);
      if (element.type === 'datetime-local') value = value.replace(' ','T').slice(0,16);
      element.value = value;
    }
    form.elements.url.disabled = true;
    form.elements.source.disabled = sourceLocked(p);
    form.elements.title.disabled = sourceLocked(p);
    if (sourceLocked(p)) {
      form.elements.url.value = '';
      form.elements.source.value = '';
    }
    form.dataset.originalValues = JSON.stringify(Object.fromEntries(new FormData(form)));
    form.dataset.revision = p.edit_revision;
    $('#projectDialogTitle').textContent = '补充 / 编辑项目信息';
    clearDialogStatus($('#projectDialog'));
    $('#projectDialog').showModal();
  }

});
document.addEventListener('submit', event => {
  if (event.target.id === 'leadForm') {
    event.preventDefault(); const form = event.target, p = state.project;
    const values = {stage:form.elements.stage.value, version:p.lead.version};
    for (const field of form.elements) {
      if (field.name && !field.disabled && field.value !== initialFieldValue(field)) values[field.name] = field.value;
    }
    busy($('button[type=submit]',form), async () => {
      const updated = await api('/api/leads/'+p.lead.id,'PATCH',values);
      if (state.project?.id === p.id) {
        state.project = updated; renderDetail();
        const title = $('#detailTitle'); if (title) title.focus({preventScroll:true});
      }
      await refreshLists(); toast('跟进信息已保存');
    });
  }
  if (event.target.id === 'noteForm') {
    event.preventDefault(); const form = event.target, p = state.project;
    busy($('button[type=submit]',form), async () => {
      await api('/api/leads/'+p.lead.id+'/notes','POST',Object.fromEntries(new FormData(form)));
      const updated = await api('/api/projects/'+p.id);
      if (state.project?.id === p.id) { state.project.notes = updated.notes; form.reset(); $('.timeline').innerHTML = updated.notes.map(n => `<div class="timeline-item ${n.kind === 'system' ? 'system' : ''}"><small>${esc(prettyTime(n.created_at))} · ${n.kind === 'system' ? '状态记录' : '沟通记录'}</small><p>${esc(n.body)}</p></div>`).join(''); }
      const counter = $('.detail-tabs button[data-tab="follow"]');
      if (state.project?.id === p.id && counter) counter.textContent = '线索跟进 · '+updated.notes.filter(n => n.kind === 'note').length;
      toast('沟通记录已保存');
    });
  }
});
$('#searchForm').addEventListener('submit', e => { e.preventDefault(); state.offset = 0; search(); });
for (const id of ['category','region','source','dateFrom','dateTo','tracked','scope','availability']) $('#'+id).addEventListener('change', () => { state.offset = 0; search(); });
function changeSourceIndustry(value) {
  $('#industry').value = value;
  $('#sourceIndustry').value = value;
  $('#sourceSector').value = ''; sourceLimit = 50; updateSourceOptions(); renderSources(); state.offset = 0; search();
}
$('#industry').addEventListener('change', () => changeSourceIndustry($('#industry').value));
$('#sourceIndustry').addEventListener('change', () => changeSourceIndustry($('#sourceIndustry').value));
$('#source').addEventListener('change', updateSourceOptions);
$('#clearRefine').addEventListener('click', () => { $('#refineQuery').value = ''; state.offset = 0; search(); });
$('#recentDays').addEventListener('change', () => {
  const custom = $('#recentDays').value === 'custom';
  $('#customDates').hidden = !custom;
  if (!custom) { $('#dateFrom').value = ''; $('#dateTo').value = ''; }
  state.offset = 0;
  search();
});
$('#resetSearch').addEventListener('click', () => { $('#searchForm').reset(); $('#customDates').hidden = true; $('#sourceSector').value = ''; updateSourceOptions(); renderSources(); selectedNoticeTypes.clear(); renderNoticeTypes(state.meta?.notice_types || []); $('#noticeType').open = false; state.offset = 0; search(); });
$('#prevPage').addEventListener('click', () => { state.offset = Math.max(0, state.offset - searchPageSize); search(new URLSearchParams(appliedSearchParams)); });
$('#nextPage').addEventListener('click', () => { state.offset += searchPageSize; search(new URLSearchParams(appliedSearchParams)); });
function setExportStatus(message, error = false) {
  const box = $('#exportStatus'); if (!box) return;
  box.hidden = !message; box.textContent = message || '';
  box.classList.toggle('error', !!error);
  box.classList.toggle('info', !!message && !error);
}
function exportDateError() {
  if ($('#recentDays').value !== 'custom') return '';
  const from = $('#dateFrom').value, to = $('#dateTo').value;
  if (!from || !to) return '请先完整填写自定义日期的起始和截止日期';
  if (from > to) return '开始日期不能晚于结束日期';
  return '';
}
async function exportProjects() {
  setExportStatus('');
  const dateError = exportDateError();
  if (dateError) { setExportStatus(dateError, true); toast(dateError, true); return; }
  if (state.total > 10000 && !window.confirm('当前结果超过 10000 条，导出仅包含前 10000 条。是否继续导出？')) return;
  let response;
  try {
    response = await fetch('/api/export?' + searchParams(false), {credentials:'same-origin', headers:{'Accept':'text/csv'}});
  } catch (error) {
    const message = '导出失败：连接暂时中断，请稍后重试';
    setExportStatus(message, true); toast(message, true); return;
  }
  if (response.status === 401) { location.replace('/login' + location.hash); return; }
  if (!response.ok) {
    let message = `导出失败（${response.status}），请稍后重试`;
    try {
      const data = await response.clone().json();
      if (data?.detail) message = '导出失败：' + (Array.isArray(data.detail) ? data.detail.map(e => `${(e.loc || []).slice(-1)[0] ?? ''}：${e.msg || ''}`).join('；') : data.detail);
    } catch { /* non-JSON error body */ }
    setExportStatus(message, true); toast(message, true); return;
  }
  const truncated = response.headers.get('X-Export-Truncated') === 'true';
  if (truncated && state.total <= 10000 && !window.confirm('导出内容可能因条数上限被截断，是否继续下载当前结果？')) {
    setExportStatus('导出已取消：结果可能被截断。', true); return;
  }
  try {
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url; link.download = 'bidmonitor-projects.csv'; link.hidden = true;
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const limited = truncated || state.total > 10000;
    const note = limited ? '导出已开始：结果超过或接近 10000 条上限，最多包含前 10000 条，内容可能被截断。' : '导出已开始。';
    setExportStatus(note, false); toast(note);
  } catch (error) {
    const message = '导出失败：无法生成下载文件，请稍后重试';
    setExportStatus(message, true); toast(message, true);
  }
}
$('#exportButton').addEventListener('click', event => busy(event.currentTarget, exportProjects));
$('#collectButton').addEventListener('click', e => startCollection(e.currentTarget));
$('#settingsCollect').addEventListener('click', e => startCollection(e.currentTarget));
$('#stopCollect').addEventListener('click', e => busy(e.currentTarget, async () => { const data = await api('/api/collect/stop','POST'); toast(data.message); }));
$('#refreshLeads').addEventListener('click', e => busy(e.currentTarget, refreshLists));
for (const id of ['leadOwner','leadStage','dueOnly']) $('#'+id).addEventListener('change',loadLeads);
let leadTimer; $('#leadQuery').addEventListener('input', () => { clearTimeout(leadTimer); leadTimer = setTimeout(loadLeads,250); });
$('#memberForm').addEventListener('submit', e => { e.preventDefault(); const form = e.currentTarget; busy($('button',form),async () => { await api('/api/members','POST',Object.fromEntries(new FormData(form))); form.reset(); await refreshMeta(); toast('成员已添加'); }); });
function clearProjectEdit() {
  const form = $('#projectForm');
  $('#projectDialog').close();
  form.reset();
  for (const key of ['editing', 'originalValues', 'revision']) delete form.dataset[key];
  for (const field of ['url', 'source', 'title']) form.elements[field].disabled = false;
}
$('#addProjectButton').addEventListener('click', () => {
  clearProjectEdit();
  $('#projectDialogTitle').textContent = '录入项目';
  clearDialogStatus($('#projectDialog'));
  $('#projectDialog').showModal();
});
$('#closeProject').addEventListener('click', () => $('#projectDialog').close());
$('#projectForm').addEventListener('submit', e => {
  e.preventDefault();
  const form = e.currentTarget;
  busy($('button[type=submit]', form), async () => {
    const editing = form.dataset.editing;
    const values = Object.fromEntries(new FormData(form));
    if (editing) {
      const original = JSON.parse(form.dataset.originalValues);
      for (const key of Object.keys(values)) {
        if (values[key] === original[key]) delete values[key];
      }
      values.expected_revision = form.dataset.revision;
    }
    const data = await api('/api/projects'+(editing ? '/'+editing : ''), editing ? 'PATCH' : 'POST', values);
    $('#projectDialog').close();
    form.reset();
    await refreshLists();
    toast(data.created ? '项目已录入' : '项目信息已更新');
    navigateProject(data.project.id);
  });
});
function closeDetail() { state.detailSeq++; if ($('#detailDialog').open) $('#detailDialog').close(); location.hash = state.page; }
$('#closeDetail').addEventListener('click',closeDetail);
$('#detailDialog').addEventListener('cancel', e => { e.preventDefault(); closeDetail(); });
$('#copyProjectLink').addEventListener('click', e => busy(e.currentTarget,async () => { await navigator.clipboard.writeText(location.href); toast('工作台链接已复制'); }));
window.addEventListener('hashchange', () => { route().catch(error => toast(error?.message || '页面加载失败，请刷新重试', true)); });
async function poll() {
  try {
    await syncIdentity();
    const wasRunning = state.running;
    if (!state.meta || Date.now() - lastMetaRefresh > 60000) {
      await refreshMeta();
    } else {
      const {uptime_seconds, ...status} = await api('/api/collection/status');
      const grantsChanged = status.source_access_revision !== undefined && status.source_access_revision !== currentAccount.source_access_revision;
      if ((typeof status.source_access === 'boolean' && status.source_access !== hasSourceAccess()) || grantsChanged) {
        await refreshMeta();
        return;
      }
      syncServiceUptime(state.meta.library_read_only ? null : uptime_seconds);
      Object.assign(state.meta, status);
      state.running = status.collection.running;
      $('#collectionStatus').textContent = formatCollectionStatus(status.collection);
      for (const id of ['collectButton','settingsCollect']) $('#'+id).disabled = state.running;
      $('#collectButton').textContent = state.running ? '正在采集…' : '↻ 采集最新公告';
      $('#stopCollect').disabled = !state.running;
      renderSchedule();
      applyPermissions();
    }
    if (wasRunning && !state.running) {
      await refreshLists();
      if (currentAccount.role === 'admin') toast(state.meta.collection.message, state.meta.collection.failures > 0);
    }
  } catch { syncServiceUptime(null); }
  finally { setTimeout(poll,5000); }
}
workbenchPersonal.bind();
function formatCollectionStatus(collection) {
  const message = collection?.message || '';
  const label = collection?.scope_label;
  return (label && !message.includes('范围：') ? '范围：' + label + '；' : '') + message;
}
// 实时同步 /api/auth/me：角色、source_config_access、source_access 变化时立即更新界面与路由。
function identityView(account) {
  return JSON.stringify([account.role, !!account.source_access, !!account.source_config_access, account.source_access_revision]);
}
async function syncIdentity(force = false) {
  if (!currentAccount || identitySyncing) return false;
  if (!force && Date.now() - identityCheckAt < 10000) return false;
  identitySyncing = true; identityCheckAt = Date.now();
  try {
    const identity = await api('/api/auth/me');
    const next = identity?.user;
    if (!next) return false;
    if (next.id !== currentAccount.id || identity.csrf !== csrfToken) { workbenchPersonal.clearResults(); location.reload(); return true; }
    const before = identityView(currentAccount);
    if (before === identityView(next)) return false;
    const previous = JSON.parse(before);
    currentAccount = {...currentAccount, ...next};
    document.body.dataset.role = currentAccount.role;
    const wasAdmin = previous[0] === 'admin', wasConfig = previous[2];
    applyPermissions();
    // 角色或来源配置权限变化：重跑当前路由的权限门控，必要时刷新元数据。
    if (['collection-ops','awards'].includes(state.page) && !['admin','operator'].includes(currentAccount.role)) await route();
    if (wasAdmin !== (currentAccount.role === 'admin') || (state.page === 'settings' && hasSourceConfig() !== wasConfig)) {
      if (currentAccount.role === 'admin') await refreshMeta();
      await route();
    }
    if (hasSourceConfig()) {
      if (!wasConfig) { configPanelLoaded = false; templatesLoadedAt = 0; catalogueLoadedAt = 0; }
      if (state.meta) { try { await loadCatalogue(true); if (state.page === 'settings') renderSources(); } catch { /* 下一轮重试 */ } }
      if (!wasConfig && state.page === 'settings') { try { await openChannelPanel(true); } catch { /* 面板会显示自身错误 */ } }
    } else {
      configPanelLoaded = false; configSources = [];
      const box = $('#channelResult'); if (box) { box.replaceChildren(); delete box.dataset.channels; }
    }
    return true;
  } catch { return false; } finally { identitySyncing = false; }
}
async function verifySessionOnReturn() {
  if (!currentAccount || document.visibilityState !== 'visible') return;
  try { await syncIdentity(true); } catch { /* The normal session and connectivity handling resumes on the next request. */ }
}
document.addEventListener('visibilitychange', verifySessionOnReturn);
window.addEventListener('pageshow', event => { if (event.persisted) verifySessionOnReturn(); });
(async () => {
  try {
    const identity=await api('/api/auth/me'); currentAccount=identity.user; csrfToken=identity.csrf;
    workbenchPersonal.configure(identity.personal_enabled);
    document.body.dataset.role=currentAccount.role;
    applyPermissions();
    if ($('#accountName')) $('#accountName').textContent=currentAccount.username;
    $$('[data-account-name]').forEach(node => { node.textContent = currentAccount.username || ''; });
    await refreshMeta(); await route();
    if (state.page !== 'settings') loadCatalogue(false).catch(() => {});
  } catch (error) { toast(error.message,true); $('#projectResults').innerHTML = '<div class="error-box">连接失败，请刷新重试。</div>'; }
  setTimeout(poll,5000);
})();

let sourceLimit = 50, scheduleDirty = false, scheduleInitialized = false;
const sourceLabels = {pending:'尚未验证',running:'正在采集',success:'采集成功',partial:'部分失败',empty:'窗口内无公告',blocked:'访问受限',needs_adapter:'待适配',error:'采集失败',stopped:'已停止',interrupted:'上次中断'};
// 贵州 Profile 是否接管自动采集：优先后端 schedule.managed_by（profile/guizhou_profile）；
// 若后端尚未返回该字段，则回退读取 GET /api/collection/ops/guizhou 的现有 profile_active。
function scheduleManagedByProfile() {
  const owner = state.meta?.schedule?.managed_by;
  if (owner === 'profile' || owner === 'guizhou_profile') return true;
  if (owner === undefined || owner === null || owner === '') return opsProfileActive === true;
  return false;
}
async function probeOpsProfile() {
  if (!currentAccount || currentAccount.role !== 'admin' || state.meta?.library_read_only) return;
  if (state.meta?.schedule?.managed_by === 'profile' || state.meta?.schedule?.managed_by === 'guizhou_profile') return;
  if (opsProfileProbePending || (opsProfileProbedAt && Date.now() - opsProfileProbedAt < 30000)) return;
  opsProfileProbePending = true;
  try {
    const overview = await api('/api/collection/ops/guizhou');
    if (typeof overview?.profile_active === 'boolean') {
      opsProfileActive = overview.profile_active;
      if (state.meta) renderSchedule();
    }
  } catch { /* 接口暂不可用（旧部署/权限不足）时保持表单可用，不误报已接管 */ }
  finally { opsProfileProbePending = false; opsProfileProbedAt = Date.now(); }
}
window.workbenchSyncOpsProfile = (active) => {
  opsProfileActive = !!active; opsProfileProbedAt = Date.now();
  if (state.meta) renderSchedule();
};
function renderSchedule() {
  if (state.meta.library_read_only) return;
  const c = state.meta.collection, s = state.meta.schedule;
  const managed = scheduleManagedByProfile();
  const isAdmin = currentAccount?.role === 'admin';
  const note = $('#scheduleManagedNote'), ownerTag = $('#scheduleOwnerTag'), form = $('#scheduleForm');
  if (note) note.hidden = !managed;
  if (ownerTag) ownerTag.textContent = managed ? '由贵州采集监控管理' : '本机调度';
  if (form) form.hidden = managed;
  for (const id of ['scheduleEnabled','scheduleContinuous','scheduleInterval','schedulePages','scheduleMaxSources','scheduleMaxPages']) {
    const node = $('#' + id); if (node) node.disabled = !isAdmin || managed;
  }
  $$('#scheduleForm button').forEach(node => { node.disabled = !isAdmin || managed; });
  if (!scheduleInitialized || !scheduleDirty) {
    $('#scheduleEnabled').checked = s.enabled;
    $('#scheduleContinuous').checked = !!s.continuous;
    $('#scheduleInterval').value = s.interval_minutes;
    $('#schedulePages').value = s.pages_per_source;
    if ($('#scheduleMaxSources')) $('#scheduleMaxSources').value = s.max_sources_per_round || 200;
    if ($('#scheduleMaxPages')) $('#scheduleMaxPages').value = s.max_pages_per_round || 600;
    scheduleInitialized = true;
  }
  $('#scheduleStatus').textContent = managed
    ? '自动采集当前由「贵州采集监控」Profile 管理，全局自动更新计划已让位；请到「贵州采集监控」页调整自动采集开关与来源范围。'
    : s.enabled && s.continuous ? `连续采集已启用 · ${c.running ? '正在采集，本轮结束立即继续' : '正在等待可采集来源，自动重试'} · 保留来源冷却。服务需保持运行。` : s.enabled ? `自动更新已启用 · 每 ${s.interval_minutes} 分钟 · ${c.running ? '本轮结束后安排下次更新' : '下次：'+prettyTime(s.next_run)}。服务需保持运行。` : '自动更新已暂停，可随时手动采集。';
  $('#collectionProgress').max = Math.max(1,c.total); $('#collectionProgress').value = c.completed;
}
// wave2-source-schedule-helpers:start
const GUIZHOU_PRIMARY_SOURCE_IDS = ['direct-trade-52', 'direct-gov-52'];
function isGuizhouSource(source) {
  if (!source) return false;
  if (GUIZHOU_PRIMARY_SOURCE_IDS.includes(String(source.id || ''))) return true;
  return [source.province, source.name, source.url].some(value => String(value || '').includes('贵州'));
}
function isAuxiliaryGuizhouSource(source) {
  if (!source || !source.enabled || !isGuizhouSource(source)) return false;
  // 后端 sources 已返回 profile_scheduled 时优先使用；true 表示由贵州 Profile 自动调度。
  if (typeof source.profile_scheduled === 'boolean') return !source.profile_scheduled;
  // 兜底：仅已核验省级主适配器（两个主来源 / 无栏目规则的省站直采）纳入自动调度。
  if (GUIZHOU_PRIMARY_SOURCE_IDS.includes(String(source.id || ''))) return false;
  if (source.rule_channel) return false;
  return source.channel !== '省站直采';
}
// wave2-source-schedule-helpers:end
function filteredSources() {
  const query = $('#sourceQuery').value.trim().toLowerCase(), kind = $('#sourceKind').value;
  const province = $('#sourceProvince').value, health = $('#sourceHealth').value;
  const channel = $('#sourceChannel').value, sector = $('#sourceSector').value;
  const problems = s => ['error','blocked','needs_adapter','partial','interrupted'].includes(s.status);
  return industrySources().filter(s => (!sector || (s.sectors || []).includes(sector))
    && (!query || s.name.toLowerCase().includes(query)) && (!kind || s.kind === kind)
    && (!province || s.province === province)
    && (!channel || ({direct:'省站直采',national:'全国平台汇聚',website:'网站直采',enterprise:'企业直采',central:'国家主网直采'})[channel] === s.channel)
    && (!health || (health === 'data' && s.stored_count > 0) || (health === 'problem' && problems(s))
      || (health === 'pending' && s.status === 'pending') || (health === 'disabled' && !s.enabled)
      || (health === 'empty' && s.stored_count === 0) || (health === 'backfill' && s.coverage === 'backfill')));
}
function renderSources() {
  if (!hasSourceAccess() || !state.meta) return;
  $('#sourceIndustry').value = $('#industry').value;
  const baseSources = [...industrySourceCandidates()].sort((a,b) => Number(b.channel === '省站直采') - Number(a.channel === '省站直采') || a.province.localeCompare(b.province,'zh-CN'));
  selectOptions($('#sourceProvince'), [...new Set(baseSources.map(s => s.province))], '全部地区');
  const sectors = [...new Set([...($('#industry').value ? (state.meta.source_industry_sectors?.[$('#industry').value] || [$('#industry').value]) : (state.meta.source_sectors || [])), ...baseSources.flatMap(s => s.sectors || ['其他行业'])])].sort((a,b) => a.localeCompare(b,'zh-CN'));
  selectOptions($('#sourceSector'), sectors, '全部细分行业');
  const sources = baseSources.filter(s => matchesSourceIndustry(s, $('#sourceSector').value));
  $('#sourceCoverage').innerHTML = `<table class="coverage-table"><thead><tr><th>采购主体行业（辅助）</th><th>登记入口</th><th>已采到公告</th><th>待适配</th><th>受限停用</th></tr></thead><tbody>${sectors.map(sector => { const group = sources.filter(s => (s.sectors || ['其他行业']).includes(sector)); return `<tr><td>${esc(sector)}</td><td>${new Set(group.map(s => new URL(s.url).hostname.replace(/^www\./,''))).size}</td><td>${group.filter(s => s.stored_count > 0).length}</td><td>${group.filter(s => s.status === 'needs_adapter').length}</td><td>${group.filter(s => s.status === 'blocked').length}</td></tr>`; }).join('')}</tbody></table>`;
  const problems = s => ['error','blocked','needs_adapter','partial','interrupted'].includes(s.status);
  const websites = new Set(sources.map(s => { try { return new URL(s.url).hostname.replace(/^www\./,''); } catch { return ''; } }).filter(Boolean));
  const stats = [['独立网站',websites.size,'按域名去重，不以频道重复计数'],['采集频道',sources.length,'同一网站可有直采与汇聚频道'],['已有采集数据',sources.filter(s => s.stored_count > 0).length,'实际入库的频道数量'],['启用采集',sources.filter(s => s.enabled).length,'未验证、失败及停用状态单独标注']];
  $('#sourceStats').innerHTML = stats.map(([label,count,hint]) => `<div class="stat"><div class="stat-label">${label}</div><div class="stat-number">${count}</div><div class="stat-foot">${hint}</div></div>`).join('');
  const rows = filteredSources();
  const enabled = rows.filter(s => s.enabled);
  $('#sourceListScope').textContent = `当前行业：${$('#industry').value || '全部行业'}${$('#sourceSector').value ? ' / '+$('#sourceSector').value : ''} · 当前筛选 ${rows.length} 个来源，${enabled.length} 个已启用。` + (state.meta.library_read_only ? '' : '开始采集仅处理当前范围。');
  $('#settingsCollect').disabled = state.running || !enabled.length;
  $('#provincialCollect').disabled = state.running || !enabled.some(s => s.channel === '省站直采');
  $('#sourceCount').textContent = `匹配 ${rows.length} 个来源 · 显示 ${Math.min(sourceLimit,rows.length)} 个`;
  $('#moreSources').hidden = sourceLimit >= rows.length;
  $('#sourceList').innerHTML = rows.length ? rows.slice(0,sourceLimit).map(s => { s = {...s, ...(sourceDetails.get(s.id)?.data || {})}; const manageable = canManageSource(s); const auxiliary = isAuxiliaryGuizhouSource(s); return `<article class="source-row" data-source-row="${esc(s.id)}"><div class="source-main"><div class="source-heading"><h3>${esc(s.name)}</h3>${auxiliary ? '<span class="tag orange source-auxiliary">辅助来源（未纳入贵州自动调度）</span>' : ''}${tag(sourceLabels[s.status] || s.status, ['success','empty'].includes(s.status) ? 'green' : problems(s) ? 'orange' : '')}</div><div class="source-meta">${esc(s.province)} · ${esc(s.kind)} · ${esc(s.channel)} · ${esc((s.sectors || []).join(' / '))} · 已收录 ${s.stored_count} 条</div><p>${esc(s.scope)}</p>${auxiliary ? '<p class="source-auxiliary-note">该来源不在贵州自动调度范围内：可手动采集，或经管理员批准后单独启用/调度。</p>' : ''}${s.coverage ? tag(({backfill:'有待续采的历史页',limited:'覆盖有限，请结合原站核对',window:'已检查查询窗口'})[s.coverage] || s.coverage, s.coverage === 'window' ? '' : 'orange') : ''}<div class="source-message">${esc(s.message || '尚未执行采集，不能确认可用')}</div><small>最近尝试：${esc(prettyTime(s.last_attempt))}　最近有数据：${esc(prettyTime(s.last_success))}${s.retry_at ? '　自动重试不早于：'+esc(prettyTime(s.retry_at)) : ''}</small><div class="source-links"><a href="${esc(safeURL(s.url))}" target="_blank" rel="noopener noreferrer">平台原站 ↗</a>${s.evidence_url ? `<a href="${esc(safeURL(s.evidence_url))}" target="_blank" rel="noopener noreferrer">目录依据 ↗</a>` : ''}${s.feed_url ? `<a href="${esc(safeURL(s.feed_url))}" target="_blank" rel="noopener noreferrer">汇聚入口 ↗</a>` : ''}</div></div>${manageable ? `<div class="source-actions library-write-only"><button class="button" data-source-toggle="${esc(s.id)}" data-enabled="${s.enabled}">${s.enabled ? '停用来源' : '启用来源'}</button><button class="button" data-source-collect="${esc(s.id)}" ${state.running ? 'disabled' : ''}>单独采集</button></div>` : ''}</article>`; }).join('') : empty('没有匹配的数据源','调整名称、地区或状态筛选。');
  hydrateSourceDetails(rows.slice(0,sourceLimit));
  applyPermissions();
  const coverageBox = $('#fieldCoverage');
  if (coverageBox) {
    const coverage = state.meta.field_coverage || {};
    const labels = {purchaser:'采购人', agency:'代理机构', project_no:'项目编号', budget:'预算', deadline:'截止时间', region:'地区', category:'采购类别'};
    const parts = Object.entries(labels).filter(([key]) => coverage[key]).map(([key, label]) =>
      `${label} ${Math.round((coverage[key].ratio || 0) * 100)}%（${coverage[key].count || 0}）`);
    coverageBox.hidden = !parts.length;
    coverageBox.textContent = parts.length ? `可见公告字段完整率：${parts.join(' · ')}` : '';
  }
}
async function hydrateSourceDetails(rows) {
  if (!hasSourceAccess() || sourceDetailsLoading || state.page!=='settings') return;
  const missing=rows.filter(s=>!sourceDetails.has(s.id) || Date.now()-sourceDetails.get(s.id).at>30000).slice(0,100);
  if (!missing.length) return;
  sourceDetailsLoading=true;
  try {
    const params=new URLSearchParams(); missing.forEach(s=>params.append('ids',s.id));
    const data=await api('/api/sources/details?'+params);
    if (!hasSourceAccess()) return;
    data.items.forEach(s=>sourceDetails.set(s.id,{data:s,at:Date.now()}));
    sourceDetailsLoading=false;
    if (state.page==='settings') renderSources();
  } catch (error) { toast('来源详情暂时无法加载，请稍后重试',true); }
  finally { sourceDetailsLoading=false; }
}
async function loadCatalogue(full=false) {
  if (!hasSourceAccess() || !state.meta) return;
  if (!full && catalogueLoadedAt && Date.now()-catalogueLoadedAt<60000) return;
  // 管理员用 summary；运营账号取完整行（含 can_manage / origin / owner_user_id），
  // 才能按 s.can_manage 只对可管理的来源显示操作按钮。
  const data=await api('/api/sources' + (currentAccount?.role === 'admin' ? '?summary=true' : ''));
  if (!hasSourceAccess()) return;
  state.meta.source_configs=data.items; catalogueLoadedAt=Date.now();
  updateSourceOptions(); applyPermissions();
}
function hasSourceConfig() {
  return currentAccount?.role === 'admin' || currentAccount?.source_config_access === true;
}
const channelStatusLabels = {draft:'草稿', probing:'探测中', verified:'已发布', drifting:'需复核', needs_review:'需修复', paused:'已暂停'};
let templatesLoadedAt = 0, activeChannel = null, configSources = [], channelDirty = false, channelsRequestSeq = 0;
function channelField(selector) { return ($(selector)?.value || '').trim(); }
function syncChannelNextField() {
  const field = $('#channelNextField');
  if (field) field.hidden = $('#channelMode')?.value !== 'next';
}
function channelConfigFromForm() {
  const interval = Math.min(1440, Math.max(0, Number($('#channelInterval').value) || 0));
  const mode = $('#channelMode').value;
  const pagination = {mode, max_pages: Math.min(20, Math.max(1, Number($('#channelPages').value) || 3))};
  if (mode === 'next') pagination.next = channelField('#channelNext');
  return {
    pagination,
    list: {row: channelField('#channelRow'), link: channelField('#channelLink') || 'a[href]',
           date: channelField('#channelDate'), detail_pattern: channelField('#channelPattern')},
    filters: {require_date: $('#channelRequireDate').checked, exclude_results: true},
    schedule: {interval_minutes: interval},
    render: $('#channelRender').value,
  };
}
function setChannelStatus(message) {
  const status = $('#channelStatus');
  if (status) status.textContent = message || '';
}
function setChannelPublishEnabled(enabled) {
  const button = $('#channelPublish');
  if (button) button.disabled = !enabled;
}
function clearChannelTrial() {
  const trial = $('#channelTrialResult');
  if (trial) trial.replaceChildren();
}
function resetChannelForm() {
  for (const id of ['channelLabel', 'channelUrl', 'channelRow', 'channelDate', 'channelPattern']) {
    const node = $('#' + id); if (node) node.value = '';
  }
  const mode = $('#channelMode'); if (mode) mode.value = 'link';
  const next = $('#channelNext'); if (next) next.value = '';
  syncChannelNextField();
  const pages = $('#channelPages'); if (pages) pages.value = '3';
  const interval = $('#channelInterval'); if (interval) interval.value = '0';
  const render = $('#channelRender'); if (render) render.value = 'never';
  const link = $('#channelLink'); if (link) link.value = 'a[href]';
  const requireDate = $('#channelRequireDate'); if (requireDate) requireDate.checked = true;
}
function markChannelDirty() {
  channelDirty = true;
  clearChannelTrial();
  setChannelPublishEnabled(false);
  setChannelStatus('有未保存修改，请先保存再试采');
}
function fillChannelForm(channel) {
  const config = channel.config || {};
  $('#channelUrl').value = channel.url || '';
  $('#channelLabel').value = channel.label || '';
  $('#channelMode').value = (config.pagination || {}).mode || 'link';
  $('#channelPages').value = (config.pagination || {}).max_pages || 3;
  $('#channelNext').value = (config.pagination || {}).next || '';
  syncChannelNextField();
  $('#channelInterval').value = (config.schedule || {}).interval_minutes || 0;
  $('#channelRender').value = ['auto', 'always'].includes(config.render) ? config.render : 'never';
  $('#channelRow').value = (config.list || {}).row || '';
  $('#channelLink').value = (config.list || {}).link || 'a[href]';
  $('#channelDate').value = (config.list || {}).date || '';
  $('#channelPattern').value = (config.list || {}).detail_pattern || '';
  $('#channelRequireDate').checked = (config.filters || {}).require_date !== false;
  channelDirty = false;
  setChannelPublishEnabled(false);
}
function renderChannelResult(report) {
  const box = $('#channelTrialResult') || $('#channelResult');
  if (!box) return;
  if (!report) { box.innerHTML = ''; return; }
  const rows = (report.sample || []).map(row => `<tr><td>${esc(row.title)}</td><td>${esc(row.published_at || '无日期')}</td><td>${esc(row.notice_type || '')}</td></tr>`).join('');
  box.innerHTML = `<div class="notice">试采结果：共 ${report.rows} 行，其中 ${report.dated} 行带发布日期（比例 ${Math.round((report.dated_ratio || 0) * 100)}%）。</div>`
    + (report.warnings && report.warnings.length ? `<p class="error-box" role="alert">${report.warnings.map(w => esc(w)).join('；')}</p>` : '')
    + (rows ? `<div class="table-wrap"><table><thead><tr><th>标题</th><th>发布日期</th><th>类型</th></tr></thead><tbody>${rows}</tbody></table></div>` : '');
}
function renderProbeReport(report) {
  const box = $('#channelTrialResult') || $('#channelResult');
  if (!box) return;
  const sample = (report.sample || []).map(row => `<tr><td>${esc(row.title)}</td><td>${esc(row.published_at || '无日期')}</td></tr>`).join('');
  const hints = [];
  if (report.blocked) hints.push('原站返回验证或限流页，暂不可采集');
  if (report.needs_render) hints.push($('#channelRender').value === 'never'
    ? '页面像是由脚本渲染的，可把「浏览器渲染」设为「列表为空时渲染」后重新探测'
    : '已按浏览器渲染模式读取');
  box.innerHTML = `<div class="notice">探测结果：同站链接 ${report.candidate_rows} 个，可识别公告 ${report.dated_rows} 条${report.rendered ? '（已渲染）' : ''}。${hints.map(esc).join('；')}</div>`
    + (sample ? `<div class="table-wrap"><table><thead><tr><th>识别到的公告</th><th>发布日期</th></tr></thead><tbody>${sample}</tbody></table></div>` : '');
}
async function loadTemplates(force = false) {
  const box = $('#templateList');
  if (!box || !hasSourceConfig()) return false;
  if (!force && templatesLoadedAt && Date.now() - templatesLoadedAt < 60000) return true;
  try {
    const data = await api('/api/templates');
    templatesLoadedAt = Date.now();
    box.innerHTML = data.items.length
      ? data.items.map(t => `<div class="template-row"><div><strong>${esc(t.name)}</strong><small>${esc(t.province)} · ${esc(t.kind)} · ${esc((t.hosts || []).join('、'))} · 栏目 ${t.channels.length} 个 · 模板版本 ${esc(t.version)}</small></div><button type="button" class="button" data-template="${esc(t.id)}">复制为来源</button></div>`).join('')
      : '<div class="notice">没有可用模板。</div>';
    return true;
  } catch (error) {
    box.innerHTML = `<div class="notice">模板读取失败：${esc(error.message)}</div>`;
    return false;
  }
}
function canManageSource(source) {
  if (typeof source?.can_manage === 'boolean') return source.can_manage;
  if (currentAccount?.role === 'admin') return true;
  if (!hasSourceConfig()) return false;
  return ['template', 'customer'].includes(source?.origin) && source.owner_user_id === currentAccount?.id;
}
async function loadChannels(sourceId) {
  const seq = ++channelsRequestSeq;
  activeChannel = null;
  setChannelPublishEnabled(false);
  const box = $('#channelResult');
  if (!box) return null;
  if (!sourceId) { box.replaceChildren(); delete box.dataset.channels; return null; }
  if ($('#channelSource').value !== sourceId) return null;
  box.innerHTML = '<div class="notice">正在读取栏目…</div>';
  delete box.dataset.channels;
  try {
    const data = await api('/api/sources/' + encodeURIComponent(sourceId) + '/channels');
    if (seq !== channelsRequestSeq || $('#channelSource').value !== sourceId) return null;
    const healthLine = c => {
      if (c.status === 'drifting' || c.health_message) return `<small class="source-message">${esc(c.health_message || '规则可能失效，请复核')}</small>`;
      if (c.health_last_run) return `<small>最近 ${esc(c.health_rows)} 行 · 新增 ${esc(c.health_new)} · ${esc(prettyTime(c.health_last_run))}${c.health_next_run ? ' · 下次不早于 ' + esc(prettyTime(c.health_next_run)) : ''}</small>`;
      return '<small>尚未采集</small>';
    };
    box.innerHTML = data.items.length
      ? '<h3>该来源的栏目</h3>' + data.items.map(c => `<div class="channel-row">${tag(channelStatusLabels[c.status] || c.status, c.status === 'verified' ? 'green' : 'orange')}<div><strong>${esc(c.label)}</strong><small>${esc(c.url)}</small>${healthLine(c)}</div><span class="channel-actions"><button type="button" class="button" data-channel="${esc(c.id)}">载入规则</button>${c.version > 1 ? `<button type="button" class="button" data-channel-rollback="${esc(c.id)}">回滚 v${c.version - 1}</button>` : ''}</span></div>`).join('')
      : '<div class="notice">该来源还没有栏目，填好下面的表单后保存。</div>';
    box.dataset.channels = JSON.stringify(data.items);
    activeChannel = null;
    setChannelPublishEnabled(false);
    return data.items;
  } catch (error) {
    if (seq !== channelsRequestSeq || $('#channelSource').value !== sourceId) return null;
    box.innerHTML = `<div class="notice">栏目读取失败：${esc(error.message)}</div>`;
    delete box.dataset.channels;
    return null;
  }
}
async function loadChannelSources(preferredId) {
  const select = $('#channelSource');
  if (!select || !hasSourceConfig()) return false;
  const seq = ++channelsRequestSeq;
  activeChannel = null;
  channelDirty = false;
  clearChannelTrial();
  setChannelStatus('');
  setChannelPublishEnabled(false);
  const box = $('#channelResult');
  if (box) { box.replaceChildren(); delete box.dataset.channels; }
  let data;
  try {
    data = await api('/api/sources');
    if (seq !== channelsRequestSeq) return false;
  } catch (error) {
    if (seq !== channelsRequestSeq) return false;
    configSources = [];
    select.innerHTML = '<option value="">选择来源</option>';
    if (box) box.innerHTML = `<div class="notice">来源列表读取失败：${esc(error.message)}</div>`;
    return false;
  }
  configSources = Array.isArray(data.items) ? data.items : [];
  const usable = configSources.filter(canManageSource);
  select.innerHTML = '<option value="">选择来源</option>'
    + usable.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
  const wanted = preferredId && usable.some(s => s.id === preferredId) ? preferredId : usable.length ? usable[0].id : '';
  select.value = wanted;
  resetChannelForm();
  if (!wanted) {
    if (box) box.innerHTML = `<div class="notice">${currentAccount?.role === 'admin'
      ? '没有可管理的来源。可先在上方从模板复制一个来源，或在“扩充来源库”导入。'
      : '没有可管理的来源。可先在上方从模板复制一个来源，或联系管理员为你的账号分配来源。'}</div>`;
    return true;
  }
  await loadChannels(wanted);
  return true;
}
let configPanelLoaded = false;
async function openChannelPanel(force = false) {
  if (!hasSourceConfig() || !$('#channelPanel')) return;
  if (configPanelLoaded && !force) return;
  const previous = $('#channelSource')?.value || '';
  const templatesOk = await loadTemplates(force);
  const sourcesOk = await loadChannelSources(force && previous ? previous : undefined);
  configPanelLoaded = !!(templatesOk && sourcesOk);
}

function updateAccess(allowed) {  if (typeof allowed !== 'boolean' || allowed === hasSourceAccess()) return false;
  currentAccount.source_access = allowed;
  state.searchSeq++;
  state.leadSeq++;
  state.detailSeq++;
  state.project = null;
  catalogueLoadedAt = 0;
  sourceDetails.clear();
  if (state.meta) state.meta.source_configs = [];
  for (const id of ['projectResults','leadRows','detailBody','sourceList','sourceStats','sourceCoverage','runList']) {
    $('#' + id).replaceChildren();
  }
  $('#source').value = '';
  $('#sourceSector').value = '';
  if ($('#projectDialog').open && $('#projectForm').dataset.editing && !allowed) clearProjectEdit();
  applyPermissions();
  return true;
}
function initialFieldValue(field) {
  if (field.tagName === 'SELECT') return [...field.options].find(o => o.defaultSelected)?.value ?? field.options[0]?.value;
  return field.defaultValue;
}
function followDrafts() {
  if (!$('#detailDialog').open || !state.project) return null;
  const fields = [];
  for (const id of ['leadForm', 'noteForm']) {
    for (const field of document.getElementById(id)?.elements || []) {
      if (!field.name || field.disabled) continue;
      if (field.value !== initialFieldValue(field)) fields.push([id, field.name, field.value]);
    }
  }
  return {project:state.project.id, fields};
}
function applyPermissions() {
  if (!currentAccount) return;
  const admin=currentAccount.role==='admin';
  document.body.dataset.sourceAccess = hasSourceAccess() ? 'unlocked' : 'locked';
  document.body.dataset.sourceConfig = hasSourceConfig() ? 'true' : 'false';
  $('#searchSourceHelp').textContent = hasSourceAccess() ? '公告详情以原站信息为准' : '当前显示采购摘要，完整标题与原文按条解锁';
  for (const id of ['collectButton','settingsCollect','provincialCollect','stopCollect','scheduleEnabled','scheduleContinuous','scheduleInterval','schedulePages','scheduleMaxSources','scheduleMaxPages']) {
    const node=$('#'+id); if (!node) continue;
    if (id.startsWith('schedule')) node.disabled = !admin || scheduleManagedByProfile(); else if (!admin) node.disabled = true;
  }
  for (const selector of ['#scheduleForm button','#sourceImportForm button','#memberForm button']) {
    $$(selector).forEach(node => { if (selector === '#scheduleForm button') node.disabled = !admin || scheduleManagedByProfile(); else if (!admin) node.disabled = true; });
  }
  for (const selector of ['#channelForm button','#channelForm input','#channelForm select','#templateRefresh','[data-template]','[data-channel]']) {
    $$(selector).forEach(node => { if (!hasSourceConfig()) node.disabled=true; });
  }
  $$('[data-source-toggle],[data-source-collect]').forEach(node => { if (!hasSourceConfig()) node.disabled=true; });
  if (currentAccount.role==='viewer' || state.meta?.library_read_only) {
    $$('#leadForm input,#leadForm select,#leadForm button,#noteForm input,#noteForm textarea,#noteForm button').forEach(node => node.disabled=true);
  }
}
async function loadAccounts() {
  if (currentAccount?.role!=='admin') return;
  const data=await api('/api/admin/users');
  $('#userList').innerHTML = data.items.map(u => {
    const admin = u.role === 'admin';
    const role = {admin:'管理员', operator:'来源运营', member:'成员', viewer:'只读'}[u.role];
    const access = admin ? '管理员可查看原文' : u.role === 'operator' ? '可管理自己的来源，原文按条解锁' : '按公告解锁';
    return `<div class="account-row"><span>${esc(u.username)} · ${esc(role)} · ${u.active?'启用':'停用'}</span>
      <div class="account-controls"><span class="account-access">${access}</span>
      <button class="button" data-user-id="${esc(u.id)}" data-user-role="${esc(u.role)}" data-user-active="${!!u.active}">${u.active?'停用':'启用'}</button></div></div>`;
  }).join('');
  if (state.meta?.library_read_only) return;
  try {
    const health=await api('/api/admin/health');
    $('#adminHealth').textContent=`磁盘剩余 ${(health.disk_free_bytes/1024**3).toFixed(1)} GB · 运行期间服务错误 ${health.requests.errors} 次 · 连续采集 ${health.schedule.enabled&&health.schedule.continuous?'开启':'未开启'} · 稳定性观察 ${health.observation?.observed_hours||0}/72 小时（${health.observation?.status==='passed'?'通过':health.observation?.status==='attention'?'需处理':health.observation?.status==='pending'?'待开始':'观察中'}）`;
  } catch (error) {
    $('#adminHealth').textContent = '健康信息读取失败：' + (error.message || '请稍后重试');
  }
}
$('#userForm').addEventListener('submit',e=>{e.preventDefault();const form=e.currentTarget;busy($('button',form),async()=>{await api('/api/admin/users','POST',Object.fromEntries(new FormData(form)));form.reset();await loadAccounts();toast('账号已创建，请通过可信渠道交付初始密码');});});
$('#userList').addEventListener('click',e=>{const b=e.target.closest('[data-user-id]');if(b)busy(b,async()=>{await api('/api/admin/users/'+b.dataset.userId,'PATCH',{active:b.dataset.userActive!=='true',role:b.dataset.userRole});await loadAccounts();});});
const auditActionLabels = {login:'登录', login_failed:'登录失败', logout:'退出登录', password_changed:'修改密码', notice_requested:'提交公告解锁申请', notice_approved:'确认收款并解锁公告', notice_revoked:'收回公告原文权限', permission_denied:'权限不足被拒绝', collection_ops_run:'触发贵州采集', collection_alert_ack:'确认采集告警', collection_alert_resolve:'解决采集告警', collection_cooldown_cleared:'清除来源冷却', collection_profile_updated:'修改贵州 Profile'};
let auditLoading = false;
function auditActionLabel(action) {
  if (auditActionLabels[action]) return auditActionLabels[action];
  return ['GET','POST','PUT','PATCH','DELETE'].includes(action) ? '接口请求 ' + action : (action || '未知操作');
}
async function loadAudit() {
  const button = $('#auditButton'), box = $('#auditList');
  if (!box) return;
  if (currentAccount?.role !== 'admin') { box.replaceChildren(); return; }
  if (auditLoading) return;
  auditLoading = true;
  if (button) { button.disabled = true; button.setAttribute('aria-expanded', 'true'); }
  box.innerHTML = '<div class="loading" role="status">正在读取最近操作…</div>';
  try {
    const data = await api('/api/admin/audit?limit=100');
    const items = Array.isArray(data?.items) ? data.items : [];
    if (currentAccount?.role !== 'admin') { box.replaceChildren(); return; }
    box.innerHTML = items.length
      ? `<div class="table-wrap audit-table"><table class="lead-table"><thead><tr><th>时间（本地）</th><th>账号</th><th>操作</th><th>对象</th><th>状态</th></tr></thead><tbody>${items.map(item => `<tr><td>${esc(item.at ? prettyTime(new Date(Number(item.at) * 1000)) : '—')}</td><td>${esc(item.username || '系统/未知账号')}</td><td>${esc(auditActionLabel(item.action))}<small>${esc(item.action || '')}</small></td><td class="audit-target">${esc(item.target || '—')}</td><td>${esc(item.status ?? '—')}</td></tr>`).join('')}</tbody></table></div><small class="muted">显示最近 ${items.length} 条操作记录（最多 100 条）。</small>`
      : '<div class="notice">暂无操作记录。</div>';
  } catch (error) {
    box.innerHTML = `<div class="error-box" role="alert">最近操作读取失败：${esc(error.message || '请稍后重试')} <button type="button" class="text-button" data-audit-retry>重试</button></div>`;
  } finally {
    auditLoading = false;
    if (button?.isConnected) button.disabled = false;
  }
}
$('#auditButton')?.addEventListener('click', loadAudit);
$('#auditList')?.addEventListener('click', event => { if (event.target.closest('[data-audit-retry]')) loadAudit(); });
const requestStates = {pending:'待核款', approved:'已开通', revoked:'已收回'};
const requestPageSize = 20;
let requestOffset = 0, requestListSequence = 0;
async function loadRequests() {
  if (currentAccount?.role !== 'admin') return;
  const sequence = ++requestListSequence;
  const status = $('#requestFilter').value;
  const params = new URLSearchParams({status, limit:requestPageSize, offset:requestOffset});
  try {
    const {items, total} = await api('/api/admin/source-requests?' + params);
    if (sequence !== requestListSequence) return;
    if (!items.length && requestOffset > 0) {
      requestOffset = Math.max(0, requestOffset - requestPageSize);
      return loadRequests();
    }
    $('#sourceRequests').innerHTML = items.map(row => {
      const next = status === 'pending' ? 'approved' : 'revoked';
      const label = status === 'pending' ? '确认收款并解锁本条' : '收回本条权限';
      const action = status === 'revoked' ? '' : `<button type="button" class="button" data-request-id="${esc(row.id)}" data-request-status="${next}">${label}</button>`;
      return `<div class="account-row"><div class="request-info"><strong>${esc(row.title)}</strong>
        <small>${esc(row.username)} · 申请号 ${esc(row.id)}</small></div>${action}</div>`;
    }).join('') || `<p class="muted">暂无${requestStates[status]}的申请。</p>`;
    $('#requestPager').hidden = total <= requestPageSize;
    $('#requestPage').textContent = `共 ${total} 条 · 第 ${Math.floor(requestOffset / requestPageSize) + 1} 页`;
    $('#prevRequests').disabled = !requestOffset;
    $('#nextRequests').disabled = requestOffset + requestPageSize >= total;
  } catch (error) {
    if (sequence === requestListSequence) {
      $('#sourceRequests').textContent = error.message;
      $('#requestPager').hidden = true;
    }
  }
}
$('#requestFilter').addEventListener('change', () => { requestOffset = 0; loadRequests(); });
$('#refreshRequests').addEventListener('click', e => busy(e.currentTarget, loadRequests));
$('#prevRequests').addEventListener('click', () => { requestOffset = Math.max(0, requestOffset - requestPageSize); loadRequests(); });
$('#nextRequests').addEventListener('click', () => { requestOffset += requestPageSize; loadRequests(); });
$('#sourceRequests').addEventListener('click', e => {
  const button = e.target.closest('[data-request-id]');
  if (!button) return;
  const id = button.dataset.requestId, status = button.dataset.requestStatus;
  const question = status === 'approved' ? `确认已核实申请 ${id} 的收款，并为这个账号解锁本条公告？` : `收回申请 ${id} 的本条公告原文权限？`;
  if (!window.confirm(question)) return;
  busy(button, async () => {
    await api('/api/admin/source-requests/' + encodeURIComponent(id), 'PUT', {status});
    await loadRequests();
    toast(status === 'approved' ? '已为该账号解锁本条公告' : '本条公告原文权限已收回');
  });
});

const requestReferences = new Map();
let sourceRequestSequence = 0;
function renderSourceRequest(project) {
  const status = project.source_access_status || (sourceLocked(project) ? 'locked' : 'approved');
  const reference = project.source_request_id || requestReferences.get(project.id);
  const description = {
    locked:'提交申请后，请联系创建账号的管理员办理付款。核款通过后即可查看这条公告的完整标题、来源和原文。',
    pending:`申请已提交。请用账号「${currentAccount.username}」和管理员核对付款。`,
    approved:'本条公告原文已开通。',
    revoked:'管理员已收回本条公告的原文权限。需要再次查看时，可重新申请。'
  };
  $('#unlockProjectTitle').textContent = project.title;
  $('#unlockInstructions').textContent = description[status];
  $('#unlockStatus').textContent = status === 'pending' && reference ? `申请号　${reference}` : '';
  $('#requestSourceAccess').hidden = status !== 'locked' && status !== 'revoked';
  $('#requestSourceAccess').textContent = status === 'revoked' ? '重新申请本条原文' : '提交本条解锁申请';
  $('#refreshSourceAccess').hidden = status !== 'pending';
  const link = $('#unlockedOriginal');
  link.removeAttribute('href');
  const url = status === 'approved' && safeURL(project.url);
  link.hidden = !url;
  if (url) link.href = url;
  if (status === 'approved' && !url) $('#unlockStatus').textContent = '这条公告尚未收录原文链接。';
}
async function checkSourceRequest() {
  const dialog = $('#sourceAccessDialog');
  const sequence = ++sourceRequestSequence;
  try {
    const id = dialog.dataset.project;
    const project = await api('/api/projects/' + encodeURIComponent(id));
    if (!dialog.open || sequence !== sourceRequestSequence) return;
    if (project.source_access_status === 'pending' && !project.source_request_id) {
      const claim = await api('/api/auth/source-requests/' + encodeURIComponent(id));
      if (claim?.id) requestReferences.set(id, claim.id);
    }
    if (!dialog.open || sequence !== sourceRequestSequence) return;
    renderSourceRequest(project);
    return project;
  } catch (error) {
    if (dialog.open && sequence === sourceRequestSequence) {
      $('#unlockStatus').textContent = error.message;
      $('#refreshSourceAccess').hidden = false;
    }
  }
}
function openSourceRequest(id) {
  const dialog = $('#sourceAccessDialog');
  dialog.dataset.project = id;
  $('#unlockProjectTitle').textContent = '';
  $('#unlockInstructions').textContent = '';
  $('#unlockStatus').textContent = '正在查询开通状态…';
  $('#unlockedOriginal').removeAttribute('href');
  for (const selector of ['#unlockedOriginal','#requestSourceAccess','#refreshSourceAccess']) $(selector).hidden = true;
  dialog.showModal();
  checkSourceRequest();
}
$('#closeSourceAccess').addEventListener('click', () => $('#sourceAccessDialog').close());
$('#requestSourceAccess').addEventListener('click', e => busy(e.currentTarget, async () => {
  const dialog = $('#sourceAccessDialog');
  const project = dialog.dataset.project;
  try {
    const result = await api('/api/auth/source-requests', 'POST', {project_id:project});
    requestReferences.set(project, result.id);
    if (dialog.open && dialog.dataset.project === project) await checkSourceRequest();
  } catch (error) {
    if (dialog.open && dialog.dataset.project === project) $('#unlockStatus').textContent = error.message;
  }
}));
$('#refreshSourceAccess').addEventListener('click', e => busy(e.currentTarget, async () => {
  const project = await checkSourceRequest();
  if (project && !sourceLocked(project)) await refreshMeta();
}));
for (const button of $$('#accountButton, [data-account-open]')) button.addEventListener('click',()=>{const dialog=$('#accountDialog'); if (!dialog.open) { clearDialogStatus(dialog); dialog.showModal(); }});
$('#closeAccount').addEventListener('click',()=>$('#accountDialog').close());
for (const button of $$('#logoutButton, [data-logout]')) button.addEventListener('click',e=>busy(e.currentTarget,async()=>{await api('/api/auth/logout','POST',{});location.replace('/login');}));
$('#passwordForm').addEventListener('submit',e=>{e.preventDefault();const form=e.currentTarget;busy($('button',form),async()=>{await api('/api/auth/password','POST',Object.fromEntries(new FormData(form)));form.reset();location.replace('/login');});});
for (const id of ['sourceKind','sourceProvince','sourceHealth','sourceChannel']) $('#'+id).addEventListener('change', () => { sourceLimit=50; renderSources(); });
$('#sourceSector').addEventListener('change', () => { sourceLimit=50; updateSourceOptions(); renderSources(); state.offset=0; search(); });
$('#sourceQuery').addEventListener('input', () => { sourceLimit=50; renderSources(); });
$('#moreSources').addEventListener('click', () => { sourceLimit+=50; renderSources(); });
$('#scheduleForm').addEventListener('input', () => { scheduleDirty = true; });
$('#scheduleForm').addEventListener('submit', e => { e.preventDefault(); busy($('button',e.currentTarget), async () => {
  if (scheduleManagedByProfile()) throw new Error('自动采集当前由「贵州采集监控」Profile 管理，请到贵州采集监控页调整');
  const body = {enabled:$('#scheduleEnabled').checked,continuous:$('#scheduleContinuous').checked,interval_minutes:Number($('#scheduleInterval').value),pages_per_source:Number($('#schedulePages').value),
    max_sources_per_round:Number($('#scheduleMaxSources')?.value)||200,max_pages_per_round:Number($('#scheduleMaxPages')?.value)||600};
  await api('/api/schedule','PUT',body); scheduleDirty=false; await refreshMeta(); toast('自动更新计划已保存，重启后继续生效');
}); });
$('#sourceList').addEventListener('click', e => {
  const toggle = e.target.closest('[data-source-toggle]'), collect = e.target.closest('[data-source-collect]');
  const manageTarget = toggle || collect;
  if (manageTarget) {
    const sourceId = toggle ? toggle.dataset.sourceToggle : collect.dataset.sourceCollect;
    const source = (state.meta?.source_configs || []).find(item => item.id === sourceId);
    if (!hasSourceConfig() || !source || !canManageSource(source)) { toast('只能管理自己添加的来源', true); return; }
    if (toggle) busy(toggle,async () => { await api('/api/sources/'+toggle.dataset.sourceToggle,'PATCH',{enabled:toggle.dataset.enabled !== 'true'}); await refreshMeta(); toast('来源设置已保存'); });
    if (collect) busy(collect,async () => { await api('/api/sources/'+collect.dataset.sourceCollect+'/collect?'+collectionParams(true),'POST'); await refreshMeta(); toast('已开始单独采集'); });
  }
});
$('#provincialCollect').addEventListener('click', async e => {
  const button = e.currentTarget;
  await busy(button, async () => { await api('/api/collect/provincial?'+collectionParams(true),'POST',{source_ids:filteredSources().map(s => s.id)}); await refreshMeta(); toast('已开始省站直采，未完成的补采页会继续推进'); });
  renderSources();
});
$('#templateRefresh')?.addEventListener('click', e => busy(e.currentTarget, () => openChannelPanel(true)));
$('#templateList')?.addEventListener('click', e => {
  const button = e.target.closest('[data-template]');
  if (!button) return;
  busy(button, async () => {
    const created = await api('/api/templates/' + encodeURIComponent(button.dataset.template) + '/instantiate', 'POST', {});
    toast(`已从模板创建来源：${created.source.name}，请为它填写栏目并试采`);
    catalogueLoadedAt = 0;
    await refreshMeta();
    await loadChannelSources(created.source.id);
    if ($('#channelSource').value === created.source.id) {
      setChannelStatus(`已选中新建来源「${created.source.name}」，请确认栏目规则并试采。`);
    }
  });
});
$('#sourceForm')?.addEventListener('submit', e => {
  e.preventDefault();
  const form = e.currentTarget;
  busy($('button[type=submit]', form), async () => {
    const body = {name: channelField('#sourceName'), url: channelField('#sourceUrl'),
                  province: channelField('#sourceNewProvince') || '全国', kind: $('#sourceNewKind').value};
    if (!body.name || !body.url) throw new Error('请填写来源名称和网站首页');
    const created = await api('/api/sources', 'POST', body);
    $('#sourceFormStatus').textContent = `已创建来源「${created.name}」，请为它添加栏目并试采。`;
    form.reset();
    $('#sourceNewProvince').value = '全国';
    catalogueLoadedAt = 0;
    await refreshMeta();
    await loadChannelSources(created.id);
    if ($('#channelSource').value === created.id) {
      setChannelStatus(`已选中新建来源「${created.name}」，请填写栏目并保存后试采。`);
    }
  });
});
$('#channelSource')?.addEventListener('change', e => {
  const sourceId = e.currentTarget.value;
  activeChannel = null;
  channelDirty = false;
  resetChannelForm();
  clearChannelTrial();
  setChannelStatus('');
  setChannelPublishEnabled(false);
  const box = $('#channelResult');
  if (box) { box.replaceChildren(); delete box.dataset.channels; }
  loadChannels(sourceId);
});
for (const type of ['input', 'change']) {
  $('#channelForm')?.addEventListener(type, event => {
    if (event.target?.id === 'channelSource') return;
    if (event.target?.id === 'channelMode') syncChannelNextField();
    markChannelDirty();
  });
}
$('#channelResult')?.addEventListener('click', e => {
  const rollback = e.target.closest('[data-channel-rollback]');
  if (rollback) {
    busy(rollback, async () => {
      const restored = await api('/api/channels/' + encodeURIComponent(rollback.dataset.channelRollback) + '/rollback', 'POST', {});
      await loadChannels(restored.source_id);
      if ($('#channelSource').value !== restored.source_id) return;
      activeChannel = restored;
      channelDirty = false;
      fillChannelForm(restored);
      clearChannelTrial();
      setChannelPublishEnabled(false);
      setChannelStatus(`已回滚到上一版（v${restored.version}），状态为草稿；请重新试采后再发布。`);
      toast('已回滚到上一版，需重新试采后发布');
    });
    return;
  }
  const button = e.target.closest('[data-channel]');
  if (!button) return;
  const channels = JSON.parse($('#channelResult').dataset.channels || '[]');
  const channel = channels.find(item => item.id === button.dataset.channel);
  if (!channel) return;
  activeChannel = channel;
  fillChannelForm(channel);
  clearChannelTrial();
  setChannelPublishEnabled(false);
  setChannelStatus(`已载入「${channel.label}」的规则，修改后保存会回到草稿状态。`);
});
$('#channelForm')?.addEventListener('submit', e => {
  e.preventDefault();
  busy($('button[type=submit]', e.currentTarget), async () => {
    const sourceId = $('#channelSource').value;
    if (!sourceId) throw new Error('请先选择来源');
    const label = channelField('#channelLabel');
    if (!label) throw new Error('请填写栏目名称');
    const config = channelConfigFromForm();
    let saved;
    if (activeChannel && activeChannel.source_id === sourceId) {
      saved = await api('/api/channels/' + encodeURIComponent(activeChannel.id), 'PATCH', {label, config, version: activeChannel.version});
    } else {
      const url = channelField('#channelUrl');
      if (!url) throw new Error('请填写列表页地址');
      saved = await api('/api/sources/' + encodeURIComponent(sourceId) + '/channels', 'POST', {url, label, config});
    }
    if ($('#channelSource').value !== sourceId) return;
    activeChannel = saved;
    channelDirty = false;
    await loadChannels(sourceId);
    if ($('#channelSource').value !== sourceId) return;
    activeChannel = saved;
    channelDirty = false;
    clearChannelTrial();
    setChannelPublishEnabled(false);
    setChannelStatus('栏目已保存为草稿，请先试采确认能读到带日期的公告。');
    toast('栏目已保存为草稿');
  });
});
$('#channelProbe')?.addEventListener('click', e => busy(e.currentTarget, async () => {
  const url = channelField('#channelUrl');
  if (!url) throw new Error('请填写列表页地址');
  const report = await api('/api/channels/probe', 'POST',
                            {url, render: $('#channelRender').value !== 'never'});
  renderProbeReport(report);
}));
$('#channelDryRun')?.addEventListener('click', e => {
  if (channelDirty || !activeChannel) {
    const message = channelDirty ? '有未保存修改，请先保存再试采' : '请先保存栏目，再试采';
    setChannelStatus(message);
    toast(message, true);
    return;
  }
  busy(e.currentTarget, async () => {
    const sourceId = $('#channelSource').value;
    if (!activeChannel || activeChannel.source_id !== sourceId) throw new Error('请先保存当前来源的栏目，再试采');
    const report = await api('/api/channels/' + encodeURIComponent(activeChannel.id) + '/dry-run', 'POST', {});
    if (channelDirty || $('#channelSource').value !== sourceId) return;
    renderChannelResult(report);
    setChannelPublishEnabled(!!report.dated);
    setChannelStatus(report.dated
      ? `试采读到 ${report.dated} 条带发布日期的公告，可以发布。`
      : '试采没有读到带发布日期的公告，请调整选择器后再试。');
  });
});
$('#channelPublish')?.addEventListener('click', e => {
  if (channelDirty || !activeChannel) {
    const message = channelDirty ? '有未保存修改，请先保存并试采后再发布' : '请先保存并试采栏目';
    setChannelStatus(message);
    toast(message, true);
    return;
  }
  busy(e.currentTarget, async () => {
    const sourceId = $('#channelSource').value;
    if (!activeChannel || activeChannel.source_id !== sourceId) throw new Error('请先选择当前来源的栏目');
    const published = await api('/api/channels/' + encodeURIComponent(activeChannel.id) + '/publish', 'POST', {});
    setChannelPublishEnabled(false);
    if ($('#channelSource').value !== sourceId) return;
    setChannelStatus('栏目已发布，将参与自动采集。');
    activeChannel = published;
    channelDirty = false;
    await loadChannels(published.source_id);
    if ($('#channelSource').value === published.source_id) { activeChannel = published; channelDirty = false; }
    await refreshMeta();
    toast('栏目已发布，将参与自动采集');
  });
});

$('#sourceImportForm').addEventListener('submit', event => {
  event.preventDefault();
  const form = event.currentTarget;
  busy($('button[type=submit]', form), async () => {
    const file = $('#sourceImportFile').files[0];
    if (file && file.size > 2000000) throw new Error('CSV 文件不能超过 2 MB，请分批导入');
    const csv = file ? await file.text() : $('#sourceImportCSV').value;
    if (!csv.trim()) throw new Error('请选择 CSV 文件或粘贴来源 CSV');
    const result = await api('/api/sources/import', 'POST', {csv});
    $('#sourceImportStatus').textContent = `新增 ${result.added} 个来源，跳过 ${result.duplicates} 个重复地址；共 ${result.total} 个频道。新增来源尚待采集验证。`;
    form.reset();
    await refreshMeta();
    toast(`已导入 ${result.added} 个来源，可点击“开始采集”验证`);
  });
});
