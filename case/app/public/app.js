// 学生活动页外壳：活动列表、身份切换、活动详情与组织者配置入口。
// 页面只放容器，报名按钮与名单由报名模块的 registration.js 挂载。
const params = new URLSearchParams(location.search);
const state = {
  role: params.get('role') === 'organizer' ? 'organizer' : 'student',
  userId: params.get('id') || (params.get('role') === 'organizer' ? 'T1001' : '2026001'),
  activities: [],
  selectedId: params.get('activity') || '',
  detail: null,
  quotaVersion: null,
};

const elements = {
  activities: document.querySelector('#activities'),
  detail: document.querySelector('#detail'),
  userInput: document.querySelector('#user-id'),
  roleSelect: document.querySelector('#role-select'),
  identityForm: document.querySelector('#identity-form'),
  createWrap: document.querySelector('#create-wrap'),
  createForm: document.querySelector('#create-form'),
  quotaBadge: document.querySelector('#quota-version'),
  quotaFooter: document.querySelector('#quota-footer'),
  toast: document.querySelector('#toast'),
};

let toastTimer;

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value ?? '');
  const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][date.getDay()];
  const part = number => String(number).padStart(2, '0');
  return `${part(date.getMonth() + 1)}/${part(date.getDate())} ${week} ${part(date.getHours())}:${part(date.getMinutes())}`;
}

function quotaText(quota) {
  if (!quota) return '未配置';
  const capacity = quota.capacity === undefined ? '' : ` / ${quota.capacity}`;
  return `剩余 ${quota.remaining}${capacity}`;
}

function headers(options = {}) {
  return {
    accept: 'application/json',
    'x-user-id': state.userId,
    'x-user-role': state.role,
    ...(options.body ? {'content-type': 'application/json'} : {}),
    ...(options.headers ?? {}),
  };
}

async function api(path, options = {}) {
  const response = await fetch(path, {...options, headers: headers(options)});
  const type = response.headers.get('content-type') ?? '';
  const payload = type.includes('json') ? await response.json() : await response.text();
  if (!response.ok) {
    throw new Error(payload?.error?.message ?? `请求失败（HTTP ${response.status}）`);
  }
  return payload;
}

function showToast(message, kind = 'info') {
  elements.toast.textContent = message;
  elements.toast.className = `toast toast-${kind}`;
  elements.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { elements.toast.hidden = true; }, 4200);
}

function syncUrl() {
  const next = new URLSearchParams(location.search);
  next.set('role', state.role);
  next.set('id', state.userId);
  if (state.selectedId) next.set('activity', state.selectedId);
  history.replaceState(null, '', `${location.pathname}?${next.toString()}`);
}

function renderIdentity() {
  elements.roleSelect.value = state.role;
  elements.userInput.value = state.userId;
  elements.createWrap.hidden = state.role !== 'organizer';
}

function renderList() {
  elements.activities.replaceChildren();
  if (!state.activities.length) {
    elements.activities.innerHTML = '<p class="hint">暂时没有活动。</p>';
    return;
  }
  for (const activity of state.activities) {
    const quota = activity.quota ?? {};
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'activity-card' + (activity.id === state.selectedId ? ' is-active' : '');
    button.dataset.id = activity.id;
    button.innerHTML = `
      <span class="activity-title">${escapeHtml(activity.title)}</span>
      <span class="activity-meta">${escapeHtml(formatTime(activity.startAt))}</span>
      <span class="quota-badge ${quota.remaining === 0 ? 'is-full' : 'is-open'}">${escapeHtml(quotaText(quota))}</span>`;
    button.addEventListener('click', () => { void selectActivity(activity.id); });
    elements.activities.append(button);
  }
}

