// 报名管理 · 报名交互与名单页
// 学生：提交报名；组织者：查看名单、导出 CSV。所有请求都带当前校园身份请求头。
function init(app) {
  const slotOf = () => document.querySelector('#registration-slot');
  const {state, api, showToast, formatTime, quotaText, load} = app;

  function render() {
    const slot = slotOf();
    if (!slot || !state.detail) return;
    const activity = state.detail;
    const user = {id: state.userId, role: state.role};
    slot.replaceChildren();
    if (user.role === 'student') renderStudent(slot, activity, user);
    else renderOrganizer(slot, activity, user);
  }

  function renderStudent(slot, activity, user) {
    const card = document.createElement('section');
    card.className = 'registration-card';
    const quota = activity.quota ?? {};
    const available = quota.remaining > 0;
    card.innerHTML = `
      <div class="registration-head">
        <h3>报名</h3>
        <span class="identity-chip">学生 ${app.escapeHtml(user.id)}</span>
      </div>
      <p class="hint">${app.escapeHtml(quotaText(quota))}${quota.version ? ` · 名额契约 v${quota.version}` : ''}</p>
      <div class="registration-actions">
        <button type="button" class="btn btn-solid" ${available ? '' : 'disabled'}>${available ? '提交报名' : '名额已满'}</button>
        <span class="inline-message" role="status"></span>
      </div>`;
    slot.append(card);
    const button = card.querySelector('button');
    const message = card.querySelector('.inline-message');
    const last = app.state.lastRegistration;
    if (last && last.activityId === activity.id) {
      message.textContent = last.text;
      message.classList.add(last.ok ? 'is-ok' : 'is-warn');
    }
    button?.addEventListener('click', async () => {
      button.disabled = true;
      message.textContent = '正在占用名额…';
      message.className = 'inline-message';
      try {
        const outcome = await api(`/api/activities/${encodeURIComponent(activity.id)}/registrations`, {
          method: 'POST',
          body: JSON.stringify({studentId: user.id}),
        });
        const nextQuota = outcome.activity?.quota ?? {};
        message.textContent = outcome.result === 'reserved'
          ? `报名成功，${quotaText(nextQuota)}${nextQuota.version ? ` · 契约 v${nextQuota.version}` : ''}`
          : outcome.result === 'duplicate'
            ? '你已报过该活动，本次未重复写入记录。'
            : '名额已满，本次未新增记录。';
        message.classList.add(outcome.result === 'reserved' ? 'is-ok' : 'is-warn');
        app.state.lastRegistration = {activityId: activity.id, text: message.textContent, ok: outcome.result === 'reserved'};
        showToast(message.textContent, outcome.result === 'reserved' ? 'ok' : 'warn');
        await load();
      } catch (error) {
        message.textContent = error.message;
        message.classList.add('is-error');
        showToast(error.message, 'error');
        button.disabled = !available;
      }
    });
  }

  function renderOrganizer(slot, activity, user) {
    const card = document.createElement('section');
    card.className = 'registration-card';
    const quota = activity.quota ?? {};
    card.innerHTML = `
      <div class="registration-head">
        <h3>报名名单</h3>
        <span class="identity-chip">组织者 ${app.escapeHtml(user.id)}</span>
      </div>
      <p class="hint">${app.escapeHtml(quotaText(quota))}${quota.version ? ` · 名额契约 v${quota.version}` : ''}</p>`;
    slot.append(card);

    if (user.id !== activity.organizerId) {
      const hint = document.createElement('p');
      hint.className = 'inline-message is-warn';
      hint.textContent = `该活动由 ${activity.organizerId} 组织；名单接口会拒绝当前身份。`;
      const probe = document.createElement('button');
      probe.type = 'button';
      probe.className = 'btn';
      probe.textContent = '尝试读取名单（应被拒绝）';
      probe.addEventListener('click', async () => {
        try {
          await api(`/api/activities/${encodeURIComponent(activity.id)}/registrations`);
          hint.textContent = '意外成功：请检查组织者鉴权。';
          hint.className = 'inline-message is-error';
        } catch (error) {
          hint.textContent = `已拒绝：${error.message}`;
          hint.className = 'inline-message is-warn';
        }
      });
      card.append(hint, probe);
      return;
    }

    const body = document.createElement('div');
    body.className = 'roster-body';
    body.innerHTML = '<p class="hint">正在读取名单…</p>';
    card.append(body);

    void (async () => {
      try {
        const payload = await api(`/api/activities/${encodeURIComponent(activity.id)}/registrations`);
        const rows = payload.rows ?? [];
        const table = rows.length
          ? `<table class="roster"><thead><tr><th>学号</th><th>报名时间</th></tr></thead><tbody>${
            rows.map(row => `<tr><td>${app.escapeHtml(row.studentId)}</td><td>${app.escapeHtml(formatTime(row.registeredAt))}</td></tr>`).join('')
          }</tbody></table>`
          : '<p class="hint">还没有报名记录。</p>';
        body.innerHTML = `<div class="roster-toolbar"><span>共 ${rows.length} 条记录</span>
          <button type="button" class="btn" data-export>导出 CSV</button></div>${table}`;
        body.querySelector('[data-export]').addEventListener('click', async () => {
          try {
            const response = await fetch(`/api/activities/${encodeURIComponent(activity.id)}/registrations.csv`, {
              headers: {'x-user-id': user.id, 'x-user-role': user.role},
            });
            if (!response.ok) {
              const payload = await response.json().catch(() => ({}));
              throw new Error(payload?.error?.message ?? `导出失败（HTTP ${response.status}）`);
            }
            const blob = await response.blob();
            const link = document.createElement('a');
            link.href = URL.createObjectURL(blob);
            link.download = `${activity.id}-registrations.csv`;
            document.body.append(link);
            link.click();
            link.remove();
            URL.revokeObjectURL(link.href);
            showToast(`已导出 ${rows.length} 条报名记录。`, 'ok');
          } catch (error) {
            showToast(error.message, 'error');
          }
        });
      } catch (error) {
        body.innerHTML = `<p class="inline-message is-error">${app.escapeHtml(error.message)}</p>`;
      }
    })();
  }

  document.addEventListener('campus-detail', render);
  render();
}

const app = window.CampusApp;
if (app) init(app);
else document.addEventListener('campus-ready', event => init(event.detail), {once: true});
