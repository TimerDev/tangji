/* ==========================================================================
   糖迹 · 血糖手记 —— 前端逻辑（无依赖，原生 JS）
   ========================================================================== */
(() => {
  'use strict';

  /* ------------------------------------------------------------------ utils */

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad2 = (n) => String(n).padStart(2, '0');
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  const fmtG = (v) => (Math.round(Number(v) * 10) / 10).toFixed(1);

  const ymd = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const todayStr = () => ymd(new Date());
  const parseYmd = (s) => { const [y, m, d] = String(s).split('-').map(Number); return new Date(y, m - 1, d); };
  const addDays = (s, n) => { const d = parseYmd(s); d.setDate(d.getDate() + n); return ymd(d); };
  const daysBetween = (from, to) => Math.round((parseYmd(to) - parseYmd(from)) / 86400000);
  const nowTimeStr = () => { const d = new Date(); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
  const nowLocalStamp = () => { const d = new Date(); return `${ymd(d)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
  const shortDateCN = (s) => { const d = parseYmd(s); return `${d.getMonth() + 1}月${d.getDate()}日`; };

  const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  const WEEKDAYS_EN = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
  const WEEK_SHORT = '日一二三四五六';

  /* ---------------------------------------------------------------- constants */

  const SLOTS = [
    { key: 'fasting', name: '空腹', short: '空', hint: '起床后 · 早餐前', color: '#1c5b48', target: 'fasting', meal: false, icon: 'i-today' },
    { key: 'breakfast', name: '早餐后', short: '早', hint: '早餐后 2 小时', color: '#9a6a1c', target: 'post', meal: true, icon: 'i-cup' },
    { key: 'lunch', name: '午餐后', short: '午', hint: '午餐后 2 小时', color: '#ac5430', target: 'post', meal: true, icon: 'i-bowl' },
    { key: 'dinner', name: '晚餐后', short: '晚', hint: '晚餐后 2 小时', color: '#445688', target: 'post', meal: true, icon: 'i-moon' },
  ];
  const SLOT_BY_KEY = Object.fromEntries(SLOTS.map((s) => [s.key, s]));
  const SLOT_ORDER = Object.fromEntries(SLOTS.map((s, i) => [s.key, i]));
  const STATUS_TEXT = { good: '达标', high: '偏高', low: '偏低' };
  const DEFAULT_SETTINGS = { fastingMin: 3.9, fastingMax: 6.1, postMin: 4.4, postMax: 7.8 };
  const CACHE_KEY = 'tangji.cache.v1';

  /* -------------------------------------------------------------------- state */

  const state = {
    me: { authenticated: false, needsSetup: false, passwordManaged: false },
    records: [],
    settings: { ...DEFAULT_SETTINGS },
    view: 'today',
    selectedDate: '',
    today: '',
    trendDays: 7,
    trendMode: 'daily',
    historyFilter: 'all',
    offline: false,
    deferredInstall: null,
  };

  let sheetCtx = null;
  let confirmResolve = null;
  let chartModel = null;
  let toastTimer = 0;
  let lastFocus = null;

  /* -------------------------------------------------------------- data helpers */

  function normalizeRecord(r) {
    if (!r || typeof r !== 'object' || !SLOT_BY_KEY[r.slot]) return null;
    const g = Number(r.glucose);
    if (!isFinite(g) || g < 0.5 || g > 40) return null;
    if (typeof r.measuredAt !== 'string' || r.measuredAt.length < 16) return null;
    const measuredAt = r.measuredAt.slice(0, 16);
    return {
      id: String(r.id || ''),
      date: measuredAt.slice(0, 10),
      slot: r.slot,
      glucose: Math.round(g * 10) / 10,
      measuredAt,
      meal: String(r.meal || ''),
      note: String(r.note || ''),
      updatedAt: r.updatedAt || '',
    };
  }

  function normalizeSettings(s) {
    const out = { ...DEFAULT_SETTINGS };
    if (s && typeof s === 'object') {
      for (const k of Object.keys(out)) {
        const v = Number(s[k]);
        if (isFinite(v)) out[k] = v;
      }
    }
    return out;
  }

  function applyData(data) {
    const list = (data && Array.isArray(data.records)) ? data.records : [];
    state.records = list.map(normalizeRecord).filter(Boolean);
    state.settings = normalizeSettings(data && data.settings);
  }

  function readCache() {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return false;
      const c = JSON.parse(raw);
      if (!c || !Array.isArray(c.records)) return false;
      state.records = c.records.map(normalizeRecord).filter(Boolean);
      state.settings = normalizeSettings(c.settings);
      state.me.authenticated = true;
      return true;
    } catch (e) { return false; }
  }

  function writeCache() {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({ records: state.records, settings: state.settings, savedAt: Date.now() }));
    } catch (e) { /* 存储空间不足时忽略 */ }
  }

  function rangeFor(slotKey) {
    const s = state.settings;
    return SLOT_BY_KEY[slotKey].target === 'fasting'
      ? [Number(s.fastingMin), Number(s.fastingMax)]
      : [Number(s.postMin), Number(s.postMax)];
  }

  function statusOf(v, slotKey) {
    const [lo, hi] = rangeFor(slotKey);
    if (v < lo - 1e-9) return 'low';
    if (v > hi + 1e-9) return 'high';
    return 'good';
  }

  function recordFor(date, slotKey) {
    return state.records.find((r) => r.date === date && r.slot === slotKey) || null;
  }

  function recentMeals(slotKey, excludeId) {
    const seen = new Set();
    const out = [];
    const list = state.records
      .filter((r) => r.slot === slotKey && r.meal && r.id !== excludeId)
      .sort((a, b) => b.measuredAt.localeCompare(a.measuredAt));
    for (const r of list) {
      const m = r.meal.trim();
      if (!m || seen.has(m)) continue;
      seen.add(m);
      out.push(m);
      if (out.length >= 3) break;
    }
    return out;
  }

  /* ---------------------------------------------------------------------- api */

  async function api(path, opts = {}) {
    const { method = 'GET', body, skip401 = false } = opts;
    let res;
    try {
      res = await fetch(path, {
        method,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      throw Object.assign(new Error('network'), { network: true });
    }
    let data = null;
    try { data = await res.json(); } catch (e) { /* 非 JSON 响应 */ }
    if (res.status === 401 && !skip401) {
      onUnauthorized(data);
      throw Object.assign(new Error((data && data.error) || '登录已过期'), { status: 401, handled: true });
    }
    if (!res.ok) {
      throw Object.assign(new Error((data && data.error) || `请求失败（${res.status}）`), { status: res.status, data });
    }
    return data;
  }

  function onUnauthorized(data) {
    if (confirmResolve) confirmResolve(false);
    closeSheet(true);
    state.me.authenticated = false;
    if (data && typeof data.needsSetup === 'boolean') state.me.needsSetup = data.needsSetup;
    $('#app').hidden = true;
    renderAuth(state.me.needsSetup ? 'setup' : 'login', '登录已过期，请重新输入访问密码。');
  }

  /* --------------------------------------------------------------------- auth */

  function brandMark(extraClass = '') {
    return `<span class="mark ${extraClass}" aria-hidden="true"><svg viewBox="0 0 40 40">
      <rect width="40" height="40" rx="11" fill="#F4EEE0"/>
      <path d="M9 27.5C14.5 27.5 16 22 21 22S27 16 31.5 13" fill="none" stroke="#1C5B48" stroke-width="2.3" stroke-linecap="round"/>
      <circle cx="9" cy="27.5" r="3" fill="#1C5B48"/><circle cx="16.2" cy="24.2" r="3" fill="#1C5B48"/>
      <circle cx="23.6" cy="19.6" r="3" fill="#1C5B48"/><circle cx="31" cy="13.6" r="3.5" fill="#C0882B"/>
      <circle cx="31" cy="13.6" r="6.2" fill="none" stroke="#C0882B" stroke-opacity=".4" stroke-width="1.2"/>
    </svg></span>`;
  }

  function renderAuth(mode, note) {
    state.authMode = mode;
    const setup = mode === 'setup';
    const auth = $('#auth');
    auth.hidden = false;
    $('#app').hidden = true;
    auth.dataset.mode = mode;
    auth.innerHTML = `
      <div class="auth-card">
        <div class="brand auth-brand">${brandMark()}<div><b>糖迹</b><small>GLUCOSE JOURNAL</small></div></div>
        <p class="auth-kicker">每天四个数字，连成一条线</p>
        <h1>${setup ? '第一次使用，先设一个访问密码' : '输入访问密码'}</h1>
        <p class="lede">${setup ? '密码只保存在你自己的服务器上。之后在这台手机或其他设备上输入它，就能查看和记录。' : '这是只属于你的血糖手记。输入访问密码后，查看记录或写下新的一次。'}</p>
        <form id="authForm" novalidate autocomplete="off">
          <div class="field">
            <label for="auth-pw">${setup ? '设置访问密码' : '访问密码'}</label>
            <input class="input" id="auth-pw" type="password" autocomplete="${setup ? 'new-password' : 'current-password'}" placeholder="${setup ? '至少 6 位' : ''}" required>
          </div>
          ${setup ? `<div class="field"><label for="auth-pw2">再输入一次</label><input class="input" id="auth-pw2" type="password" autocomplete="new-password" placeholder="确认密码" required></div>
          <p class="hint">至少 6 位。可以用一句只有你记得的话，或让密码管理器生成。</p>` : ''}
          <p class="form-err" id="authErr" role="alert"></p>
          <button class="btn primary block" type="submit" id="authBtn">${setup ? '设置并进入' : '进入糖迹'}</button>
        </form>
        <p class="auth-foot">${note ? esc(note) : '数据存放在你的服务器里，不会上传到其他地方。'}</p>
      </div>`;
    $('#authForm').addEventListener('submit', handleAuthSubmit);
    setTimeout(() => { const el = $('#auth-pw'); if (el) el.focus({ preventScroll: true }); }, 40);
  }

  async function handleAuthSubmit(e) {
    e.preventDefault();
    const auth = $('#auth');
    const mode = auth.dataset.mode;
    const pwEl = $('#auth-pw');
    const pw = pwEl.value;
    const pw2El = $('#auth-pw2');
    const pw2 = pw2El ? pw2El.value : pw;
    const errEl = $('#authErr');
    hideErr(errEl);
    if (!pw) { showErr(errEl, '请输入密码'); pwEl.focus(); return; }
    if (mode === 'setup') {
      if (pw.length < 6) { showErr(errEl, '密码至少 6 位'); pwEl.focus(); return; }
      if (pw !== pw2) { showErr(errEl, '两次输入的密码不一致'); if (pw2El) pw2El.focus(); return; }
    }
    const btn = $('#authBtn');
    const oldLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = '请稍候…';
    try {
      if (mode === 'setup') await api('/api/setup', { method: 'POST', body: { password: pw }, skip401: true });
      else await api('/api/login', { method: 'POST', body: { password: pw }, skip401: true });
      state.me.authenticated = true;
      state.me.needsSetup = false;
      auth.hidden = true;
      auth.innerHTML = '';
      await loadDataAndEnter();
    } catch (err) {
      btn.disabled = false;
      btn.textContent = oldLabel;
      if (err.status === 409 && mode === 'login') {
        renderAuth('setup', '服务器还没有设置访问密码，请先设置一个。');
        return;
      }
      showErr(errEl, err.network ? '连不上服务器，请检查网络后再试。' : (err.message || '操作失败，请重试'));
    }
  }

  async function loadDataAndEnter() {
    state.today = todayStr();
    if (!state.selectedDate) state.selectedDate = state.today;
    try {
      const data = await api('/api/data');
      applyData(data);
      writeCache();
      enterApp(false);
    } catch (err) {
      if (err.handled) return;
      if (err.network && readCache()) { enterApp(true); return; }
      renderAuth(state.me.needsSetup ? 'setup' : 'login', '登录成功，但读取数据失败：' + (err.message || '请稍后重试'));
    }
  }

  function enterApp(offline) {
    state.me.authenticated = true;
    state.today = todayStr();
    if (!state.selectedDate || state.selectedDate > state.today) state.selectedDate = state.today;
    $('#auth').hidden = true;
    $('#app').hidden = false;
    setOffline(!!offline);
    renderAll();
    switchView(state.view || 'today');
  }

  function setOffline(on) {
    state.offline = !!on;
    const bar = $('#offlineBar');
    if (bar) bar.hidden = !on;
    $$('.conn').forEach((el) => {
      el.classList.toggle('offline', !!on);
      const s = el.querySelector('span');
      if (s) s.textContent = on ? '离线 · 显示缓存' : '已连接服务器';
    });
  }

  async function refreshData() {
    try {
      const data = await api('/api/data');
      applyData(data);
      writeCache();
      setOffline(false);
      renderAll();
      toast('已重新连接');
    } catch (err) {
      if (err.handled) return;
      setOffline(true);
      toast('仍无法连接服务器');
    }
  }

  /* -------------------------------------------------------------------- toast */

  function toast(msg) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
  }

  function showErr(el, msg) { if (!el) return; el.textContent = msg; el.classList.add('show'); }
  function hideErr(el) { if (!el) return; el.textContent = ''; el.classList.remove('show'); }

  /* ------------------------------------------------------------- render: today */

  function summaryLine(recs, avg, isToday) {
    const n = recs.length;
    if (!n) return isToday ? '从起床后的空腹血糖开始记录今天。' : '这一天还没有记录，点击下方时点即可补录。';
    const word = isToday ? '今日' : '当日';
    if (n === 4 && isToday) return `今天 4 次都记完了 · 今日均值 <b>${avg.toFixed(1)}</b> mmol/L`;
    return `已记录 <b>${n}</b> / 4 次 · ${word}均值 <b>${avg.toFixed(1)}</b> mmol/L`;
  }

  function stationHTML(slot, rec) {
    const ico = `<svg aria-hidden="true"><use href="#${slot.icon}"/></svg>`;
    if (!rec) {
      return `<button type="button" class="station" data-slot="${slot.key}" style="--c:${slot.color}">
        <span class="node">${ico}</span>
        <span class="st-card">
          <span class="st-head">
            <span class="st-name">${slot.name}<small>${slot.hint}</small></span>
            <span class="add-cta">＋ 记录</span>
          </span>
        </span>
      </button>`;
    }
    const st = statusOf(rec.glucose, slot.key);
    const [lo, hi] = rangeFor(slot.key);
    const time = rec.measuredAt.slice(11, 16);
    return `<button type="button" class="station logged" data-slot="${slot.key}" style="--c:${slot.color}" aria-label="修改 ${slot.name} ${fmtG(rec.glucose)}">
      <span class="node">${ico}</span>
      <span class="st-card">
        <span class="st-head">
          <span class="st-name">${slot.name}<small>${slot.hint}</small></span>
          <span class="st-when">${time} 测</span>
        </span>
        <span class="st-body">
          <span class="reading"><b>${fmtG(rec.glucose)}</b><i>mmol/L</i></span>
          <span class="st-tags"><span class="chip ${st}">${STATUS_TEXT[st]}</span><small>目标 ${lo}–${hi}</small></span>
        </span>
        ${rec.meal ? `<span class="st-meal"><em>吃了</em>${esc(rec.meal)}</span>` : ''}
        ${rec.note ? `<span class="st-note">${esc(rec.note)}</span>` : ''}
      </span>
    </button>`;
  }

  function renderToday() {
    const root = $('#view-today');
    const today = todayStr();
    state.today = today;
    if (!state.selectedDate || state.selectedDate > today) state.selectedDate = today;
    const d = state.selectedDate;
    const isToday = d === today;
    const date = parseYmd(d);
    const recs = state.records.filter((r) => r.date === d);
    const bySlot = {};
    recs.forEach((r) => { bySlot[r.slot] = r; });
    const avg = mean(recs.map((r) => r.glucose));
    const inRange = recs.filter((r) => statusOf(r.glucose, r.slot) === 'good').length;
    const diff = daysBetween(d, today);
    const rel = isToday ? '今天' : (diff === 1 ? '昨天' : (diff > 1 ? `${diff} 天前` : ''));
    const eyebrow = `${WEEKDAYS_EN[date.getDay()]} · ${date.getFullYear()}.${pad2(date.getMonth() + 1)}.${pad2(date.getDate())}`;
    const ticks = SLOTS.map((s) => {
      const r = bySlot[s.key];
      return `<span class="tick ${r ? 'filled' : ''}" style="--c:${s.color}"><i>${s.short}</i><b>${r ? fmtG(r.glucose) : '–'}</b></span>`;
    }).join('');
    const stations = SLOTS.map((s) => stationHTML(s, bySlot[s.key])).join('');
    const monthLabel = `${date.getMonth() + 1}月${date.getDate()}日 · ${WEEKDAYS[date.getDay()]}`;

    root.innerHTML = `
      <div class="plate">
        <div class="plate-top">
          <p class="eyebrow">${eyebrow}</p>
          <div class="plate-nav" role="group" aria-label="切换日期">
            ${!isToday ? '<button type="button" class="today-jump" data-day="today">回到今天</button>' : ''}
            <button type="button" data-day="-1" aria-label="前一天"><svg><use href="#i-left"/></svg></button>
            <button type="button" data-day="1" aria-label="后一天" ${d < today ? '' : 'disabled'}><svg><use href="#i-right"/></svg></button>
          </div>
        </div>
        <div class="plate-row">
          <span class="plate-day" aria-hidden="true">${pad2(date.getDate())}</span>
          <div class="plate-meta">
            ${rel ? `<span class="plate-rel${isToday ? '' : ' past'}">${rel}</span>` : ''}
            <h1>${monthLabel}</h1>
            <p class="plate-line">${summaryLine(recs, avg, isToday)}</p>
          </div>
        </div>
      </div>
      <div class="today-strip" aria-label="当日概览">
        <div class="ticks">${ticks}</div>
        <div class="strip-stats">
          <div class="stat-strip"><b>${avg == null ? '–' : avg.toFixed(1)}</b><span>${isToday ? '今日均值' : '当日均值'} · mmol/L</span></div>
          <div class="stat-strip"><b>${recs.length ? `${inRange}/${recs.length}` : '–'}</b><span>在目标范围内</span></div>
        </div>
      </div>
      <div class="spine" aria-label="当天的四次记录">${stations}</div>`;
  }

  /* ----------------------------------------------------------- render: history */

  function recRowHTML(r) {
    const slot = SLOT_BY_KEY[r.slot];
    const st = statusOf(r.glucose, r.slot);
    const time = r.measuredAt.slice(11, 16);
    return `<button type="button" class="rec" data-edit="${esc(r.id)}" style="--c:${slot.color}" aria-label="修改 ${shortDateCN(r.date)} ${slot.name} ${fmtG(r.glucose)}">
      <span class="rec-dot" aria-hidden="true"></span>
      <span class="rec-main">
        <span class="rec-top"><span class="rec-name">${slot.name}</span><span class="rec-time">${time}</span></span>
        ${r.meal ? `<span class="rec-meal">${esc(r.meal)}</span>` : ''}
        ${r.note ? `<span class="rec-note">${esc(r.note)}</span>` : ''}
      </span>
      <span class="rec-side">
        <span class="rec-val">${fmtG(r.glucose)}</span>
        <span class="chip ${st}">${STATUS_TEXT[st]}</span>
      </span>
    </button>`;
  }

  function renderHistory() {
    const root = $('#view-history');
    const today = todayStr();
    const all = state.records;
    const filter = state.historyFilter;
    const list = all.filter((r) => (filter === 'all' ? true : (filter === 'fasting' ? r.slot === 'fasting' : r.slot !== 'fasting')));
    const seg = [['all', '全部'], ['fasting', '空腹'], ['post', '餐后']]
      .map(([k, label]) => `<button type="button" data-filter="${k}" class="${filter === k ? 'on' : ''}" aria-pressed="${filter === k}">${label}</button>`).join('');

    let body = '';
    if (!list.length) {
      body = `<div class="empty">
        <span class="empty-icon"><svg><use href="#i-log"/></svg></span>
        <b>${all.length ? '这个筛选下还没有记录' : '还没有任何记录'}</b>
        <p>${all.length ? '换一个筛选看看，或回到今日继续记录。' : '从今天起床的空腹血糖开始。每天四次，慢慢连成一条线。'}</p>
        ${all.length ? '' : '<button type="button" class="btn soft small" data-goto="today">去记录第一条</button>'}
      </div>`;
    } else {
      const groups = new Map();
      for (const r of list) {
        if (!groups.has(r.date)) groups.set(r.date, []);
        groups.get(r.date).push(r);
      }
      const dates = Array.from(groups.keys()).sort().reverse();
      body = dates.map((dt) => {
        const rs = groups.get(dt).slice().sort((a, b) => SLOT_ORDER[a.slot] - SLOT_ORDER[b.slot] || a.measuredAt.localeCompare(b.measuredAt));
        const d = parseYmd(dt);
        const diff = daysBetween(dt, today);
        const rel = diff === 0 ? '今天' : (diff === 1 ? '昨天' : '');
        const avg = mean(rs.map((r) => r.glucose));
        return `<section class="day-group">
          <header class="day-head">
            <div class="dh-left">
              <span class="dh-date">${d.getMonth() + 1}月${d.getDate()}日</span>
              <span class="dh-wd">周${WEEK_SHORT[d.getDay()]}</span>
              ${rel ? `<span class="dh-rel${diff === 0 ? '' : ' past'}">${rel}</span>` : ''}
            </div>
            <span class="dh-stat">${rs.length} 次 · 均值 <b>${avg.toFixed(1)}</b></span>
          </header>
          ${rs.map(recRowHTML).join('')}
        </section>`;
      }).join('');
    }

    root.innerHTML = `
      <div class="view-head">
        <div>
          <p class="eyebrow">LOGBOOK</p>
          <h2 class="view-title">全部记录</h2>
          <p class="view-sub">${all.length ? `共 ${all.length} 条记录，点任意一条可以修改或删除。` : '记录会按日期排在这里。'}</p>
        </div>
        <div class="seg" role="group" aria-label="筛选时点">${seg}</div>
      </div>
      ${body}`;
  }

  /* ------------------------------------------------------------ render: trends */

  function renderTrends() {
    const root = $('#view-trends');
    const today = todayStr();
    state.today = today;
    const days = state.trendDays;
    const start = addDays(today, -(days - 1));
    const recs = state.records.filter((r) => r.date >= start && r.date <= today);
    const avgAll = mean(recs.map((r) => r.glucose));
    const fast = recs.filter((r) => r.slot === 'fasting');
    const post = recs.filter((r) => r.slot !== 'fasting');
    const avgF = mean(fast.map((r) => r.glucose));
    const avgP = mean(post.map((r) => r.glucose));
    const good = recs.filter((r) => statusOf(r.glucose, r.slot) === 'good').length;
    const rate = recs.length ? Math.round((good / recs.length) * 100) : null;
    const dayCount = new Set(recs.map((r) => r.date)).size;

    const modes = [{ key: 'daily', name: '每日均值' }, ...SLOTS.map((s) => ({ key: s.key, name: s.name }))];
    if (!modes.some((m) => m.key === state.trendMode)) state.trendMode = 'daily';

    const statTile = (k, v, unit, meta) => `<div class="stat"><span class="k">${k}</span><div class="v">${v == null ? '–' : v}${v != null && unit ? `<small>${unit}</small>` : ''}</div><span class="m">${meta}</span></div>`;
    const daysSeg = [7, 14, 30].map((n) => `<button type="button" data-days="${n}" class="${days === n ? 'on' : ''}" aria-pressed="${days === n}">${n} 天</button>`).join('');
    const modeBtns = modes.map((m) => `<button type="button" data-mode="${m.key}" class="${state.trendMode === m.key ? 'on' : ''}" aria-pressed="${state.trendMode === m.key}">${m.name}</button>`).join('');

    const slotStats = SLOTS.map((s) => {
      const vals = recs.filter((r) => r.slot === s.key).map((r) => r.glucose);
      return { slot: s, n: vals.length, avg: mean(vals) };
    });
    const maxAvg = Math.max(0, ...slotStats.filter((x) => x.avg != null).map((x) => x.avg));
    const domain = Math.max(12, Math.ceil(maxAvg + 1));
    const bars = slotStats.map(({ slot, n, avg }) => {
      const [lo, hi] = rangeFor(slot.key);
      const bandL = clamp((lo / domain) * 100, 0, 100);
      const bandW = clamp(((hi - lo) / domain) * 100, 0, 100 - bandL);
      return `<div class="slotbar" style="--c:${slot.color}">
        <div class="sb-top">
          <span class="dot" aria-hidden="true"></span>
          <span class="sb-name">${slot.name}</span>
          <span class="sb-n">${n} 次</span>
          <span class="sb-val">${avg == null ? '–' : avg.toFixed(1)}${avg != null ? '<small>mmol/L</small>' : ''}</span>
        </div>
        <div class="sb-track" role="img" aria-label="${slot.name}平均 ${avg == null ? '暂无数据' : avg.toFixed(1) + '，目标 ' + lo + ' 到 ' + hi}">
          <div class="sb-band" style="left:${bandL}%;width:${bandW}%"></div>
          ${avg != null ? `<div class="sb-fill" style="width:${clamp((avg / domain) * 100, 0.5, 100)}%"></div>` : ''}
        </div>
      </div>`;
    }).join('');

    root.innerHTML = `
      <div class="view-head">
        <div>
          <p class="eyebrow">TRENDS</p>
          <h2 class="view-title">趋势</h2>
          <p class="view-sub">把每天的四个数字放在一起看，波动和规律会自己显出来。</p>
        </div>
        <div class="head-actions">
          <button type="button" class="btn soft small" data-goto-report><svg><use href="#i-report"/></svg>统计报告</button>
          <div class="seg" role="group" aria-label="统计周期">${daysSeg}</div>
        </div>
      </div>
      <p class="trend-meta">已监测 ${dayCount} / ${days} 天 · 共 ${recs.length} 次记录 · 目标范围取自设置</p>
      <div class="stats-band">
        ${statTile('平均血糖', avgAll == null ? null : avgAll.toFixed(1), 'mmol/L', `共 ${recs.length} 次记录`)}
        ${statTile('空腹均值', avgF == null ? null : avgF.toFixed(1), 'mmol/L', `${fast.length} 次空腹记录`)}
        ${statTile('餐后均值', avgP == null ? null : avgP.toFixed(1), 'mmol/L', `${post.length} 次餐后记录`)}
        ${statTile('达标率', rate == null ? null : rate + '%', '', recs.length ? `${good} / ${recs.length} 次在目标内` : '暂无数据')}
      </div>
      <section class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">血糖走势</h3>
            <p class="panel-sub">${state.trendMode === 'daily' ? '每天所有记录的平均值。' : `每天${SLOT_BY_KEY[state.trendMode].name}的那一次，虚线之间是目标范围。`}</p>
          </div>
          <div class="modes" role="group" aria-label="图表指标">${modeBtns}</div>
        </div>
        <div class="chart-box" id="chartBox"></div>
      </section>
      <section class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">各时点平均</h3>
            <p class="panel-sub">同一时点的平均值，和浅色目标带对照。</p>
          </div>
        </div>
        <div class="slotbars">${bars}</div>
        <div class="sb-legend"><span>0</span><span>浅色为目标范围</span><span>${domain}</span></div>
      </section>`;
  }

  function renderChart() {
    const box = $('#chartBox');
    if (!box) return;
    if (box.clientWidth === 0) return; // 视图未显示，稍后再画

    const today = todayStr();
    const days = state.trendDays;
    const start = addDays(today, -(days - 1));
    const mode = state.trendMode;
    const modeName = mode === 'daily' ? '每日均值' : SLOT_BY_KEY[mode].name;
    const dates = [];
    for (let i = 0; i < days; i++) dates.push(addDays(start, i));

    const byDate = new Map();
    for (const r of state.records) {
      if (r.date < start || r.date > today) continue;
      if (!byDate.has(r.date)) byDate.set(r.date, []);
      byDate.get(r.date).push(r);
    }
    const values = dates.map((d) => {
      const rs = byDate.get(d) || [];
      if (mode === 'daily') return rs.length ? mean(rs.map((r) => r.glucose)) : null;
      const r = rs.find((x) => x.slot === mode);
      return r ? r.glucose : null;
    });
    const valid = [];
    values.forEach((v, i) => { if (v != null) valid.push({ i, v }); });

    if (!valid.length) {
      chartModel = null;
      box.innerHTML = '<div class="chart-empty"><b>这段时间还没有记录</b><span>完成一次记录后，这里会画出走势。</span></div>';
      return;
    }

    const W = Math.max(280, Math.round(box.clientWidth));
    const H = W < 520 ? 244 : 300;
    const padL = 36, padR = 12, padT = 20, padB = 28;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const slot = mode === 'daily' ? null : SLOT_BY_KEY[mode];
    const lineColor = slot ? slot.color : '#1c5b48';

    let lo = Math.min(...valid.map((p) => p.v));
    let hi = Math.max(...valid.map((p) => p.v));
    let bandLo = null, bandHi = null;
    if (slot) {
      [bandLo, bandHi] = rangeFor(slot.key);
      lo = Math.min(lo, bandLo);
      hi = Math.max(hi, bandHi);
    }
    const span = hi - lo;
    const padV = Math.max(0.7, span * 0.24);
    let yMin = Math.max(0, Math.floor((lo - padV) * 2) / 2);
    let yMax = Math.ceil((hi + padV) * 2) / 2;
    if (yMax - yMin < 2.5) yMax = yMin + 2.5;
    const tickStep = (yMax - yMin) <= 3.2 ? 0.5 : ((yMax - yMin) <= 7.5 ? 1 : 2);
    const ticks = [];
    for (let t = Math.ceil(yMin / tickStep) * tickStep; t <= yMax + 1e-9; t += tickStep) ticks.push(Math.round(t * 10) / 10);

    const xOf = (i) => padL + (days === 1 ? plotW / 2 : (i / (days - 1)) * plotW);
    const yOf = (v) => padT + ((yMax - v) / (yMax - yMin)) * plotH;
    const xLabel = (d) => { const dt = parseYmd(d); return `${dt.getMonth() + 1}/${dt.getDate()}`; };
    const showX = (i) => (days <= 7 ? true : (days <= 14 ? (i % 2 === 0 || i === days - 1) : (i % 5 === 0 || i === days - 1)));

    const parts = [];
    parts.push(`<defs><linearGradient id="areaGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${lineColor}" stop-opacity=".18"/><stop offset="1" stop-color="${lineColor}" stop-opacity="0"/></linearGradient></defs>`);

    // 网格与 Y 轴刻度
    parts.push(`<text x="2" y="12">mmol/L</text>`);
    for (const t of ticks) {
      const yy = yOf(t);
      parts.push(`<line x1="${padL}" y1="${yy.toFixed(1)}" x2="${W - padR}" y2="${yy.toFixed(1)}" stroke="rgba(17,36,29,.075)" stroke-width="1"/>`);
      parts.push(`<text x="${padL - 7}" y="${(yy + 3.4).toFixed(1)}" text-anchor="end">${t}</text>`);
    }

    // 目标范围带
    if (slot) {
      const top = yOf(bandHi);
      const bottom = yOf(bandLo);
      parts.push(`<rect x="${padL}" y="${top.toFixed(1)}" width="${plotW}" height="${(bottom - top).toFixed(1)}" fill="rgba(34,112,77,.085)"/>`);
      parts.push(`<line x1="${padL}" y1="${top.toFixed(1)}" x2="${W - padR}" y2="${top.toFixed(1)}" stroke="rgba(34,112,77,.42)" stroke-width="1" stroke-dasharray="3 4"/>`);
      parts.push(`<line x1="${padL}" y1="${bottom.toFixed(1)}" x2="${W - padR}" y2="${bottom.toFixed(1)}" stroke="rgba(34,112,77,.42)" stroke-width="1" stroke-dasharray="3 4"/>`);
    }

    // X 轴标签（最后一天右对齐，避免打印时被裁切）
    for (let i = 0; i < days; i++) {
      if (!showX(i)) continue;
      if (i === days - 1 && days > 1) {
        parts.push(`<text x="${(W - padR).toFixed(1)}" y="${H - 8}" text-anchor="end">${xLabel(dates[i])}</text>`);
      } else {
        parts.push(`<text x="${xOf(i).toFixed(1)}" y="${H - 8}" text-anchor="middle">${xLabel(dates[i])}</text>`);
      }
    }

    // 连续段（缺失的日期断开）
    const segments = [];
    let cur = [];
    for (const p of valid) {
      if (cur.length && p.i !== cur[cur.length - 1].i + 1) { segments.push(cur); cur = []; }
      cur.push(p);
    }
    if (cur.length) segments.push(cur);

    const lineD = segments.map((seg) => seg.map((p, k) => `${k ? 'L' : 'M'}${xOf(p.i).toFixed(1)} ${yOf(p.v).toFixed(1)}`).join('')).join('');
    let areaD = '';
    for (const seg of segments) {
      if (seg.length < 2) continue;
      const first = seg[0], last = seg[seg.length - 1];
      areaD += `M${xOf(first.i).toFixed(1)} ${yOf(first.v).toFixed(1)}` + seg.slice(1).map((p) => `L${xOf(p.i).toFixed(1)} ${yOf(p.v).toFixed(1)}`).join('') + `L${xOf(last.i).toFixed(1)} ${(padT + plotH).toFixed(1)}L${xOf(first.i).toFixed(1)} ${(padT + plotH).toFixed(1)}Z`;
    }
    if (areaD) parts.push(`<path d="${areaD}" fill="url(#areaGrad)"/>`);
    if (lineD) parts.push(`<path d="${lineD}" fill="none" stroke="${lineColor}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`);

    const dotR = days > 14 ? 3 : 4;
    for (const p of valid) {
      const cx = xOf(p.i).toFixed(1), cy = yOf(p.v).toFixed(1);
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${dotR}" fill="#fbfcf9" stroke="${lineColor}" stroke-width="2.1"/>`);
    }
    for (const p of valid) {
      parts.push(`<circle cx="${xOf(p.i).toFixed(1)}" cy="${yOf(p.v).toFixed(1)}" r="15" fill="transparent" pointer-events="all" data-hit="${p.i}"/>`);
    }

    const legend = `<div class="chart-legend"><span><i class="lg-dot" style="background:${lineColor}"></i>${modeName}</span>${slot ? `<span><i class="lg-band"></i>目标范围 ${bandLo}–${bandHi} mmol/L</span>` : ''}</div>`;
    const aria = `血糖走势图，${modeName}，最近 ${days} 天，共 ${valid.length} 个数据点`;
    box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${aria}">${parts.join('')}</svg>${legend}<div class="chart-tip" aria-hidden="true"></div>`;

    const byIndex = {};
    for (const p of valid) byIndex[p.i] = { x: xOf(p.i), y: yOf(p.v), v: p.v, date: dates[p.i] };
    chartModel = { byIndex, W, H, xLabel, mode };

    $$('[data-hit]', box).forEach((el) => {
      const idx = Number(el.dataset.hit);
      el.addEventListener('pointerenter', () => showChartTip(idx));
      el.addEventListener('pointerdown', () => showChartTip(idx));
      el.addEventListener('pointerleave', hideChartTip);
    });
  }

  function showChartTip(idx) {
    const box = $('#chartBox');
    const tip = box && $('.chart-tip', box);
    const model = chartModel;
    if (!tip || !model || !model.byIndex[idx]) return;
    const p = model.byIndex[idx];
    const status = model.mode === 'daily' ? '' : `<i> · </i>${STATUS_TEXT[statusOf(p.v, model.mode)]}`;
    tip.innerHTML = `<i>${model.xLabel(p.date)} · ${model.mode === 'daily' ? '每日均值' : SLOT_BY_KEY[model.mode].name}</i><br><b>${p.v.toFixed(1)}</b> mmol/L${status}`;
    const tx = clamp(p.x, 72, model.W - 72);
    tip.classList.toggle('below', p.y < 52);
    tip.style.left = tx + 'px';
    tip.style.top = p.y + 'px';
    tip.style.display = 'block';
  }

  function hideChartTip() {
    const tip = $('#chartBox .chart-tip');
    if (tip) tip.style.display = 'none';
  }

  /* ------------------------------------------------------------ render: report */

  function reportPeriod() {
    const today = todayStr();
    const days = state.trendDays;
    const start = addDays(today, -(days - 1));
    const dates = [];
    for (let i = 0; i < days; i++) dates.push(addDays(start, i));
    const recs = state.records
      .filter((r) => r.date >= start && r.date <= today)
      .sort((a, b) => a.measuredAt.localeCompare(b.measuredAt));
    return { today, days, start, dates, recs };
  }

  function longRangeLabel(start, end) {
    const a = parseYmd(start), b = parseYmd(end);
    if (a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth()) {
      return `${a.getFullYear()}年${a.getMonth() + 1}月${a.getDate()}日 – ${b.getDate()}日`;
    }
    if (a.getFullYear() === b.getFullYear()) {
      return `${a.getFullYear()}年${a.getMonth() + 1}月${a.getDate()}日 – ${b.getMonth() + 1}月${b.getDate()}日`;
    }
    return `${a.getFullYear()}年${a.getMonth() + 1}月${a.getDate()}日 – ${b.getFullYear()}年${b.getMonth() + 1}月${b.getDate()}日`;
  }

  function generatedAtLabel() {
    const d = new Date();
    return `${ymd(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function renderReport() {
    const root = $('#view-report');
    const { today, days, start, dates, recs } = reportPeriod();
    const daysSeg = [7, 14, 30].map((n) => `<button type="button" data-report-days="${n}" class="${days === n ? 'on' : ''}" aria-pressed="${days === n}">${n} 天</button>`).join('');
    const toolbar = `
      <div class="report-toolbar no-print">
        <div class="rt-left">
          <button type="button" class="btn ghost small" data-report-back><svg><use href="#i-left"/></svg>返回趋势</button>
          <span class="rt-title">统计报告</span>
        </div>
        <div class="rt-right">
          <div class="seg" role="group" aria-label="报告周期">${daysSeg}</div>
          ${recs.length ? '<button type="button" class="btn primary small" data-report-print><svg><use href="#i-print"/></svg>打印 / 存为 PDF</button>' : ''}
        </div>
      </div>`;

    if (!recs.length) {
      root.innerHTML = `${toolbar}
        <div class="report-sheet">
          <div class="empty" style="margin-top:0;border:0">
            <span class="empty-icon"><svg><use href="#i-report"/></svg></span>
            <b>这段时间还没有记录</b>
            <p>先在今日或记录页写下至少一条血糖记录，就能生成统计报告。</p>
            <button type="button" class="btn soft small" data-report-empty-go>去记录</button>
          </div>
        </div>`;
      return;
    }

    const vals = recs.map((r) => r.glucose);
    const avgAll = mean(vals);
    const fast = recs.filter((r) => r.slot === 'fasting');
    const post = recs.filter((r) => r.slot !== 'fasting');
    const avgF = mean(fast.map((r) => r.glucose));
    const avgP = mean(post.map((r) => r.glucose));
    const withStatus = recs.map((r) => ({ r, st: statusOf(r.glucose, r.slot) }));
    const goodRecs = withStatus.filter((x) => x.st === 'good');
    const highCount = withStatus.filter((x) => x.st === 'high').length;
    const lowCount = withStatus.filter((x) => x.st === 'low').length;
    const alertRecs = withStatus.filter((x) => x.st !== 'good').map((x) => x.r);
    const rate = Math.round((goodRecs.length / recs.length) * 100);
    const daySet = new Set(recs.map((r) => r.date));
    const sd = vals.length > 1 ? Math.sqrt(vals.reduce((s, v) => s + (v - avgAll) * (v - avgAll), 0) / (vals.length - 1)) : null;
    const maxRec = recs.reduce((a, b) => (b.glucose > a.glucose ? b : a));
    const minRec = recs.reduce((a, b) => (b.glucose < a.glucose ? b : a));
    const generated = generatedAtLabel();
    const rangeLabel = longRangeLabel(start, today);
    const flo = Number(state.settings.fastingMin), fhi = Number(state.settings.fastingMax);
    const plo = Number(state.settings.postMin), phi = Number(state.settings.postMax);

    const lede = `本周期共记录 <b>${recs.length}</b> 次，监测 <b>${daySet.size}</b> / ${days} 天；平均血糖 <b>${avgAll.toFixed(1)}</b> mmol/L，达标率 <b>${rate}%</b>。空腹均值 <b>${avgF == null ? '—' : avgF.toFixed(1)}</b> mmol/L，餐后 2 小时均值 <b>${avgP == null ? '—' : avgP.toFixed(1)}</b> mmol/L。${alertRecs.length ? `偏高 <b>${highCount}</b> 次${lowCount ? `、偏低 <b>${lowCount}</b> 次` : ''}，详见下方「需要留意的记录」。` : '所有记录都在目标范围内。'}`;

    const kpi = (k, v, unit, meta) => `<div class="rp-kpi"><span class="k">${k}</span><div class="v">${v}${unit ? `<small>${unit}</small>` : ''}</div><span class="m">${meta}</span></div>`;
    const kpis = [
      kpi('平均血糖', avgAll.toFixed(1), 'mmol/L', `标准差 ${sd == null ? '—' : sd.toFixed(1)} mmol/L`),
      kpi('空腹均值', avgF == null ? '—' : avgF.toFixed(1), avgF == null ? '' : 'mmol/L', `${fast.length} 次空腹记录`),
      kpi('餐后均值', avgP == null ? '—' : avgP.toFixed(1), avgP == null ? '' : 'mmol/L', `${post.length} 次餐后记录`),
      kpi('达标率', `${rate}%`, '', `${goodRecs.length} / ${recs.length} 次在目标内`),
      kpi('记录次数', String(recs.length), '次', `应记 ${days * 4} 次`),
      kpi('监测天数', String(daySet.size), `/ ${days} 天`, `覆盖 ${Math.round((daySet.size / days) * 100)}%`),
      kpi('最高血糖', fmtG(maxRec.glucose), 'mmol/L', `${shortDateCN(maxRec.date)} · ${SLOT_BY_KEY[maxRec.slot].name}`),
      kpi('最低血糖', fmtG(minRec.glucose), 'mmol/L', `${shortDateCN(minRec.date)} · ${SLOT_BY_KEY[minRec.slot].name}`),
    ].join('');

    const slotRows = SLOTS.map((slot) => {
      const rs = recs.filter((r) => r.slot === slot.key);
      const vs = rs.map((r) => r.glucose);
      const n = rs.length;
      const g = rs.filter((r) => statusOf(r.glucose, slot.key) === 'good').length;
      const [lo, hi] = rangeFor(slot.key);
      return `<tr>
        <td><span class="rp-slot"><i class="rp-dot" style="background:${slot.color}"></i>${slot.name}</span></td>
        <td class="rp-mono">${lo}–${hi}</td>
        <td class="num">${n}</td>
        <td class="num"><b>${n ? mean(vs).toFixed(1) : '<span class="rp-dash">—</span>'}</b></td>
        <td class="num">${n ? fmtG(Math.min(...vs)) : '<span class="rp-dash">—</span>'}</td>
        <td class="num">${n ? fmtG(Math.max(...vs)) : '<span class="rp-dash">—</span>'}</td>
        <td class="num">${n ? `${Math.round((g / n) * 100)}%` : '<span class="rp-dash">—</span>'}</td>
      </tr>`;
    }).join('');

    const byDate = new Map();
    for (const r of recs) {
      if (!byDate.has(r.date)) byDate.set(r.date, {});
      byDate.get(r.date)[r.slot] = r;
    }
    const dayRows = dates.filter((d) => byDate.has(d)).map((d) => {
      const m = byDate.get(d);
      const rs = Object.values(m);
      const g = rs.filter((r) => statusOf(r.glucose, r.slot) === 'good').length;
      const dt = parseYmd(d);
      const cell = (slotKey) => {
        const r = m[slotKey];
        if (!r) return '<td class="num"><span class="rp-dash">—</span></td>';
        const st = statusOf(r.glucose, slotKey);
        return `<td class="num${st === 'high' ? ' rp-val-high' : st === 'low' ? ' rp-val-low' : ''}">${fmtG(r.glucose)}</td>`;
      };
      return `<tr>
        <td class="rp-day">${dt.getMonth() + 1}月${dt.getDate()}日<small>周${WEEK_SHORT[dt.getDay()]}</small></td>
        ${SLOTS.map((s) => cell(s.key)).join('')}
        <td class="num"><b>${mean(rs.map((r) => r.glucose)).toFixed(1)}</b></td>
        <td class="num">${g} / ${rs.length}</td>
      </tr>`;
    }).join('');

    const alertList = alertRecs.slice(0, 20).map((r) => {
      const st = statusOf(r.glucose, r.slot);
      const slot = SLOT_BY_KEY[r.slot];
      return `<div class="rp-alert">
        <span class="ra-date">${shortDateCN(r.date)} ${r.measuredAt.slice(11, 16)}</span>
        <span class="ra-slot"><i class="rp-dot" style="background:${slot.color}"></i>${slot.name}</span>
        <span class="ra-meal">${esc(r.meal || r.note || '—')}</span>
        <span class="ra-val" style="color:${st === 'high' ? 'var(--high)' : 'var(--low)'}">${fmtG(r.glucose)}<small>${STATUS_TEXT[st]}</small></span>
      </div>`;
    }).join('');
    const alertMore = alertRecs.length > 20 ? `<p class="rp-more">共 ${alertRecs.length} 条，此处列出前 20 条。</p>` : '';

    root.innerHTML = `${toolbar}
      <article class="report-sheet" id="reportSheet">
        <header class="rp-head">
          <div>
            <div class="rp-brand">${brandMark()}<div><b>糖迹</b><small>GLUCOSE JOURNAL</small></div></div>
            <h1>血糖统计报告</h1>
          </div>
          <div class="rp-meta">
            <b>${rangeLabel}</b>
            <span>${days} 天 · 生成于 ${generated}</span>
          </div>
        </header>

        <p class="rp-lede">${lede}</p>
        <div class="rp-kpis">${kpis}</div>

        <section class="rp-section">
          <h2><span class="rp-no">01</span>每日平均血糖</h2>
          <div class="chart-box" id="reportChart" style="min-height:200px"></div>
        </section>

        <section class="rp-section">
          <h2><span class="rp-no">02</span>各时点统计</h2>
          <div class="rp-table-wrap">
            <table class="rp-table slot-table">
              <thead><tr><th>时点</th><th>目标范围</th><th class="num">记录</th><th class="num">平均值</th><th class="num">最低</th><th class="num">最高</th><th class="num">达标率</th></tr></thead>
              <tbody>${slotRows}</tbody>
            </table>
          </div>
        </section>

        <section class="rp-section">
          <h2><span class="rp-no">03</span>每日明细</h2>
          <p class="rp-note">单位：mmol/L。标红为偏高、标蓝为偏低；「—」表示当天该时点没有记录。</p>
          <div class="rp-table-wrap">
            <table class="rp-table day-table">
              <thead><tr><th>日期</th><th class="num">空腹</th><th class="num">早餐后</th><th class="num">午餐后</th><th class="num">晚餐后</th><th class="num">日均</th><th class="num">达标</th></tr></thead>
              <tbody>${dayRows}</tbody>
            </table>
          </div>
        </section>

        <section class="rp-section">
          <h2><span class="rp-no">04</span>需要留意的记录</h2>
          ${alertList ? `<div class="rp-alerts">${alertList}</div>${alertMore}` : '<p class="rp-none">本周期没有偏高或偏低的记录，全部在目标范围内。</p>'}
        </section>

        <footer class="rp-foot">
          <p><b>目标范围：</b>空腹 ${flo}–${fhi} mmol/L，餐后 2 小时 ${plo}–${phi} mmol/L（取自设置）。</p>
          <p><b>说明：</b>本报告由「糖迹」根据你的自测记录自动生成，仅供自我管理与就诊参考，不能替代医生的诊断、检查与用药建议。</p>
          <p class="rp-sign">糖迹 · 血糖手记 / GLUCOSE JOURNAL · ${generated}</p>
        </footer>
      </article>`;
  }

  function renderReportChart() {
    const box = $('#reportChart');
    if (!box || box.clientWidth === 0) return;
    const { days, dates, recs } = reportPeriod();
    const byDate = new Map();
    for (const r of recs) {
      if (!byDate.has(r.date)) byDate.set(r.date, []);
      byDate.get(r.date).push(r);
    }
    const values = dates.map((d) => {
      const rs = byDate.get(d);
      return rs && rs.length ? mean(rs.map((r) => r.glucose)) : null;
    });
    const valid = [];
    values.forEach((v, i) => { if (v != null) valid.push({ i, v }); });
    if (!valid.length) { box.innerHTML = ''; return; }

    const W = Math.max(300, Math.round(box.clientWidth));
    const H = W < 520 ? 210 : 250;
    const padL = 34, padR = 12, padT = 20, padB = 26;
    const plotW = W - padL - padR, plotH = H - padT - padB;

    let lo = Math.min(...valid.map((p) => p.v));
    let hi = Math.max(...valid.map((p) => p.v));
    const span = hi - lo;
    const padV = Math.max(0.6, span * 0.3);
    let yMin = Math.max(0, Math.floor((lo - padV) * 2) / 2);
    let yMax = Math.ceil((hi + padV) * 2) / 2;
    if (yMax - yMin < 2.2) yMax = yMin + 2.2;
    const step = (yMax - yMin) <= 3.2 ? 0.5 : ((yMax - yMin) <= 7.5 ? 1 : 2);
    const ticks = [];
    for (let t = Math.ceil(yMin / step) * step; t <= yMax + 1e-9; t += step) ticks.push(Math.round(t * 10) / 10);

    const xOf = (i) => padL + (days === 1 ? plotW / 2 : (i / (days - 1)) * plotW);
    const yOf = (v) => padT + ((yMax - v) / (yMax - yMin)) * plotH;
    const xLabel = (d) => { const dt = parseYmd(d); return `${dt.getMonth() + 1}/${dt.getDate()}`; };
    const showX = (i) => (days <= 7 ? true : (days <= 14 ? (i % 2 === 0 || i === days - 1) : (i % 5 === 0 || i === days - 1)));
    const avg = mean(valid.map((p) => p.v));

    const parts = [];
    parts.push('<defs><linearGradient id="rpArea" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1c5b48" stop-opacity=".15"/><stop offset="1" stop-color="#1c5b48" stop-opacity="0"/></linearGradient></defs>');
    parts.push('<text x="2" y="12">mmol/L</text>');
    for (const t of ticks) {
      const yy = yOf(t);
      parts.push(`<line x1="${padL}" y1="${yy.toFixed(1)}" x2="${W - padR}" y2="${yy.toFixed(1)}" stroke="rgba(17,36,29,.08)" stroke-width="1"/>`);
      parts.push(`<text x="${padL - 6}" y="${(yy + 3.4).toFixed(1)}" text-anchor="end">${t}</text>`);
    }
    const ya = yOf(avg).toFixed(1);
    parts.push(`<line x1="${padL}" y1="${ya}" x2="${W - padR}" y2="${ya}" stroke="rgba(17,36,29,.32)" stroke-width="1" stroke-dasharray="2 4"/>`);
    for (let i = 0; i < days; i++) {
      if (!showX(i)) continue;
      if (i === days - 1 && days > 1) {
        parts.push(`<text x="${(W - padR).toFixed(1)}" y="${H - 8}" text-anchor="end">${xLabel(dates[i])}</text>`);
      } else {
        parts.push(`<text x="${xOf(i).toFixed(1)}" y="${H - 8}" text-anchor="middle">${xLabel(dates[i])}</text>`);
      }
    }

    const segments = [];
    let cur = [];
    for (const p of valid) {
      if (cur.length && p.i !== cur[cur.length - 1].i + 1) { segments.push(cur); cur = []; }
      cur.push(p);
    }
    if (cur.length) segments.push(cur);
    const lineD = segments.map((seg) => seg.map((p, k) => `${k ? 'L' : 'M'}${xOf(p.i).toFixed(1)} ${yOf(p.v).toFixed(1)}`).join('')).join('');
    let areaD = '';
    for (const seg of segments) {
      if (seg.length < 2) continue;
      const first = seg[0], last = seg[seg.length - 1];
      areaD += `M${xOf(first.i).toFixed(1)} ${yOf(first.v).toFixed(1)}` + seg.slice(1).map((p) => `L${xOf(p.i).toFixed(1)} ${yOf(p.v).toFixed(1)}`).join('') + `L${xOf(last.i).toFixed(1)} ${(padT + plotH).toFixed(1)}L${xOf(first.i).toFixed(1)} ${(padT + plotH).toFixed(1)}Z`;
    }
    if (areaD) parts.push(`<path d="${areaD}" fill="url(#rpArea)"/>`);
    if (lineD) parts.push(`<path d="${lineD}" fill="none" stroke="#1c5b48" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`);
    const r = days > 14 ? 3 : 3.8;
    for (const p of valid) {
      parts.push(`<circle cx="${xOf(p.i).toFixed(1)}" cy="${yOf(p.v).toFixed(1)}" r="${r}" fill="#fff" stroke="#1c5b48" stroke-width="2"/>`);
    }

    box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="每日平均血糖趋势图，最近 ${days} 天">${parts.join('')}</svg>
      <div class="chart-legend"><span><i class="lg-dot" style="background:#1c5b48"></i>每日平均血糖</span><span><i class="lg-dash"></i>周期平均 ${avg.toFixed(1)} mmol/L</span></div>`;
  }

  function printReport() {
    const old = document.title;
    document.title = `糖迹-血糖统计报告-${todayStr()}`;
    const restore = () => {
      document.title = old;
      window.removeEventListener('afterprint', restore);
    };
    window.addEventListener('afterprint', restore);
    setTimeout(() => window.print(), 60);
  }

  function onReportClick(e) {
    const d = e.target.closest('[data-report-days]');
    if (d) {
      const n = Number(d.dataset.reportDays);
      if (n !== state.trendDays) {
        state.trendDays = n;
        renderReport();
        requestAnimationFrame(renderReportChart);
      }
      return;
    }
    if (e.target.closest('[data-report-back]')) { switchView('trends'); return; }
    if (e.target.closest('[data-report-empty-go]')) { switchView('today'); return; }
    if (e.target.closest('[data-report-print]')) { printReport(); }
  }

  /* ---------------------------------------------------------- render: settings */

  function renderSettings() {
    const root = $('#view-settings');
    const s = state.settings;
    const managed = !!state.me.passwordManaged;
    const installable = !!state.deferredInstall;
    const secure = window.isSecureContext || location.hostname === 'localhost' || location.hostname === '127.0.0.1';

    root.innerHTML = `
      <div class="view-head">
        <div>
          <p class="eyebrow">SETTINGS</p>
          <h2 class="view-title">设置</h2>
          <p class="view-sub">目标范围、访问密码和数据备份。</p>
        </div>
      </div>

      <form class="panel" id="settingsForm" novalidate>
        <h3>目标范围</h3>
        <p class="desc">记录会按这里的范围标出「偏低」「达标」「偏高」。请以医生给你的控制目标为准；默认值是普通成人的常见参考范围。</p>
        <div class="range-rows">
          <div class="range-row">
            <span class="rr-name">空腹</span>
            <div class="range-box">
              <input class="input" id="set-fmin" type="number" inputmode="decimal" step="0.1" min="0.5" max="30" value="${s.fastingMin}" aria-label="空腹目标下限">
              <span class="sep">—</span>
              <input class="input" id="set-fmax" type="number" inputmode="decimal" step="0.1" min="0.5" max="30" value="${s.fastingMax}" aria-label="空腹目标上限">
            </div>
            <span class="rr-unit">mmol/L</span>
          </div>
          <div class="range-row">
            <span class="rr-name">餐后 2 小时</span>
            <div class="range-box">
              <input class="input" id="set-pmin" type="number" inputmode="decimal" step="0.1" min="0.5" max="30" value="${s.postMin}" aria-label="餐后目标下限">
              <span class="sep">—</span>
              <input class="input" id="set-pmax" type="number" inputmode="decimal" step="0.1" min="0.5" max="30" value="${s.postMax}" aria-label="餐后目标上限">
            </div>
            <span class="rr-unit">mmol/L</span>
          </div>
        </div>
        <p class="form-err" id="setErr" role="alert"></p>
        <div class="btn-row"><button class="btn primary" type="submit">保存目标范围</button></div>
      </form>

      <section class="panel">
        <h3>访问密码</h3>
        ${managed
          ? `<p class="desc">访问密码由服务器的环境变量 <code>APP_PASSWORD</code> 管理。要修改，请在服务器上更新变量后重启容器。</p>`
          : `<p class="desc">至少 6 位。修改后，其他设备需要用新密码重新登录。</p>
            <form id="pwForm" class="stack-form" novalidate>
              <div class="field"><label for="pw-cur">当前密码</label><input class="input" id="pw-cur" type="password" autocomplete="current-password" required></div>
              <div class="field-row">
                <div class="field"><label for="pw-new">新密码</label><input class="input" id="pw-new" type="password" autocomplete="new-password" required></div>
                <div class="field"><label for="pw-new2">确认新密码</label><input class="input" id="pw-new2" type="password" autocomplete="new-password" required></div>
              </div>
              <p class="form-err" id="pwErr" role="alert"></p>
              <div class="btn-row"><button class="btn ghost" type="submit">更新密码</button></div>
            </form>`}
      </section>

      <section class="panel">
        <h3>数据与备份</h3>
        <p class="desc">记录保存在服务器的 SQLite 数据库里（容器内 <code>/data/glucose.db</code>）。建议偶尔导出一份 JSON 备份。</p>
        <div class="data-grid">
          <button class="btn ghost" type="button" data-action="export-csv"><svg><use href="#i-download"/></svg>导出 CSV</button>
          <button class="btn ghost" type="button" data-action="export-json"><svg><use href="#i-download"/></svg>导出 JSON 备份</button>
          <button class="btn ghost" type="button" data-action="import-json"><svg><use href="#i-upload"/></svg>导入 JSON 备份</button>
          <button class="btn ghost" type="button" data-action="demo"><svg><use href="#i-trend"/></svg>载入 14 天示例数据</button>
        </div>
        <div class="danger-zone">
          <div><b>清空全部记录</b><small>删除服务器上的所有血糖和饮食记录，目标范围设置保留。</small></div>
          <button class="btn danger" type="button" data-action="clear-all">清空记录</button>
        </div>
      </section>

      <section class="panel">
        <h3>装到手机主屏幕</h3>
        <p class="desc">装好后会像普通 App 一样从主屏幕打开，没有地址栏，用起来更顺手。</p>
        <div class="btn-row">
          ${installable ? '<button class="btn primary" type="button" data-action="install-app"><svg><use href="#i-install"/></svg>安装到主屏幕</button>' : ''}
        </div>
        <ol class="steps">
          <li><b>iPhone：</b>用 Safari 打开本站，点底部「分享」按钮，选「添加到主屏幕」。</li>
          <li><b>Android：</b>用 Chrome 打开，点右上角菜单，选「安装应用」或「添加到主屏幕」。</li>
          <li><b>电脑：</b>Chrome / Edge 地址栏右侧会出现安装图标，点击即可。</li>
        </ol>
        ${secure ? '' : '<p class="install-note">当前是通过 HTTP 访问的，手机浏览器要到配好 HTTPS 域名后才会提供完整的「安装应用」入口；直接「添加到主屏幕」通常不受影响。</p>'}
      </section>

      <section class="panel about">
        <h3>关于糖迹</h3>
        <p class="desc">单用户血糖手记。每天四次：起床空腹，三餐后 2 小时，同时记下每餐吃了什么。记录只用于自我管理，不能替代医生的诊断和用药建议。</p>
        <button class="btn ghost" type="button" data-action="logout">退出登录</button>
      </section>`;
  }

  /* ------------------------------------------------------------------ settings */

  async function saveSettings() {
    const errEl = $('#setErr');
    hideErr(errEl);
    const fmin = Number($('#set-fmin').value), fmax = Number($('#set-fmax').value);
    const pmin = Number($('#set-pmin').value), pmax = Number($('#set-pmax').value);
    if ([fmin, fmax, pmin, pmax].some((v) => !isFinite(v) || v < 0.5 || v > 30)) { showErr(errEl, '请输入 0.5–30 之间的数值'); return; }
    if (fmin >= fmax) { showErr(errEl, '空腹下限要小于上限'); $('#set-fmin').focus(); return; }
    if (pmin >= pmax) { showErr(errEl, '餐后下限要小于上限'); $('#set-pmin').focus(); return; }
    try {
      const res = await api('/api/settings', { method: 'PUT', body: { fastingMin: fmin, fastingMax: fmax, postMin: pmin, postMax: pmax } });
      state.settings = normalizeSettings(res.settings);
      writeCache();
      toast('目标范围已保存');
      renderAll();
    } catch (err) {
      if (err.handled) return;
      if (err.network) { setOffline(true); showErr(errEl, '连不上服务器，设置没有保存。'); }
      else showErr(errEl, err.message || '保存失败，请重试');
    }
  }

  async function savePassword() {
    const errEl = $('#pwErr');
    hideErr(errEl);
    const current = $('#pw-cur').value, next = $('#pw-new').value, next2 = $('#pw-new2').value;
    if (!current) { showErr(errEl, '请输入当前密码'); $('#pw-cur').focus(); return; }
    if (next.length < 6) { showErr(errEl, '新密码至少 6 位'); $('#pw-new').focus(); return; }
    if (next !== next2) { showErr(errEl, '两次输入的新密码不一致'); $('#pw-new2').focus(); return; }
    try {
      await api('/api/password', { method: 'POST', body: { current, next } });
      toast('访问密码已更新');
      renderSettings();
    } catch (err) {
      if (err.handled) return;
      showErr(errEl, err.network ? '连不上服务器，密码没有修改。' : (err.message || '修改失败，请重试'));
    }
  }

  function downloadText(filename, text, mime) {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function exportCSV() {
    if (!state.records.length) { toast('还没有记录可以导出'); return; }
    const rows = [['日期', '时点', '测量时间', '血糖(mmol/L)', '状态', '餐食', '备注']];
    const sorted = state.records.slice().sort((a, b) => a.measuredAt.localeCompare(b.measuredAt));
    for (const r of sorted) {
      rows.push([r.date, SLOT_BY_KEY[r.slot].name, r.measuredAt.replace('T', ' '), fmtG(r.glucose), STATUS_TEXT[statusOf(r.glucose, r.slot)], r.meal, r.note]);
    }
    const csv = rows.map((row) => row.map((cell) => `"${String(cell == null ? '' : cell).replace(/"/g, '""')}"`).join(',')).join('\r\n');
    downloadText(`糖迹-血糖记录-${todayStr()}.csv`, '\ufeff' + csv, 'text/csv;charset=utf-8');
    toast('CSV 已导出');
  }

  function exportJSON() {
    const payload = {
      app: 'tangji',
      version: 1,
      exportedAt: new Date().toISOString(),
      settings: state.settings,
      records: state.records.slice().sort((a, b) => a.measuredAt.localeCompare(b.measuredAt)).map((r) => ({
        slot: r.slot, glucose: r.glucose, measuredAt: r.measuredAt, meal: r.meal, note: r.note,
      })),
    };
    downloadText(`糖迹-备份-${todayStr()}.json`, JSON.stringify(payload, null, 2), 'application/json');
    toast('JSON 备份已导出');
  }

  function cleanImportRecords(rawList) {
    if (!Array.isArray(rawList)) return [];
    const out = [];
    for (const r of rawList) {
      if (!r || typeof r !== 'object' || !SLOT_BY_KEY[r.slot]) continue;
      const g = Number(r.glucose);
      if (!isFinite(g) || g < 0.5 || g > 40) continue;
      const m = typeof r.measuredAt === 'string' ? r.measuredAt.slice(0, 16) : '';
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(m)) continue;
      out.push({ slot: r.slot, glucose: Math.round(g * 10) / 10, measuredAt: m, meal: String(r.meal || '').slice(0, 360), note: String(r.note || '').slice(0, 600) });
    }
    return out;
  }

  async function onImportFile(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 1024 * 1024) { toast('备份文件太大（超过 1 MB）'); return; }
    let parsed;
    try { parsed = JSON.parse(await file.text()); }
    catch (err) { toast('这不是有效的 JSON 备份文件'); return; }
    const list = cleanImportRecords(Array.isArray(parsed) ? parsed : (parsed && parsed.records));
    if (!list.length) { toast('备份文件里没有可导入的记录'); return; }
    const settings = (!Array.isArray(parsed) && parsed && parsed.settings) ? parsed.settings : null;
    const ok = await confirmDialog({
      title: '导入备份？',
      text: `将用备份里的 ${list.length} 条记录${settings ? '和目标范围设置' : ''}，覆盖当前服务器上的 ${state.records.length} 条记录。`,
      confirmText: '覆盖导入',
      danger: true,
    });
    if (!ok) return;
    try {
      const body = { records: list };
      if (settings) body.settings = settings;
      const res = await api('/api/import', { method: 'POST', body });
      applyData(res);
      writeCache();
      state.selectedDate = todayStr();
      toast(`已导入 ${list.length} 条记录`);
      renderAll();
    } catch (err) {
      if (err.handled) return;
      toast(err.network ? '连不上服务器，导入没有完成' : (err.message || '导入失败'));
    }
  }

  function buildDemoRecords() {
    const today = todayStr();
    const mealsB = ['燕麦粥、水煮蛋、无糖豆浆', '全麦面包、煎蛋、牛奶', '小米粥、茶叶蛋、凉拌黄瓜', '玉米一根、鸡蛋羹、豆浆', '杂粮馒头、水煮蛋、青菜'];
    const mealsL = ['糙米饭、清蒸鱼、炒西兰花', '荞麦面、鸡胸肉、凉拌菠菜', '杂粮饭、番茄炒蛋、青菜豆腐汤', '米饭、白灼虾、蒜蓉生菜', '全麦馒头、牛肉、凉拌木耳'];
    const mealsD = ['杂粮粥、凉拌豆腐、青菜', '清汤面、鸡蛋、黄瓜', '糙米饭、蒸南瓜、炒时蔬', '小米粥、清蒸鲈鱼、凉拌菠菜', '全麦面包、牛奶、番茄'];
    const notes = ['', '', '饭后散步 20 分钟', '', '睡了 7 小时', '', '晚餐吃得有点快'];
    const rnd = (i, seed) => { const x = Math.sin(i * 12.9898 + seed * 78.233) * 43758.5453; return x - Math.floor(x); };
    const pump = (v, lo, hi) => Math.round(clamp(v, lo, hi) * 10) / 10;
    const out = [];
    for (let k = 14; k >= 1; k--) {
      const date = addDays(today, -k);
      const base = Math.sin(k * 0.9) * 0.35 + 0.25;
      const f = 5.25 + base * 0.6 + (k % 6 === 0 ? 0.5 : 0) + rnd(k, 1) * 0.3;
      const b = 6.9 + base + (k % 5 === 0 ? 0.9 : 0) + rnd(k, 2) * 0.5;
      const l = 7.15 + base * 0.8 + (k % 7 === 0 ? 0.8 : 0) + rnd(k, 3) * 0.5;
      const d = 6.55 + base * 0.5 + (k % 8 === 0 ? 0.7 : 0) + rnd(k, 4) * 0.4;
      const rows = [
        ['fasting', 6, 50 + Math.floor(rnd(k, 5) * 10), pump(f, 4.8, 6.8), ''],
        ['breakfast', 9, 5 + Math.floor(rnd(k, 6) * 20), pump(b, 6.2, 9.6), mealsB[k % mealsB.length]],
        ['lunch', 14, 8 + Math.floor(rnd(k, 7) * 22), pump(l, 6.3, 9.8), mealsL[k % mealsL.length]],
        ['dinner', 20, 2 + Math.floor(rnd(k, 8) * 20), pump(d, 6.0, 9.2), mealsD[k % mealsD.length]],
      ];
      for (const [slot, hh, mm, v, meal] of rows) {
        out.push({ slot, glucose: v, measuredAt: `${date}T${pad2(hh)}:${pad2(mm)}`, meal, note: slot === 'fasting' ? '' : notes[(k + hh) % notes.length] });
      }
    }
    return out;
  }

  async function loadDemo() {
    const n = state.records.length;
    const ok = await confirmDialog({
      title: '载入示例数据？',
      text: `会在服务器上写入过去 14 天共 56 条虚构的血糖与饮食记录${n ? `，并覆盖现有的 ${n} 条记录` : ''}（目标范围设置不变）。随时可以清空。`,
      confirmText: '载入示例数据',
    });
    if (!ok) return;
    try {
      const res = await api('/api/import', { method: 'POST', body: { records: buildDemoRecords() } });
      applyData(res);
      writeCache();
      state.selectedDate = todayStr();
      toast('已载入 14 天示例数据');
      renderAll();
    } catch (err) {
      if (err.handled) return;
      toast(err.network ? '连不上服务器，示例数据没有载入' : (err.message || '载入失败'));
    }
  }

  async function clearAll() {
    const n = state.records.length;
    if (!n) { toast('现在没有记录'); return; }
    const ok = await confirmDialog({
      title: '清空全部记录？',
      text: `服务器上的 ${n} 条血糖与饮食记录会被永久删除，目标范围设置保留。建议先导出 JSON 备份。`,
      confirmText: '确认清空',
      danger: true,
    });
    if (!ok) return;
    try {
      await api('/api/records', { method: 'DELETE' });
      state.records = [];
      writeCache();
      toast('已清空全部记录');
      renderAll();
    } catch (err) {
      if (err.handled) return;
      toast(err.network ? '连不上服务器，没有清空' : (err.message || '清空失败'));
    }
  }

  async function logout() {
    try {
      await api('/api/logout', { method: 'POST', body: {}, skip401: true });
    } catch (err) {
      toast(err.network ? '连不上服务器，暂时无法退出' : (err.message || '退出失败'));
      return;
    }
    try { localStorage.removeItem(CACHE_KEY); } catch (e) { /* ignore */ }
    state.records = [];
    state.settings = { ...DEFAULT_SETTINGS };
    state.me.authenticated = false;
    state.selectedDate = '';
    state.view = 'today';
    $('#app').hidden = true;
    closeSheet(true);
    renderAuth('login');
  }

  async function installApp() {
    const prompt = state.deferredInstall;
    if (!prompt) { toast('请按下方步骤手动添加到主屏幕'); return; }
    try { prompt.prompt(); await prompt.userChoice; } catch (e) { /* ignore */ }
    state.deferredInstall = null;
    renderSettings();
  }

  /* -------------------------------------------------------------------- sheets */

  function openSheet(slotKey, opts = {}) {
    const slot = SLOT_BY_KEY[slotKey];
    if (!slot) return;
    const presetDate = opts.date || state.selectedDate || todayStr();
    let existing = opts.record || null;
    if (!existing) existing = recordFor(presetDate, slotKey);
    const initialDate = existing ? existing.date : presetDate;
    const initialTime = existing ? existing.measuredAt.slice(11, 16) : nowTimeStr();
    const isEdit = !!existing;
    const recent = slot.meal ? recentMeals(slotKey, existing ? existing.id : null) : [];
    const today = todayStr();

    const mealField = slot.meal ? `
      <div class="field">
        <label for="f-meal">这一餐吃了什么</label>
        <textarea class="input" id="f-meal" rows="2" maxlength="360" placeholder="例如：燕麦粥、水煮蛋、无糖豆浆">${esc(existing ? existing.meal : '')}</textarea>
        ${recent.length ? `<div class="chips"><span class="chips-label">上次吃的</span>${recent.map((m) => `<button type="button" class="chip-btn" data-meal-chip="${esc(m)}">${esc(m.length > 22 ? m.slice(0, 22) + '…' : m)}</button>`).join('')}</div>` : ''}
      </div>` : '';

    const html = `
      <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheetTitle" style="--c:${slot.color}">
        <div class="sheet-head">
          <div class="sheet-title">
            <span class="dot" aria-hidden="true"></span>
            <div>
              <h2 id="sheetTitle">${isEdit ? '修改' : '记录'} · ${slot.name}</h2>
              <p>${slot.hint}。测量时间默认填入现在，可以改。</p>
            </div>
          </div>
          <button type="button" class="icon-btn" data-close-sheet aria-label="关闭"><svg><use href="#i-close"/></svg></button>
        </div>
        <form id="recordForm" novalidate>
          <div class="field">
            <label for="f-glucose">血糖值 (mmol/L)</label>
            <div class="glucose" id="glucoseBox">
              <button type="button" class="step" data-step="-0.1" aria-label="减少 0.1">−</button>
              <label class="g-mid" for="f-glucose">
                <input id="f-glucose" type="number" inputmode="decimal" step="0.1" min="0.5" max="40" placeholder="0.0" value="${existing ? fmtG(existing.glucose) : ''}" autocomplete="off">
                <span class="g-unit">mmol/L</span>
              </label>
              <button type="button" class="step" data-step="0.1" aria-label="增加 0.1">＋</button>
            </div>
          </div>
          <div class="field">
            <div class="when-head">
              <label for="f-date">测量日期与时间 <span>默认当前时间，可修改</span></label>
              <button type="button" class="link-btn" data-sheet-now>用现在的时间</button>
            </div>
            <div class="field-row">
              <input class="input" id="f-date" type="date" value="${initialDate}" max="${today}" aria-label="测量日期">
              <input class="input" id="f-time" type="time" value="${initialTime}" aria-label="测量时间">
            </div>
          </div>
          ${mealField}
          <div class="field">
            <label for="f-note">备注（可选）</label>
            <input class="input" id="f-note" type="text" maxlength="600" placeholder="${slot.meal ? '用药、运动、身体感受…' : '睡眠、用药、身体感受…'}" value="${esc(existing ? existing.note : '')}" autocomplete="off">
          </div>
          <p class="form-err" id="sheetErr" role="alert"></p>
          <div class="sheet-foot">
            ${isEdit ? '<button type="button" class="btn danger" data-sheet-delete><svg><use href="#i-trash"/></svg>删除</button>' : ''}
            <button type="submit" class="btn primary" id="sheetSave">${isEdit ? '保存修改' : '保存记录'}</button>
          </div>
        </form>
      </div>`;

    sheetCtx = { slotKey, editingId: existing ? existing.id : null };
    lastFocus = document.activeElement;
    const toastEl = $('#toast');
    if (toastEl) toastEl.classList.remove('show');
    const root = $('#sheetRoot');
    root.innerHTML = html;
    root.hidden = false;
    document.body.style.overflow = 'hidden';
    const gbox = $('#glucoseBox');
    if (gbox) gbox.classList.remove('invalid');
    if (window.innerWidth >= 720) {
      setTimeout(() => { const inp = $('#f-glucose'); if (inp) inp.focus({ preventScroll: true }); }, 60);
    }
  }

  function closeSheet(force = false) {
    const root = $('#sheetRoot');
    if (root.hidden) return;
    root.hidden = true;
    root.innerHTML = '';
    document.body.style.overflow = '';
    sheetCtx = null;
    if (lastFocus && document.contains(lastFocus) && typeof lastFocus.focus === 'function') {
      try { lastFocus.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    }
    lastFocus = null;
  }

  function adjustGlucose(delta) {
    const inp = $('#f-glucose');
    if (!inp) return;
    let v = parseFloat(inp.value);
    if (!isFinite(v) || v <= 0) v = 5.0;
    v = clamp(Math.round((v + delta) * 10) / 10, 0.5, 40);
    inp.value = v.toFixed(1);
    const gbox = $('#glucoseBox');
    if (gbox) gbox.classList.remove('invalid');
    hideErr($('#sheetErr'));
  }

  async function saveRecord() {
    if (!sheetCtx) return;
    const errEl = $('#sheetErr');
    hideErr(errEl);
    const slot = SLOT_BY_KEY[sheetCtx.slotKey];
    const gRaw = $('#f-glucose').value.trim();
    const g = Number(gRaw);
    if (!gRaw || !isFinite(g) || g < 0.5 || g > 40) {
      $('#glucoseBox').classList.add('invalid');
      showErr(errEl, '请输入 0.5–40 之间的血糖值');
      $('#f-glucose').focus();
      return;
    }
    const date = $('#f-date').value;
    const time = ($('#f-time').value || '').slice(0, 5);
    if (!date || !time) { showErr(errEl, '请填写测量的日期和时间'); return; }
    if (date > todayStr()) { showErr(errEl, '不能记录未来的日期'); return; }
    const measuredAt = `${date}T${time}`;
    if (measuredAt > nowLocalStamp()) { showErr(errEl, '测量的日期和时间不能晚于现在'); return; }
    const meal = slot.meal ? $('#f-meal').value.trim() : '';
    if (slot.meal && !meal) { showErr(errEl, `别忘了记下${slot.name.replace('后', '')}吃了什么`); $('#f-meal').focus(); return; }
    const note = $('#f-note').value.trim();

    const conflict = state.records.find((r) => r.date === date && r.slot === slot.key && r.id !== sheetCtx.editingId);
    if (conflict) {
      const ok = await confirmDialog({
        title: '覆盖已有记录？',
        text: `${shortDateCN(date)}的「${slot.name}」已有一条 ${fmtG(conflict.glucose)} mmol/L 的记录。继续保存会用它替换原记录。`,
        confirmText: '覆盖保存',
      });
      if (!ok) return;
    }

    const btn = $('#sheetSave');
    const oldLabel = btn.textContent;
    const editingId = sheetCtx.editingId;
    btn.disabled = true;
    btn.textContent = '保存中…';
    try {
      const res = await api('/api/records', {
        method: 'POST',
        body: { slot: slot.key, glucose: g, measuredAt, meal, note, replaceId: editingId || (conflict ? conflict.id : null) },
      });
      const saved = normalizeRecord(res.record);
      if (!saved) throw new Error('服务器返回的数据格式不正确');
      state.records = state.records.filter((r) => r.id !== saved.id && !(r.date === saved.date && r.slot === saved.slot));
      if (editingId && editingId !== saved.id) state.records = state.records.filter((r) => r.id !== editingId);
      if (conflict && conflict.id !== saved.id) state.records = state.records.filter((r) => r.id !== conflict.id);
      state.records.push(saved);
      state.selectedDate = saved.date;
      writeCache();
      closeSheet(true);
      const when = saved.date === todayStr() ? '' : `${shortDateCN(saved.date)} · `;
      toast(`已保存 · ${when}${slot.name} ${fmtG(saved.glucose)} mmol/L`);
      renderAll();
    } catch (err) {
      btn.disabled = false;
      btn.textContent = oldLabel;
      if (err.handled) return;
      if (err.network) { setOffline(true); showErr(errEl, '连不上服务器，这条记录没有保存。请联网后重试。'); }
      else showErr(errEl, err.message || '保存失败，请重试');
    }
  }

  async function deleteEditing() {
    if (!sheetCtx || !sheetCtx.editingId) return;
    const slot = SLOT_BY_KEY[sheetCtx.slotKey];
    const rec = state.records.find((r) => r.id === sheetCtx.editingId);
    const editingId = sheetCtx.editingId;
    const ok = await confirmDialog({
      title: '删除这条记录？',
      text: `${rec ? `${shortDateCN(rec.date)} ${slot.name} ${fmtG(rec.glucose)} mmol/L` : '这条记录'} 将被永久删除，无法恢复。`,
      confirmText: '删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/records/${encodeURIComponent(editingId)}`, { method: 'DELETE' });
      state.records = state.records.filter((r) => r.id !== editingId);
      writeCache();
      closeSheet(true);
      toast('已删除');
      renderAll();
    } catch (err) {
      if (err.handled) return;
      if (err.network) { setOffline(true); showErr($('#sheetErr'), '连不上服务器，暂时无法删除。'); }
      else showErr($('#sheetErr'), err.message || '删除失败，请重试');
    }
  }

  /* ------------------------------------------------------------------ confirm */

  function confirmDialog(opts) {
    return new Promise((resolve) => {
      const root = $('#confirmRoot');
      root.innerHTML = `<div class="confirm" role="alertdialog" aria-modal="true" aria-labelledby="confirmTitle">
        <h3 id="confirmTitle">${esc(opts.title || '确认操作')}</h3>
        <p>${esc(opts.text || '')}</p>
        <div class="actions">
          <button type="button" class="btn ghost" data-confirm="0">${esc(opts.cancelText || '取消')}</button>
          <button type="button" class="btn ${opts.danger ? 'danger-solid' : 'primary'}" data-confirm="1">${esc(opts.confirmText || '确定')}</button>
        </div>
      </div>`;
      root.hidden = false;
      confirmResolve = (val) => {
        root.hidden = true;
        root.innerHTML = '';
        confirmResolve = null;
        resolve(val);
      };
      const okBtn = root.querySelector('[data-confirm="1"]');
      if (okBtn) okBtn.focus({ preventScroll: true });
    });
  }

  /* -------------------------------------------------------------------- events */

  function onTodayClick(e) {
    const dayBtn = e.target.closest('[data-day]');
    if (dayBtn && !dayBtn.disabled) {
      const today = todayStr();
      if (dayBtn.dataset.day === 'today') state.selectedDate = today;
      else {
        let next = addDays(state.selectedDate, Number(dayBtn.dataset.day));
        if (next > today) next = today;
        state.selectedDate = next;
      }
      renderToday();
      return;
    }
    const st = e.target.closest('.station');
    if (st) openSheet(st.dataset.slot, { date: state.selectedDate });
  }

  function onHistoryClick(e) {
    const f = e.target.closest('[data-filter]');
    if (f) { state.historyFilter = f.dataset.filter; renderHistory(); return; }
    const g = e.target.closest('[data-goto]');
    if (g) { switchView(g.dataset.goto); return; }
    const ed = e.target.closest('[data-edit]');
    if (ed) {
      const rec = state.records.find((r) => r.id === ed.dataset.edit);
      if (rec) openSheet(rec.slot, { record: rec });
    }
  }

  function onTrendsClick(e) {
    if (e.target.closest('[data-goto-report]')) { switchView('report'); return; }
    const d = e.target.closest('[data-days]');
    if (d) {
      const n = Number(d.dataset.days);
      if (n !== state.trendDays) {
        state.trendDays = n;
        renderTrends();
        requestAnimationFrame(renderChart);
      }
      return;
    }
    const m = e.target.closest('[data-mode]');
    if (m && m.dataset.mode !== state.trendMode) {
      state.trendMode = m.dataset.mode;
      renderTrends();
      requestAnimationFrame(renderChart);
    }
  }

  async function onDocClick(e) {
    // 确认弹窗
    const cbtn = e.target.closest('[data-confirm]');
    if (cbtn && confirmResolve) { confirmResolve(cbtn.dataset.confirm === '1'); return; }
    if (e.target.id === 'confirmRoot' && confirmResolve) { confirmResolve(false); return; }

    // 记录弹层
    const sheetRoot = $('#sheetRoot');
    if (!sheetRoot.hidden) {
      if (e.target === sheetRoot || e.target.closest('[data-close-sheet]')) { closeSheet(); return; }
      const stepBtn = e.target.closest('[data-step]');
      if (stepBtn) { adjustGlucose(Number(stepBtn.dataset.step)); return; }
      if (e.target.closest('[data-sheet-now]')) { $('#f-date').value = todayStr(); $('#f-time').value = nowTimeStr(); hideErr($('#sheetErr')); return; }
      const chip = e.target.closest('[data-meal-chip]');
      if (chip) {
        const ta = $('#f-meal');
        const m = chip.dataset.mealChip || '';
        if (ta && m) {
          if (!ta.value.trim()) ta.value = m;
          else if (!ta.value.includes(m)) ta.value = ta.value.replace(/[、，,;\s]+$/, '') + '、' + m;
          ta.focus();
          hideErr($('#sheetErr'));
        }
        return;
      }
      if (e.target.closest('[data-sheet-delete]')) { deleteEditing(); return; }
    }

    // 导航
    const nav = e.target.closest('.nav [data-view], .tabbar [data-view]');
    if (nav) { switchView(nav.dataset.view); return; }

    if (e.target.closest('[data-global="retry"]')) { refreshData(); return; }

    // 设置页动作
    const actEl = e.target.closest('[data-action]');
    if (actEl) {
      const act = actEl.dataset.action;
      if (act === 'export-csv') exportCSV();
      else if (act === 'export-json') exportJSON();
      else if (act === 'import-json') $('#importFile').click();
      else if (act === 'demo') loadDemo();
      else if (act === 'clear-all') clearAll();
      else if (act === 'logout') logout();
      else if (act === 'install-app') installApp();
    }
  }

  async function onDocSubmit(e) {
    const form = e.target;
    if (form.id === 'recordForm') { e.preventDefault(); await saveRecord(); }
    else if (form.id === 'settingsForm') { e.preventDefault(); await saveSettings(); }
    else if (form.id === 'pwForm') { e.preventDefault(); await savePassword(); }
  }

  function onKeyDown(e) {
    if (e.key !== 'Escape') return;
    if (confirmResolve) { confirmResolve(false); return; }
    if (!$('#sheetRoot').hidden) closeSheet();
  }

  /* ------------------------------------------------------------------- render */

  function switchView(view) {
    state.view = view;
    const ids = { today: 'view-today', history: 'view-history', trends: 'view-trends', report: 'view-report', settings: 'view-settings' };
    for (const k of Object.keys(ids)) $('#' + ids[k]).hidden = k !== view;
    $$('.nav [data-view], .tabbar [data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    if (view === 'today') renderToday();
    else if (view === 'history') renderHistory();
    else if (view === 'trends') { renderTrends(); requestAnimationFrame(renderChart); }
    else if (view === 'report') { renderReport(); requestAnimationFrame(renderReportChart); }
    else renderSettings();
    window.scrollTo(0, 0);
  }

  function renderAll() {
    state.today = todayStr();
    renderToday();
    renderHistory();
    renderTrends();
    renderReport();
    renderSettings();
    if (state.view === 'trends') requestAnimationFrame(renderChart);
    else if (state.view === 'report') requestAnimationFrame(renderReportChart);
  }

  /* ---------------------------------------------------------------- pwa / boot */

  function registerSW() {
    if ('serviceWorker' in navigator && window.isSecureContext) {
      window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => {}); });
    }
  }

  function bind() {
    $('#view-today').addEventListener('click', onTodayClick);
    $('#view-history').addEventListener('click', onHistoryClick);
    $('#view-trends').addEventListener('click', onTrendsClick);
    $('#view-report').addEventListener('click', onReportClick);
    document.addEventListener('click', onDocClick);
    document.addEventListener('submit', onDocSubmit);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('input', (e) => {
      if (e.target && e.target.id === 'f-glucose') {
        const gbox = $('#glucoseBox');
        if (gbox) gbox.classList.remove('invalid');
        hideErr($('#sheetErr'));
      }
    });
    $('#importFile').addEventListener('change', onImportFile);

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredInstall = e;
      if (state.view === 'settings' && !$('#app').hidden) renderSettings();
    });
    window.addEventListener('appinstalled', () => {
      state.deferredInstall = null;
      toast('已安装到主屏幕');
      if (state.view === 'settings' && !$('#app').hidden) renderSettings();
    });

    let lastW = window.innerWidth;
    window.addEventListener('resize', () => {
      if (window.innerWidth === lastW) return;
      lastW = window.innerWidth;
      if (state.view === 'trends' && !$('#app').hidden) renderChart();
      else if (state.view === 'report' && !$('#app').hidden) renderReportChart();
    });
  }

  async function boot() {
    bind();
    registerSW();
    try {
      const me = await api('/api/me', { skip401: true });
      state.me = { ...state.me, ...me };
      if (me.needsSetup) { renderAuth('setup'); return; }
      if (!me.authenticated) { renderAuth('login'); return; }
      await loadDataAndEnter();
    } catch (err) {
      if (readCache()) { enterApp(true); return; }
      renderAuth('login', '无法连接服务器。请检查网络后重新加载页面。');
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();