function renderDetail() {
  const activity = state.detail;
  if (!activity) {
    elements.detail.innerHTML = '<p class="hint">正在载入活动…</p>';
    return;
  }
  const quota = activity.quota ?? {};
  const version = quota.version === undefined ? '' : `名额契约 v${quota.version}`;
  elements.detail.innerHTML = `
    <article class="detail-card">
      <header class="detail-head">
        <div>
          <p class="eyebrow">活动编号 ${escapeHtml(activity.id)}</p>
          <h2>${escapeHtml(activity.title)}</h2>
        </div>
        <span class="quota-pill ${quota.remaining === 0 ? 'is-full' : ''}">${escapeHtml(quotaText(quota))}</span>
      </header>
      <dl class="facts">
        <div><dt>开始时间</dt><dd>${escapeHtml(formatTime(activity.startAt))}</dd></div>
        <div><dt>名额总量</dt><dd>${escapeHtml(String(activity.capacity))} 人</dd></div>
        <div><dt>组织者</dt><dd>${escapeHtml(activity.organizerId)}</dd></div>
        <div><dt>剩余名额</dt><dd>${escapeHtml(String(quota.remaining))} 人</dd></div>
      </dl>
      ${version ? `<p class="contract-note">${escapeHtml(version)} · readQuota 返回 ${escapeHtml(
        Object.keys(quota).join(' / '))}</p>` : ''}
      <div id="registration-slot" class="registration-slot"></div>
    </article>`;
  document.dispatchEvent(new CustomEvent('campus-detail', {detail: {activity, user: {id: state.userId, role: state.role}}}));
}

async function selectActivity(id) {
  state.selectedId = id;
  syncUrl();
  renderList();
  await loadDetail();
}

async function loadDetail() {
  if (!state.selectedId) {
    state.detail = null;
    renderDetail();
    return;
  }
  try {
    state.detail = await api(`/api/activities/${encodeURIComponent(state.selectedId)}`);
  } catch (error) {
    state.detail = null;
    elements.detail.innerHTML = `<p class="error">${escapeHtml(error.message)}</p>`;
    return;
  }
  renderDetail();
}

async function load() {
  try {
    const payload = await api('/api/activities');
    state.activities = payload.activities ?? [];
    state.quotaVersion = payload.quotaVersion ?? null;
    elements.quotaBadge.hidden = !state.quotaVersion;
    elements.quotaBadge.textContent = state.quotaVersion ? `名额契约 v${state.quotaVersion}` : '';
    elements.quotaFooter.textContent = state.quotaVersion ? `名额契约 v${state.quotaVersion}` : '名额契约 v1';
    if (!state.activities.some(activity => activity.id === state.selectedId)) {
      state.selectedId = state.activities[0]?.id ?? '';
      syncUrl();
    }
    renderList();
    await loadDetail();
  } catch (error) {
    elements.activities.innerHTML = `<p class="error">${escapeHtml(error.message)}</p>`;
    elements.detail.innerHTML = '';
  }
}

elements.identityForm.addEventListener('submit', event => {
  event.preventDefault();
  state.role = elements.roleSelect.value === 'organizer' ? 'organizer' : 'student';
  state.userId = elements.userInput.value.trim() || (state.role === 'organizer' ? 'T1001' : '2026001');
  syncUrl();
  renderIdentity();
  void load();
});

elements.roleSelect.addEventListener('change', () => {
  elements.userInput.value = elements.roleSelect.value === 'organizer' ? 'T1001' : '2026001';
});

elements.createForm.addEventListener('submit', async event => {
  event.preventDefault();
  const data = new FormData(elements.createForm);
  const capacity = Number(data.get('capacity'));
  const rawStartAt = String(data.get('startAt') ?? '');
  const startAt = rawStartAt ? new Date(rawStartAt).toISOString() : '';
  try {
    const created = await api('/api/activities', {
      method: 'POST',
      body: JSON.stringify({title: data.get('title'), capacity, startAt}),
    });
    elements.createForm.reset();
    showToast(`已创建活动 ${created.id}，名额 ${created.capacity} 人。`, 'ok');
    state.selectedId = created.id;
    await load();
  } catch (error) {
    showToast(error.message, 'error');
  }
});

window.CampusApp = {
  state,
  api,
  load,
  selectActivity,
  showToast,
  escapeHtml,
  formatTime,
  quotaText,
};

renderIdentity();
void load().finally(() => {
  document.dispatchEvent(new CustomEvent('campus-ready', {detail: window.CampusApp}));
});
