'use strict';
// IPwatch 前端逻辑（原生 JS，无框架依赖）
// 支持 5 个视图 + 访问密码锁；端口/网关模式均可用。
//
// API 前缀：从 location.pathname 里正则提取 /app/{appname} 前缀（统一网关模式）。
// 关键：尾部斜杠可有可无（config.url 带不带斜杠、桌面是否缓存旧 config 都会影响），
// 用 (\/|$) 兼容 /app/ipwatch 与 /app/ipwatch/ 两种，避免无斜杠时算出相对路径而落到根路径。
// 取不到前缀则退回相对路径（直连端口模式，如 http://ip:5210/）。
// 这样同一份前端在两种访问模型下都能工作，不需要为网关单独打包。
const API = (function () {
  const m = location.pathname.match(/^(\/app\/[^/]+)(?:\/|$)/);
  return (m ? m[1] : '') + '/api';
})();
const TOKEN_KEY = 'ipwatch_token';
const IDLE_MS = 30 * 60 * 1000; // 30 分钟无用户操作自动锁定（与服务端 SESSION_IDLE_MS 一致）

const $ = s => document.querySelector(s);
const state = {
  view: 'overview', hosts: [], summary: null, records: [], recordsTotal: 0, feed: { rows: [], inWindow: 0, hidden: 0 }, editingId: null, timer: null, needSetup: false,
  locked: false, lastActivity: Date.now(),
  page: { hosts: 1, down: 1, records: 1 },
  filter: { q: '', grp: '' },
  defaults: null   // 新设备默认值（来自系统设置的全局探测参数），惰性加载一次
};

// 用户交互（点击/键盘/鼠标/滚动/触摸）刷新本地空闲计时；服务端由非轮询请求续期
function touchActivity() { state.lastActivity = Date.now(); }
for (const ev of ['click', 'keydown', 'mousemove', 'scroll', 'touchstart', 'wheel']) {
  window.addEventListener(ev, touchActivity, { passive: true });
}

// 读取系统设置里的全局探测参数，作为「添加 IP」的新设备默认值。
// 只影响新增设备，不动已存在设备各自的间隔/判定值。
// 惰性加载 + 缓存：首次打开添加弹窗时拉一次，之后复用；失败则回退到 60/3。
async function ensureDefaults() {
  if (state.defaults) return state.defaults;
  try {
    const s = await api('/settings');
    state.defaults = {
      interval: Math.min(Math.max(+s.check_interval || 60, 30), 3600),
      retries: Math.min(Math.max(+s.retries || 3, 1), 10),
      latency: Math.min(Math.max(+s.latency_threshold_ms || 0, 0), 60000),
      loss: Math.min(Math.max(+s.loss_threshold_pct || 0, 0), 100)
    };
  } catch (_) {
    state.defaults = { interval: 60, retries: 3, latency: 0, loss: 0 };
  }
  return state.defaults;
}

// 自适应分页：每页条数按容器可用高度 ÷ 行高动态计算，窗口大小变化时自动重算。
// 满页即进入下一页，无需用户手动翻到底；条数不足一屏时不会拉伸行高。
const ROW_H = 42;                       // 紧凑行高基准值（满页时允许略微增高以铺满）
// 各表格滚动容器选择器：用于测量可用高度
const PAGE_BOX = {
  hosts: '#hostScroll',
  down: '#downScroll',
  records: '#recScroll'
};

// 计算某表格当前视口下每页能放多少条（至少 3 条，避免窗口极矮时一页只有 1 条）
function pageSizeOf(key) {
  const sel = PAGE_BOX[key];
  const scroll = sel ? $(sel) : null;
  if (!scroll || !scroll.offsetParent) return 10;   // 隐藏视图用兜底值
  const thead = scroll.querySelector('thead');
  const avail = scroll.clientHeight - (thead ? thead.offsetHeight : 0) - 2;
  return Math.max(3, Math.floor(avail / ROW_H));
}

// 生成分页控件：首页 / 上一页 / 页码组 / 下一页 / 末页
// 只有一页时不显示翻页按钮（全是禁用态，白占空间），仅保留条数说明
function pagerHtml(key, total, size, label) {
  const pages = Math.max(1, Math.ceil(total / size));
  if (state.page[key] > pages) state.page[key] = pages;
  const cur = state.page[key];
  let html = `<div class="pager"><div class="pg-left">`;
  html += `<span class="pinfo">共 ${total} ${label} · 每页 ${size} 条</span>`;
  if (pages > 1) html += `<span class="adaptive-note">按窗口高度自适应</span>`;
  html += `</div>`;
  if (pages <= 1) { html += `<div class="pg"></div></div>`; return html; }
  html += `<div class="pg">`;
  html += `<button type="button" data-pager="${key}" data-page="1" ${cur === 1 ? 'disabled' : ''}>首页</button>`;
  html += `<button type="button" data-pager="${key}" data-page="${cur - 1}" ${cur === 1 ? 'disabled' : ''}>上一页</button>`;
  // 页码组：始终显示首页、末页与当前页 ±1，其余折叠为省略号
  const nums = [];
  for (let i = 1; i <= pages; i++) {
    if (i === 1 || i === pages || Math.abs(i - cur) <= 1) nums.push(i);
    else if (nums[nums.length - 1] !== '...') nums.push('...');
  }
  for (const n of nums) {
    html += n === '...'
      ? `<span class="gap">…</span>`
      : `<button type="button" data-pager="${key}" data-page="${n}" class="${n === cur ? 'cur' : ''}">${n}</button>`;
  }
  html += `<button type="button" data-pager="${key}" data-page="${cur + 1}" ${cur === pages ? 'disabled' : ''}>下一页</button>`;
  html += `<button type="button" data-pager="${key}" data-page="${pages}" ${cur === pages ? 'disabled' : ''}>末页</button>`;
  html += `</div></div>`;
  return html;
}

// 按当前页容量切分数据；返回本页数据与分页 HTML
function paginate(key, rows, label) {
  const size = pageSizeOf(key);
  const pages = Math.max(1, Math.ceil(rows.length / size));
  if (state.page[key] > pages) state.page[key] = pages;
  const pg = state.page[key];
  return {
    rows: rows.slice((pg - 1) * size, pg * size),
    html: pagerHtml(key, rows.length, size, label)
  };
}

// 行高与「自适应每页条数」联动：
//   满页时  行高 = 可用高 ÷ 本页条数  → 刚好铺满框，无残留空白、无滚动条
//   不足一页时 行高保持 42px 紧凑    → 条数少时下方自然留白，不会被拉伸
function fitRows() {
  requestAnimationFrame(() => {
    const specs = [
      { sel: '#view-hosts .tbl-wrap.full', key: 'hosts' },
      { sel: '#view-overview .ov-grid .tbl-wrap', key: 'down' },
      { sel: '#view-records .tbl-wrap.full', key: 'records' }
    ];
    for (const s of specs) {
      const wrap = $(s.sel);
      if (!wrap || !wrap.offsetParent) continue; // 隐藏视图跳过
      const scroll = wrap.querySelector('.tbl-scroll');
      const thead = wrap.querySelector('thead');
      const tbody = wrap.querySelector('tbody');
      if (!scroll) continue;
      const avail = scroll.clientHeight - (thead ? thead.offsetHeight : 0) - 2;
      if (avail <= 0) continue;

      const size = pageSizeOf(s.key);
      const rows = tbody ? tbody.querySelectorAll('tr').length : 0;
      let rowH = ROW_H;
      if (rows >= size && size > 0) {
        // 满页：按本页条数均分可用高度，行高不低于紧凑值
        rowH = Math.max(ROW_H, Math.floor(avail / size));
      }
      wrap.style.setProperty('--row-h', rowH + 'px');
    }
    // 实时事件流：条目保持正常高度，不按实际条数拉伸；多则内部滚动，少则下方留白
    const fw = $('#view-overview .feed');
    if (fw && fw.offsetParent) {
      fw.querySelectorAll('.evt').forEach(el => {
        el.style.minHeight = ''; el.style.display = ''; el.style.flexDirection = ''; el.style.justifyContent = '';
      });
    }
  });
}
window.addEventListener('resize', () => { fitRows(); rerenderVisible(); });

function token() { return localStorage.getItem(TOKEN_KEY) || ''; }
function setToken(t) { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); }

function fmtTs(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function fmtShort(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}
function fmtDur(s) {
  if (s == null) return '—';
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时 ${m % 60} 分`;
  return `${Math.floor(h / 24)} 天 ${h % 24} 小时`;
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// 地址显示：端口留空（0）时只显示 IP/域名
function addrText(host, port) { return esc(host) + (port ? ':' + port : ''); }

// 端口输入框的取值：单值走 port 字段，多端口走 ports 字段，合并显示为一个字符串。
// 后端探测时两者的端口都会尝试，任一有响应即判定在线。
function portSpecOf(h) {
  const one = h && h.port ? String(h.port) : '';
  const many = h && h.ports ? String(h.ports) : '';
  if (one && many) return one + ',' + many;
  return one || many;
}

// 把用户输入的端口串拆成「单值端口」与「多端口列表」：
// 只填一个数字 → 存 port（保持与历史数据一致）；填多个 → 存 ports。
function splitPortSpec(input) {
  const list = String(input || '')
    .split(/[,，\s]+/)
    .map(s => parseInt(s, 10))
    .filter(n => Number.isInteger(n) && n >= 1 && n <= 65535);
  const uniq = [...new Set(list)];
  return {
    port: uniq.length === 1 ? uniq[0] : 0,
    ports: uniq.length > 1 ? uniq.join(',') : ''
  };
}

function toast(msg, ms = 2400) {
  const t = $('#toast');
  t.textContent = msg;
  t.style.display = 'block';
  clearTimeout(t._tm);
  t._tm = setTimeout(() => t.style.display = 'none', ms);
}

async function api(path, opts) {
  const autoPoll = !!(opts && opts.autoPoll);
  const headers = Object.assign(
    opts && opts.body ? { 'Content-Type': 'application/json' } : {},
    autoPoll ? { 'X-Auto-Poll': '1' } : {},
    token() ? { 'X-Auth-Token': token() } : {}
  );
  if (!autoPoll) touchActivity();
  // credentials:'same-origin' —— 统一网关模式下必须带上同源 Cookie，
  // 网关据此识别 NAS 登录态并转发用户身份 Header；缺少它会被网关判为未登录。
  const res = await fetch(API + path, { credentials: 'same-origin', ...(opts || {}), headers });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { if (!state.needSetup) showLock(); throw new Error('需要访问密码'); }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function hideModal(id) { $('#' + id).style.display = 'none'; }
// 应用内确认框（不依赖浏览器原生 confirm，避免部分 WebView 被屏蔽）
// opts.html = true 时用警示框样式渲染（破坏性操作用）
function askConfirm(title, text, opts) {
  return new Promise(resolve => {
    $('#confirmTitle').textContent = title;
    const box = $('#confirmText');
    if (opts && opts.html) {
      box.className = 'warn-box';
      box.innerHTML = `<span class="wb-icon">⚠</span><div class="wb-txt">${text}</div>`;
    } else {
      box.className = 'hint';
      box.textContent = text;
    }
    $('#confirmModal').style.display = 'flex';
    const done = v => {
      $('#confirmModal').style.display = 'none';
      $('#confirmOk').onclick = null; $('#confirmCancel').onclick = null;
      resolve(v);
    };
    $('#confirmOk').onclick = () => done(true);
    $('#confirmCancel').onclick = () => done(false);
  });
}
// 弹窗仅允许点右上角 × 或「取消 / 保存」关闭；点遮罩、ESC 均不关闭，避免误触丢失编辑内容
$('#mClose').addEventListener('click', () => hideModal('hostModal'));

// ---------- 首次使用：强制设置访问密码 ----------
function showSetup() { state.needSetup = true; $('#setupModal').style.display = 'flex'; $('#setupPwd').focus(); }
$('#setupGo').addEventListener('click', async () => {
  const p1 = $('#setupPwd').value, p2 = $('#setupPwd2').value;
  if (p1.length < 4) { $('#setupResult').innerHTML = '<span class="fail">密码至少 4 位</span>'; return; }
  if (p1 !== p2) { $('#setupResult').innerHTML = '<span class="fail">两次输入不一致</span>'; return; }
  try {
    const r = await fetch(API + '/setup-password', {
      credentials: 'same-origin',
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: p1 })
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || '设置失败');
    setToken(d.token || '');
    state.needSetup = false;
    hideModal('setupModal');
    $('#setupPwd').value = ''; $('#setupPwd2').value = '';
    toast('访问密码已设置，请牢记');
    refreshAll();
  } catch (e) { $('#setupResult').innerHTML = `<span class="fail">${esc(e.message)}</span>`; }
});
$('#setupPwd2').addEventListener('keydown', e => { if (e.key === 'Enter') $('#setupGo').click(); });

// ---------- 访问密码锁 ----------
function showLock() {
  if (state.needSetup) return;
  setToken('');           // 会话已过期/失效，立即清掉本地凭证，避免继续带旧 token 请求
  state.locked = true;
  $('#lockModal').style.display = 'flex';
  $('#lockPwd').focus();
}
async function authCheck() {
  try {
    // 8 秒超时：服务在处理大请求时可能暂时无响应，不能无限等待导致页面空白。
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    let r, d;
    try {
      r = await fetch(API + '/auth-check', { credentials: 'same-origin', headers: token() ? { 'X-Auth-Token': token() } : {}, signal: ctl.signal });
      d = await r.json();
    } finally { clearTimeout(timer); }
    if (d.needSetup) { showSetup(); return false; }
    if (d.locked && !d.authed) { showLock(); return false; }
    state.locked = false;
    state.lastActivity = Date.now();
    return true;
  } catch (e) {
    // 网络异常/超时：明确提示，避免静默白屏让用户以为应用坏了。
    showBootError(e.name === 'AbortError' ? '服务响应超时' : '无法连接服务');
    return false;
  }
}

function showBootError(msg) {
  const main = document.querySelector('.main') || document.body;
  main.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;height:100%;flex-direction:column;gap:14px;color:#e0e6ed">
    <div style="font-size:38px">⚠️</div>
    <div style="font-size:18px;font-weight:600">${esc(msg)}</div>
    <div style="font-size:13px;color:#8a95a8">IPwatch 服务暂时不可用，请稍候自动重试或重启应用</div>
    <button class="btn" onclick="location.reload()" style="margin-top:6px">重新加载</button>
  </div>`;
  setTimeout(() => location.reload(), 5000);
}
$('#lockGo').addEventListener('click', async () => {
  try {
    const r = await fetch(API + '/auth', {
      credentials: 'same-origin',
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: $('#lockUser').value.trim(), password: $('#lockPwd').value })
    });
    const d = await r.json();
    if (d.ok) {
      setToken(d.token || '');
      state.locked = false;
      state.lastActivity = Date.now();
      $('#lockModal').style.display = 'none';
      $('#lockUser').value = ''; $('#lockPwd').value = '';
      $('#lockResult').innerHTML = '';
      refreshAll();
    } else {
      $('#lockResult').innerHTML = `<span class="fail">${esc(d.error || '密码错误，请重试')}</span>`;
    }
  } catch (e) {
    $('#lockResult').innerHTML = '<span class="fail">请求失败</span>';
  }
});
$('#lockPwd').addEventListener('keydown', e => { if (e.key === 'Enter') $('#lockGo').click(); });

// ---------- 视图切换 ----------
function switchView(name) {
  state.view = name;
  document.querySelectorAll('#nav a').forEach(a => a.classList.toggle('on', a.dataset.view === name));
  for (const v of ['overview', 'hosts', 'records', 'notify', 'settings']) {
    $('#view-' + v).style.display = v === name ? '' : 'none';
  }
  if (name === 'records') loadRecords();
  if (name === 'notify') loadSettings();
  if (name === 'settings') { loadSettings(); loadUsers(); }
  if (name === 'overview' || name === 'hosts') refreshAll();
  fitRows();
}
$('#nav').addEventListener('click', e => {
  const a = e.target.closest('a');
  if (a) { e.preventDefault(); switchView(a.dataset.view); }
});

// ---------- 数据刷新 ----------
async function refreshAll(opts) {
  try {
    const [summary, hosts] = await Promise.all([api('/summary', opts), api('/hosts', opts)]);
    state.summary = summary;
    state.hosts = hosts;
    syncGroupFilter();
    renderSummary();
    renderHosts();
    renderDownList();
    // 实时事件流：服务端已按近 24 小时窗口过滤，只取窗口内的掉线事件
    const feed = await api('/feed?hours=24&limit=200', opts);
    state.feed = feed || { rows: [], inWindow: 0, hidden: 0 };
    renderFeed();
    const badge = $('#navAlertBadge');
    const openDowns = hosts.filter(h => h.status === 'down').length;
    badge.textContent = openDowns;
    badge.style.display = openDowns > 0 ? '' : 'none';
  } catch (e) { console.error(e); }
}

// 窗口尺寸变化时按新的可视高度重算每页条数并重排当前页
function rerenderVisible() {
  if (state.view === 'overview') { renderDownList(); renderFeed(); }
  else if (state.view === 'hosts') renderHosts();
  else if (state.view === 'records') renderRecords();
}

function renderSummary() {
  const s = state.summary;
  if (!s) return;
  $('#stTotal').innerHTML = `${s.total} <small>台</small>`;
  $('#stUp').innerHTML = `${s.up} <small>台</small>` + (s.degraded > 0 ? `<span class="deg-hint" title="在线但延迟或丢包超过阈值">含 ${s.degraded} 台劣化</span>` : '');
  $('#stDown').innerHTML = `${s.down} <small>台</small>`;
  $('#stToday').innerHTML = `${s.todayAlerts} <small>条</small>`;
}

function statusHtml(h) {
  if (h.paused) return '<span class="st pause"><i></i>暂停</span>';
  if (h.status === 'up') return h.quality === 1
    ? '<span class="st warn"><i></i>劣化</span>'
    : '<span class="st up"><i></i>在线</span>';
  if (h.status === 'down') return '<span class="st down"><i></i>掉线</span>';
  return '<span class="st unknown"><i></i>待探测</span>';
}

const NOTIFY_LABEL = { default: '跟随全局', mail: '邮件', wx: 'Webhook', both: '邮件+推送', none: '不通知' };
function notifyHtml(n) {
  const key = NOTIFY_LABEL[n] ? n : 'default';
  const color = key === 'none' ? 'var(--sub)' : key === 'default' ? 'var(--blue)' : 'var(--green)';
  return `<span class="tag" style="color:${color}">${NOTIFY_LABEL[key]}</span>`;
}
const SEV_LABEL = { info: '提示', warning: '警告', critical: '严重' };
function sevHtml(s) {
  const key = SEV_LABEL[s] ? s : 'warning';
  return `<span class="sev ${key}">${SEV_LABEL[key]}</span>`;
}

function filteredHosts() {
  const q = (state.filter.q || '').trim().toLowerCase();
  const grp = state.filter.grp || '';
  return state.hosts.filter(h => {
    if (q && !(h.name || '').toLowerCase().includes(q) && !(h.host || '').toLowerCase().includes(q)) return false;
    if (grp && (h.grp || '') !== grp) return false;
    return true;
  });
}

function renderHosts() {
  const tbody = $('#hostTbody');
  const now = Date.now();
  const rows = filteredHosts();
  const pg = paginate('hosts', rows, '台');
  tbody.innerHTML = pg.rows.map(h => {
    const latency = h.status === 'up' && h.last_latency != null
      ? `<span class="latency-link" data-chart="${h.id}" title="查看延迟/丢包曲线"${h.quality === 1 ? ' style="color:var(--amber)"' : ''}>${h.last_latency < 1 ? '<1' : Math.round(h.last_latency)} ms</span>` : '—';
    const maintTag = h.maint_enabled ? ' <span class="tag" style="color:var(--amber)" title="维护窗口内静默告警">维护</span>' : '';
    // 「最近变化」合并进状态列：与状态徽标同一水平行显示在线时长 / 掉线时间
    const change = h.paused ? '<span class="st-sub">手动暂停</span>'
      : h.status === 'down' ? `<span class="st-sub red">${fmtTs(h.last_change).slice(5, 16)}</span>`
      : h.status === 'up' ? `<span class="st-sub green">${fmtDur(Math.floor((now - h.last_change) / 1000))}</span>`
      : '<span class="st-sub">等待首轮探测</span>';
    const statusCell = `<div class="st-cell">${statusHtml(h)}${change}</div>`;
    return `<tr>
      <td>${statusCell}</td>
      <td>${esc(h.name)}${maintTag}</td>
      <td style="font-family:Consolas,monospace">${addrText(h.host, h.port)}</td>
      <td>${latency}</td>
      <td>${sevHtml(h.severity)}</td>
      <td>${h.grp ? `<span class="tag">${esc(h.grp)}</span>` : '<span class="dur">—</span>'}</td>
      <td>${notifyHtml(h.notify)}</td>
      <td>${h.interval_s}s</td>
      <td><span class="tag">${h.retries} 次判定</span></td>
      <td style="text-align:right">
        <button type="button" class="op" data-act="check" data-id="${h.id}">探测</button>
        <button type="button" class="op" data-act="pause" data-id="${h.id}">${h.paused ? '恢复' : '暂停'}</button>
        <button type="button" class="op" data-act="edit" data-id="${h.id}">编辑</button>
        <button type="button" class="op danger" data-act="del" data-id="${h.id}">删除</button>
      </td>
    </tr>`;
  }).join('');
  const isFiltered = rows.length !== state.hosts.length;
  $('#hostEmpty').style.display = rows.length ? 'none' : 'block';
  $('#hostEmpty').textContent = isFiltered ? '没有符合筛选条件的设备，试试清空筛选' : '还没有监控目标，点右上角「＋ 添加 IP」开始';
  $('#hostPager').innerHTML = pg.html;
  $('#hostFilterInfo').textContent = isFiltered ? `筛选出 ${rows.length} / ${state.hosts.length} 台` : '';
  $('#hostToolInfo').textContent = `共 ${rows.length} 台${isFiltered ? ` / ${state.hosts.length} 台` : ''} · 每页按窗口高度自适应`;
  fitRows();
}

// 同步分组下拉选项（保留当前选中值）
function syncGroupFilter() {
  const sel = $('#hostFilterGrp');
  if (!sel) return;
  const cur = sel.value;
  const groups = [...new Set(state.hosts.map(h => h.grp).filter(Boolean))].sort();
  sel.innerHTML = '<option value="">全部分组</option>' + groups.map(g => `<option value="${esc(g)}">${esc(g)}</option>`).join('');
  sel.value = groups.includes(cur) ? cur : '';
  if (sel.value !== cur) { state.filter.grp = ''; renderHosts(); }
}

function renderDownList() {
  const downs = state.hosts.filter(h => h.status === 'down');
  const pg = paginate('down', downs, '台掉线');
  $('#downTbody').innerHTML = pg.rows.map(h => `<tr>
    <td><span class="st down"><i></i>掉线</span></td>
    <td>${esc(h.name)}</td>
    <td style="font-family:Consolas,monospace">${esc(h.host)}${h.port ? ':' + h.port : ''}</td>
    <td>${h.grp ? `<span class="tag">${esc(h.grp)}</span>` : '<span class="dur">—</span>'}</td>
    <td class="dur">${fmtTs(h.last_change)}</td>
  </tr>`).join('');
  $('#downEmpty').style.display = downs.length ? 'none' : 'block';
  $('#downPager').innerHTML = pg.html;
  $('#downToolInfo').textContent = `共 ${downs.length} 台掉线`;
  fitRows();
}

async function probeAll() {
  toast('正在探测全部主机…');
  const hosts = state.hosts.filter(h => !h.paused);
  for (const h of hosts) {
    try { await api(`/hosts/${h.id}/check`, { method: 'POST' }); } catch (_) {}
  }
  toast('探测完成');
  refreshAll();
}
// 立即探测全部：只在设备管理页提供（btnProbeAll2）。
// 总览页只用于查看状态，不放置会改变设备状态的操作按钮，避免误触。
$('#btnProbeAll2').addEventListener('click', probeAll);
$('#btnAddHost').addEventListener('click', () => openHostModal(null));

// ---------- 导出 / 导入监控设备 ----------
const HOST_CSV_COLS = [
  ['name', '名称'], ['host', 'IP/域名'], ['port', '端口'], ['ports', '多端口'],
  ['grp', '分组'], ['severity', '告警级别'], ['notify', '通知方式'],
  ['notify_recovery', '恢复通知'], ['interval_s', '探测间隔(秒)'], ['retries', '掉线判定次数'],
  ['max_latency', '延迟上限(ms)'], ['max_loss', '丢包率上限(%)'],
  ['maint_enabled', '维护窗口'], ['maint_start', '维护开始'], ['maint_end', '维护结束']
];
const SEV_REV = { '提示': 'info', '警告': 'warning', '严重': 'critical', info: 'info', warning: 'warning', critical: 'critical' };
// 导入映射需覆盖导出时 NOTIFY_LABEL 用的文字（邮件 / Webhook），否则原样导回会丢配置。
const NOTIFY_REV = { '跟随全局': 'default', '邮件': 'mail', '仅邮件': 'mail', 'Webhook': 'wx', '仅Webhook推送': 'wx', 'Webhook推送': 'wx', '邮件+推送': 'both', '不通知': 'none', default: 'default', mail: 'mail', wx: 'wx', both: 'both', none: 'none' };
const csvCell = c => `"${String(c == null ? '' : c).replace(/"/g, '""')}"`;
function parseCsvLine(line) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else { if (ch === '"') q = true; else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch; }
  }
  out.push(cur); return out;
}
$('#btnHostIO').addEventListener('click', () => {
  $('#ioResult').innerHTML = '';
  $('#hostIOModal').style.display = 'flex';
});
$('#ioClose').addEventListener('click', () => { $('#hostIOModal').style.display = 'none'; });
$('#btnPickHostFile').addEventListener('click', () => $('#hostIOFile').click());
$('#hostIOFile').addEventListener('change', e => {
  $('#hostIOFileName').textContent = e.target.files[0] ? e.target.files[0].name : '';
});
$('#btnExportHosts').addEventListener('click', () => {
  const rows = [HOST_CSV_COLS.map(c => c[1])];
  for (const h of state.hosts) {
    rows.push(HOST_CSV_COLS.map(c => {
      const k = c[0];
      if (k === 'severity') return SEV_LABEL[h.severity] || '警告';
      if (k === 'notify') return NOTIFY_LABEL[h.notify] || '跟随全局';
      if (k === 'notify_recovery') return h.notify_recovery === 0 ? '不发送' : h.notify_recovery === 1 ? '发送' : '跟随全局';
      if (k === 'maint_enabled') return h.maint_enabled ? '是' : '否';
      return h[k] == null ? '' : h[k];
    }));
  }
  const csv = '\ufeff' + rows.map(r => r.map(csvCell).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = `ipwatch-hosts-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  $('#ioResult').innerHTML = `<span class="ok">✓ 已导出 ${state.hosts.length} 台设备</span>`;
});
$('#btnImportHosts').addEventListener('click', async () => {
  const file = $('#hostIOFile').files[0];
  const el = $('#ioResult');
  if (!file) { el.innerHTML = '<span class="fail">请先选择 CSV 文件</span>'; return; }
  try {
    const text = await file.text();
    const lines = text.replace(/^\ufeff/, '').split(/\r?\n/).filter(l => l.trim());
    if (lines.length < 2) { el.innerHTML = '<span class="fail">CSV 无数据行</span>'; return; }
    const head = parseCsvLine(lines[0]).map(s => s.trim());
    const idx = {};
    HOST_CSV_COLS.forEach(c => { const i = head.indexOf(c[1]); if (i >= 0) idx[c[0]] = i; });
    if (idx.name == null || idx.host == null) { el.innerHTML = '<span class="fail">表头缺少「名称」或「IP/域名」列</span>'; return; }
    const parseThreshold = s => { const v = String(s || '').trim(); if (v === '') return -1; const n = Number(v); return Number.isFinite(n) ? n : -1; };
    const hosts = [];
    for (let li = 1; li < lines.length; li++) {
      const cells = parseCsvLine(lines[li]);
      const get = k => idx[k] == null ? '' : (cells[idx[k]] || '').trim();
      hosts.push({
        name: get('name'), host: get('host'), port: get('port'), ports: get('ports'),
        grp: get('grp'),
        severity: SEV_REV[get('severity')] || 'warning',
        notify: NOTIFY_REV[get('notify')] || 'default',
        notify_recovery: get('notify_recovery') === '不发送' ? 0 : get('notify_recovery') === '发送' ? 1 : -1,
        interval_s: Math.min(Math.max(+get('interval_s') || 60, 30), 3600),
        retries: get('retries') || 3,
        max_latency: parseThreshold(get('max_latency')),
        max_loss: parseThreshold(get('max_loss')),
        maint_enabled: get('maint_enabled') === '是' ? 1 : 0,
        maint_start: get('maint_start'), maint_end: get('maint_end')
      });
    }
    const mode = document.querySelector('input[name="ioMode"]:checked').value;
    el.innerHTML = '<span class="dur">正在导入…</span>';
    const r = await api('/hosts/batch', { method: 'POST', body: JSON.stringify({ mode, hosts }) });
    el.innerHTML = `<span class="ok">✓ 导入完成：新增 ${r.added} 台，更新 ${r.updated || 0} 台${r.skipped ? `，跳过 ${r.skipped} 台` : ''}${r.invalid ? `，无效 ${r.invalid} 条` : ''}</span>`
      + (r.errors && r.errors.length ? `<br><span class="fail">${esc(r.errors.join('；'))}</span>` : '');
    refreshAll();
  } catch (e) { el.innerHTML = `<span class="fail">导入失败：${esc(e.message)}</span>`; }
});

// 事件流：仅掉线事件，每条展示通知动作（邮件/微信各自送达/失败/未启用原因）
function notifyAction(status, detail, label) {
  if (status === 'sent') return `<span class="ok">${label}✓已发</span>`;
  if (status === 'failed') return `<span class="fail" title="${esc(detail || '')}">${label}✗失败</span>`;
  // skip 或其他：显示未发送原因
  const why = detail || '未启用';
  return `<span class="dur" title="${esc(why)}">${label}—${esc(why)}</span>`;
}
function renderFeed() {
  const el = $('#feedList');
  // 事件流由服务端按 24 小时窗口过滤后返回，这里只负责渲染
  const rows = state.feed.rows || [];
  el.innerHTML = rows.length ? rows.map(r => {
    const durSec = Math.max(0, Math.floor((Date.now() - (r.start_at || r.created_at)) / 1000));
    const mail = notifyAction(r.mail_status, r.mail_detail, '邮件');
    const wx = notifyAction(r.wx_status, r.wx_detail, '微信');
    const isDeg = r.event === 'degraded';
    return `<div class="evt ${isDeg ? 'amber' : 'red'}">
      <div class="evt-line"><span class="t">${fmtShort(r.created_at)}</span><b>${esc(r.host_name)}</b><span class="evt-act">${isDeg ? '质量劣化' : '判定掉线'}</span> <span class="evt-dur">已持续 ${fmtDur(durSec)}</span></div>
      <div class="evt-acts">${mail} ${wx}</div>
    </div>`;
  }).join('') : '<div class="evt"><span class="d">暂无掉线或劣化事件，探测引擎按设定间隔巡检</span></div>';
  // 页脚说明：显示窗口内条数，隐藏了多少条更早的
  const info = state.feed;
  const inWin = info.inWindow != null ? info.inWindow : rows.length;
  const hidden = info.hidden || 0;
  $('#feedNote').textContent = `仅显示近 24 小时的 ${inWin} 条事件`;
  $('#feedFootHint').textContent = hidden > 0
    ? `更早的 ${hidden} 条已隐藏，避免拖慢加载`
    : '更早事件已隐藏，避免拖慢加载';
}

// 事件委托绑定在不会被 innerHTML 重建的父容器上；用 closest 精确匹配按钮
$('#hostTbody').addEventListener('click', async e => {
  const op = e.target.closest('button.op[data-act]');
  if (!op) return;
  e.preventDefault();
  const id = parseInt(op.dataset.id, 10);
  const h = state.hosts.find(x => x.id === id);
  if (!h) { toast('设备数据未同步，请稍后重试'); return; }
  try {
    if (op.dataset.act === 'check') {
      op.textContent = '…';
      const r = await api(`/hosts/${id}/check`, { method: 'POST' });
      const viaLabel = { icmp: 'Ping', tcp: '端口', arp: 'ARP（无需端口）' }[r.via] || '探测';
      const latTxt = r.latency == null ? '' : `，${r.latency < 1 ? '<1' : Math.round(r.latency)} ms`;
      toast(r.ok ? `${h.name} 在线（${viaLabel}${latTxt}）` : `${h.name} 探测失败（无响应）`);
      refreshAll();
    } else if (op.dataset.act === 'pause') {
      await api(`/hosts/${id}`, { method: 'PUT', body: JSON.stringify({ ...h, paused: !h.paused }) });
      toast(h.paused ? `${h.name} 已恢复监控` : `${h.name} 已暂停监控`);
      refreshAll();
    } else if (op.dataset.act === 'edit') {
      openHostModal(h);
    } else if (op.dataset.act === 'del') {
      if (await askConfirm('删除设备', `确定删除「${h.name}」？其报警记录会保留。`)) {
        await api(`/hosts/${id}`, { method: 'DELETE' });
        toast('已删除');
        refreshAll();
      }
    }
  } catch (err) { toast('操作失败：' + err.message); }
});

// ---------- 主机弹窗 ----------
function openHostModal(h) {
  state.editingId = h ? h.id : null;
  $('#hostModalTitle').textContent = h ? '编辑主机' : '添加 IP';
  $('#mName').value = h ? h.name : '';
  $('#mHost').value = h ? h.host : '';
  // 端口：单值填 port，多端口（含逗号）填 ports。两者都参与探测，任一有响应即在线。
  $('#mPort').value = h ? portSpecOf(h) : '';
  // 编辑老设备：保留其自身的值，绝不被全局默认值覆盖。
  if (h) {
    $('#mInterval').value = h.interval_s;
    $('#mRetries').value = h.retries;
  } else {
    // 新增设备：默认值取自系统设置的全局探测参数（惰性加载）。
    // 先用内置兜底立即填上，异步拿到真实全局值后再覆盖；用户若已手动改过则不覆盖。
    $('#mInterval').value = 60;
    $('#mRetries').value = 3;
    const token = state.editingId; // 新增时为 null，用于识别弹窗是否仍停留在本次新增
    ensureDefaults().then(d => {
      if (state.editingId !== null) return;            // 期间切到了编辑，放弃填充
      $('#mInterval').value = d.interval;
      $('#mRetries').value = d.retries;
    });
  }
  $('#mGroup').value = h ? (h.grp || '') : '';
  $('#mNotify').value = h && NOTIFY_LABEL[h.notify] ? h.notify : 'default';
  $('#mSeverity').value = h && SEV_LABEL[h.severity] ? h.severity : 'warning';
  $('#mNotifyRecovery').value = h && h.notify_recovery != null ? String(h.notify_recovery) : '-1';
  $('#mMaxLatency').value = h && h.max_latency != null ? String(h.max_latency) : '-1';
  $('#mMaxLoss').value = h && h.max_loss != null ? String(h.max_loss) : '-1';
  $('#mMaintEnabled').checked = !!(h && h.maint_enabled);
  $('#mMaintStart').value = h ? (h.maint_start || '') : '';
  $('#mMaintEnd').value = h ? (h.maint_end || '') : '';
  $('#hostModal').style.display = 'flex';
  $('#mName').focus();
}
$('#mCancel').addEventListener('click', () => $('#hostModal').style.display = 'none');
$('#mSave').addEventListener('click', async () => {
  const ps = splitPortSpec($('#mPort').value);
  const body = JSON.stringify({
    name: $('#mName').value, host: $('#mHost').value,
    port: ps.port, ports: ps.ports,
    interval_s: Math.min(Math.max(+$('#mInterval').value || 60, 30), 3600), retries: +$('#mRetries').value,
    grp: $('#mGroup').value.trim(), notify: $('#mNotify').value,
    severity: $('#mSeverity').value, notify_recovery: +$('#mNotifyRecovery').value,
    max_latency: +$('#mMaxLatency').value, max_loss: +$('#mMaxLoss').value,
    maint_enabled: $('#mMaintEnabled').checked ? 1 : 0,
    maint_start: $('#mMaintStart').value, maint_end: $('#mMaintEnd').value
  });
  try {
    if (state.editingId) await api(`/hosts/${state.editingId}`, { method: 'PUT', body });
    else await api('/hosts', { method: 'POST', body });
    $('#hostModal').style.display = 'none';
    toast('已保存');
    refreshAll();
  } catch (e) { toast(e.message); }
});

// ---------- 报警记录 ----------
async function loadRecords(opts) {
  const type = $('#recFilter').value;
  try {
    // _meta=1 返回 {rows, total}：total 是真实总条数，用于分页条显示正确的页数
    const d = await api(`/records?limit=500&_meta=1${type ? '&type=' + type : ''}`, opts);
    state.records = d && d.rows ? d.rows : (Array.isArray(d) ? d : []);
    state.recordsTotal = d && d.total != null ? d.total : state.records.length;
    renderRecords();
  } catch (e) { console.error(e); }
}
function notifyCell(status, detail) {
  if (status === 'sent') return '<span class="ok">✓ 已送达</span>';
  if (status === 'failed') return `<span class="fail" title="${esc(detail || '')}">✗ 失败</span>`;
  if (status === 'skip') return `<span class="dur" title="${esc(detail || '')}">— 未发</span>`;
  return '<span class="dur">—</span>';
}
function renderRecords() {
  const tbody = $('#recTbody');
  // 用服务端返回的真实总数分页；若记录数超过单次拉取上限，提示还有更多
  const total = state.recordsTotal != null ? state.recordsTotal : state.records.length;
  const capped = total > state.records.length;
  const pg = paginate('records', state.records, '条');
  tbody.innerHTML = pg.rows.map(r => {
    const ev = r.event === 'down'
      ? '<span class="lvl down"><i></i>掉线</span>'
      : r.event === 'degraded'
        ? '<span class="lvl deg"><i></i>劣化</span>'
        : '<span class="lvl rec"><i></i>恢复</span>';
    // 只有 ended_at=0 的 down/degraded 记录才是真「进行中」；已闭合的记录显示实际时长
    const ongoing = (r.event === 'down' || r.event === 'degraded') && !(r.ended_at > 0 || r.duration_s != null);
    const dur = ongoing ? '进行中' : '已恢复';
    const durSec = ongoing
      ? Math.max(0, Math.floor((Date.now() - (r.start_at || r.created_at)) / 1000))
      : (r.duration_s || 0);
    const durText = `<span style="color:${ongoing ? 'var(--amber)' : 'var(--green)'}">${fmtDur(durSec)}</span>`;
    const resendBtn = (r.event === 'down' || r.event === 'degraded')
      ? `<button type="button" class="op" data-resend="${r.id}" title="用当前通知配置重新发送这条报警">↻ 补发</button>`
      : '<span class="dur">—</span>';
    const ackCell = r.acked
      ? `<span class="ack-yes" data-ack="${r.id}" title="点击查看/编辑">✓ 已处理</span>${r.note ? `<span class="ack-note" title="${esc(r.note)}">${esc(r.note)}</span>` : ''}`
      : `<span class="ack-no" data-ack="${r.id}" title="点击标记已处理并写备注">＋ 标记处理</span>`;
    const notifyTimes = r.notify_count ? `<span class="dur" title="已通知 ${r.notify_count} 次"> (${r.notify_count}次)</span>` : '';
    return `<tr class="${(r.event === 'down' || r.event === 'degraded') && r.created_at > Date.now() - 86400000 ? 'hl' : ''}">
      <td>${ev}</td><td>${sevHtml(r.severity)}</td><td>${esc(r.host_name)}</td>
      <td style="font-family:Consolas,monospace">${esc(r.host_addr)}</td>
      <td>${fmtTs(r.start_at)}</td><td class="dur">${dur}</td><td class="dur">${durText}</td>
      <td>${notifyCell(r.mail_status, r.mail_detail)}${notifyTimes}</td><td>${notifyCell(r.wx_status, r.wx_detail)}</td>
      <td>${ackCell}</td>
      <td style="text-align:right">${resendBtn}</td>
    </tr>`;
  }).join('');
  $('#recEmpty').style.display = state.records.length ? 'none' : 'block';
  $('#recPager').innerHTML = pg.html;
  $('#recToolInfo').textContent = `共 ${total} 条报警记录 · 每页按窗口高度自适应`
    + (capped ? `（仅载入最近 ${state.records.length} 条）` : '');
  fitRows();
}
// 设备管理筛选：名称/IP 即时搜索 + 分组选择
$('#hostFilterQ').addEventListener('input', e => { state.filter.q = e.target.value; renderHosts(); });
$('#hostFilterGrp').addEventListener('change', e => { state.filter.grp = e.target.value; renderHosts(); });
$('#hostFilterClear').addEventListener('click', () => {
  state.filter.q = ''; state.filter.grp = '';
  $('#hostFilterQ').value = ''; $('#hostFilterGrp').value = '';
  renderHosts();
});

$('#recFilter').addEventListener('change', loadRecords);
$('#btnExportCsv').addEventListener('click', () => {
  const rows = [['事件', '级别', '主机', '地址', '开始时间', '状态', '持续时间', '持续秒', '邮件状态', '微信状态', '通知次数', '已处理', '备注']];
  for (const r of state.records) {
    const ongoing = (r.event === 'down' || r.event === 'degraded') && !(r.ended_at > 0 || r.duration_s != null);
    const sec = ongoing
      ? Math.max(0, Math.floor((Date.now() - (r.start_at || r.created_at)) / 1000))
      : (r.duration_s || 0);
    rows.push([r.event, SEV_LABEL[r.severity] || '警告', r.host_name, r.host_addr, fmtTs(r.start_at), ongoing ? '进行中' : '已恢复', fmtDur(sec), sec, r.mail_status, r.wx_status, r.notify_count || 0, r.acked ? '是' : '否', r.note || '']);
  }
  const csv = '\ufeff' + rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = 'ipwatch-records.csv';
  a.click();
});
// ---------- 清除按钮：按所在表格的作用域分派 ----------
//   scope='down'  实时事件流：只清除掉线事件记录（保留恢复记录），设备配置不受影响
//   scope='all'   报警记录：清除全部报警记录（含掉线与恢复），设备配置不受影响
// 掉线主机与设备管理页不提供清除按钮：前者与事件流同源、功能重复；
// 后者管理的是设备配置，整批删除风险过高，单个设备请用每行右侧的「删除」。
async function clearByScope(scope) {
  if (scope === 'down') {
    const total = (state.feed && state.feed.total) || 0;
    const msg = `将永久删除全部 <b>${total} 条掉线事件记录</b>，<b>不可恢复</b>。<br>
                 恢复记录与设备配置不受影响。`;
    if (!await askConfirm('清除掉线事件', msg, { html: true })) return;
    try {
      const r = await api('/records/down', { method: 'DELETE' });
      toast(`已清除 ${r.deleted || 0} 条掉线记录`);
      state.page.down = 1;
      await refreshAll();
    } catch (e) {
      toast('清除失败：' + e.message);
    }
    return;
  }
  if (scope === 'all') {
    const total = (state.recordsTotal != null ? state.recordsTotal : state.records.length)
      || (state.feed && state.feed.total) || 0;
    const msg = `将永久删除全部 <b>${total} 条报警记录</b>，<b>不可恢复</b>。<br>
                 设备配置、账户与密码不受影响。`;
    if (!await askConfirm('清除全部记录', msg, { html: true })) return;
    try {
      const r = await api('/records', { method: 'DELETE' });
      toast(`已清除 ${r.deleted || 0} 条记录`);
      state.page.records = 1;
      state.page.down = 1;
      await loadRecords();
      await refreshAll();
    } catch (e) {
      toast('清除失败：' + e.message);
    }
  }
}
document.querySelectorAll('[data-clear]').forEach(btn => {
  btn.addEventListener('click', () => clearByScope(btn.dataset.clear));
});

// ---------- 用户管理 ----------
async function loadUsers() {
  try {
    const users = await api('/users');
    const tbody = $('#userTbody');
    tbody.innerHTML = users.map(u => `<tr>
      <td>${esc(u.username)}</td>
      <td class="dur">添加于 ${fmtTs(u.created_at).slice(0, 10)}</td>
      <td style="text-align:right"><span class="op" data-uid="${u.id}" data-uname="${esc(u.username)}" style="color:var(--red)">删除</span></td>
    </tr>`).join('');
    $('#userEmpty').style.display = users.length ? 'none' : 'block';
  } catch (e) { console.error(e); }
}
$('#userTbody').addEventListener('click', async e => {
  const op = e.target.closest('.op');
  if (!op) return;
  if (!await askConfirm('删除用户', `确定删除用户「${op.dataset.uname}」？`)) return;
  try { await api(`/users/${op.dataset.uid}`, { method: 'DELETE' }); toast('用户已删除'); loadUsers(); }
  catch (err) { toast('删除失败：' + err.message); }
});
$('#btnAddUser').addEventListener('click', async () => {
  const username = $('#newUserName').value.trim();
  const password = $('#newUserPass').value;
  if (!username || !password) { toast('填写用户名和密码'); return; }
  try {
    await api('/users', { method: 'POST', body: JSON.stringify({ username, password }) });
    $('#newUserName').value = ''; $('#newUserPass').value = '';
    toast(`用户「${username}」已添加，可用该账户解锁页面`);
    loadUsers();
  } catch (e) { toast('添加失败：' + e.message); }
});

// ---------- 系统备份 / 还原 ----------
$('#btnBackup').addEventListener('click', async () => {
  const el = $('#backupResult');
  try {
    el.innerHTML = '正在生成备份…';
    const data = await api('/backup');
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    const p = n => String(n).padStart(2, '0');
    const d = new Date();
    a.href = URL.createObjectURL(blob);
    a.download = `ipwatch-backup-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.json`;
    a.click();
    el.innerHTML = `<span class="ok">✓ 备份完成：${data.hosts.length} 台主机 / ${(data.records || []).length} 条记录</span>`;
  } catch (e) { el.innerHTML = `<span class="fail">备份失败：${esc(e.message)}</span>`; }
});
$('#btnRestorePick').addEventListener('click', () => $('#restoreFile').click());
$('#restoreFile').addEventListener('change', async e => {
  const f = e.target.files[0];
  if (!f) return;
  if (!await askConfirm('系统还原', `确定从「${f.name}」还原？当前的设备、记录、配置和账户将被覆盖！`)) { e.target.value = ''; return; }
  const el = $('#backupResult');
  try {
    el.innerHTML = '正在还原，请勿关闭页面…';
    const text = await f.text();
    const r = await fetch(API + '/restore', {
      credentials: 'same-origin',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': token() },
      body: text
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    const skip = d.skippedLatency ? ` · 已跳过 ${d.skippedLatency.toLocaleString()} 条旧延迟数据（曲线将重新积累）` : '';
    el.innerHTML = `<span class="ok">✓ 还原完成：${d.hosts} 台主机 / ${d.records} 条记录${skip}</span>`;
    toast('还原完成，页面即将刷新');
    setTimeout(() => location.reload(), 1500);
  } catch (err) { el.innerHTML = `<span class="fail">还原失败：${esc(err.message)}</span>`; }
  e.target.value = '';
});

// ---------- 设置加载 ----------
async function loadSettings() {
  try {
    const s = await api('/settings');
    $('#setInterval').value = s.check_interval;
    $('#setRetries').value = s.retries;
    $('#setKeepDays').value = s.keep_days;
    $('#setLatencyMs').value = s.latency_threshold_ms != null ? s.latency_threshold_ms : '0';
    $('#setLossPct').value = s.loss_threshold_pct != null ? s.loss_threshold_pct : '0';
    $('#setMailEnabled').checked = s.mail_enabled === '1';
    $('#setSmtpHost').value = s.smtp_host;
    $('#setSmtpPort').value = s.smtp_port;
    $('#setSmtpSecure').value = s.smtp_secure;
    $('#setSmtpUser').value = s.smtp_user;
    $('#setSmtpPass').value = '';
    $('#setSmtpPass').placeholder = s.smtp_pass_set ? '已设置，留空表示不修改' : '请输入 SMTP 授权码';
    $('#setMailFrom').value = s.mail_from;
    $('#setMailTo').value = s.mail_to;
    $('#setWxEnabled').checked = s.wx_enabled === '1';
    $('#setWxType').value = s.wx_type || 'serverchan';
    $('#setWxKey').value = s.wx_key;
    $('#setRepeatHours').value = s.repeat_notify_hours != null ? s.repeat_notify_hours : '0';
    $('#setNotifyRecovery').value = s.notify_on_recovery === '0' ? '0' : '1';
    $('#setIpv6Listen').checked = s.ipv6_listen === '1';
    updateIpv6State(s.ipv6_listen === '1');
    $('#setAccessPwd').value = '';
    $('#setAccessPwd').placeholder = s.access_password_set ? '已设置，留空表示不修改' : '设置后打开页面需解锁';
    $('#accessResult').innerHTML = s.access_password_set || s.user_count > 0
      ? '<span class="ok">已启用保护：访问密码' + (s.access_password_set ? '已设置' : '未设置') + '，账户 ' + s.user_count + ' 个</span>'
      : '<span class="dur">未设置任何保护，局域网内可直接访问</span>';
    // 通知渠道页顶部状态横幅：明确"测试通过"与"真实掉线会发"的区别
    const banner = $('#notifyBanner');
    if (banner) {
      const on = [];
      if (s.mail_enabled === '1') on.push('邮件');
      if (s.wx_enabled === '1') on.push('微信');
      if (on.length) {
        banner.className = 'notify-banner ok';
        banner.innerHTML = `✓ 报警通知已启用：<b>${on.join(' + ')}</b> —— 设备掉线时会自动发送（设备单独设为「不通知」的除外）。`;
      } else {
        banner.className = 'notify-banner warn';
        banner.innerHTML = '⚠ 当前<b>未启用</b>任何报警通知：即使配置正确、测试发送成功，真实掉线时也不会发邮件/微信。请打开下方开关并点「保存」。';
      }
    }
    try {
      const st = await api('/status');
      const lanUrl = st.lanUrl || '';
      $('#runtimeInfo').innerHTML = `运行环境：Node ${esc(st.node)} · 已运行 ${fmtDur(st.uptime)}<br>数据目录：${esc(st.dataDir)}`
        + `<br>开发者：梦非常浪漫`
        + `<br>开源下载地址：<a href="https://12031050.github.io/IPwatch/" target="_blank" rel="noopener">https://12031050.github.io/IPwatch/</a>`
        + `<br>内网直接访问：${lanUrl ? `<a href="${esc(lanUrl)}" target="_blank" rel="noopener">${esc(lanUrl)}</a>` : '未获取到本机局域网地址'}`;
      // ICMP 探测诊断：权限受限时明确告知用户「跨网段需填端口」，避免误以为设备掉线
      const ic = st.icmp || {};
      const el = $('#icmpWarn');
      if (el) {
        if (ic.permissionBlocked) {
          el.style.display = '';
          el.innerHTML = '⚠ <b>Ping（ICMP）探测受系统权限限制</b>：当前系统不允许本应用发送 ICMP 包，'
            + '因此<b>跨网段</b>设备必须填写端口才能探测（否则会被判定为掉线）；同网段设备不受影响。'
            + '<br>修复只需在 NAS 上执行一次（实测有效）：'
            + '<code class="cmd">sudo setcap cap_net_raw+ep /bin/ping</code>'
            + '<br><span class="dim">说明：部分 fnOS 系统丢失了 Debian 默认给 ping 的 cap_net_raw 能力，'
            + '导致普通用户无法 ping；系统升级后可能需要重新执行。</span>';
        } else {
          el.style.display = 'none';
        }
      }
    } catch (_) {}
  } catch (e) { console.error(e); }
}

function collectProbe() {
  return JSON.stringify({
    check_interval: Math.min(Math.max(+$('#setInterval').value || 60, 30), 3600),
    retries: +$('#setRetries').value,
    keep_days: +$('#setKeepDays').value,
    latency_threshold_ms: +$('#setLatencyMs').value,
    loss_threshold_pct: +$('#setLossPct').value
  });
}
function collectMail() {
  const body = {
    mail_enabled: $('#setMailEnabled').checked ? '1' : '0',
    smtp_host: $('#setSmtpHost').value.trim(),
    smtp_port: $('#setSmtpPort').value,
    smtp_secure: $('#setSmtpSecure').value,
    smtp_user: $('#setSmtpUser').value.trim(),
    mail_from: $('#setMailFrom').value.trim(),
    mail_to: $('#setMailTo').value.trim()
  };
  const pass = $('#setSmtpPass').value;
  if (pass) body.smtp_pass = pass;
  return JSON.stringify(body);
}
$('#btnSaveProbe').addEventListener('click', async () => {
  try {
    await api('/settings', { method: 'POST', body: collectProbe() });
    state.defaults = null;   // 全局参数已变，下次新增设备重新读取，避免用旧默认值
    toast('探测参数已保存，将应用于之后新增的设备');
  }
  catch (e) { toast('保存失败：' + e.message); }
});
$('#btnSaveMail').addEventListener('click', async () => {
  try { await api('/settings', { method: 'POST', body: collectMail() }); toast('邮件配置已保存'); }
  catch (e) { toast('保存失败：' + e.message); }
});
$('#btnSaveWx').addEventListener('click', async () => {
  try {
    await api('/settings', {
      method: 'POST',
      body: JSON.stringify({
        wx_enabled: $('#setWxEnabled').checked ? '1' : '0',
        wx_type: $('#setWxType').value,
        wx_key: $('#setWxKey').value.trim()
      })
    });
    toast('推送配置已保存');
  } catch (e) { toast('保存失败：' + e.message); }
});
$('#btnSavePolicy').addEventListener('click', async () => {
  const el = $('#policyResult');
  try {
    await api('/settings', {
      method: 'POST',
      body: JSON.stringify({
        repeat_notify_hours: String(Math.min(Math.max(+$('#setRepeatHours').value || 0, 0), 720)),
        notify_on_recovery: $('#setNotifyRecovery').value
      })
    });
    el.innerHTML = '<span class="ok">✓ 告警策略已保存</span>';
    toast('告警策略已保存');
  } catch (e) { el.innerHTML = `<span class="fail">保存失败：${esc(e.message)}</span>`; }
});
function updateIpv6State(on) {
  const st = $('#ipv6State');
  if (!st) return;
  st.textContent = on ? '当前：已开启（注意公网风险）' : '当前：已关闭';
  st.className = 'switch-state' + (on ? ' on' : '');
}
$('#setIpv6Listen').addEventListener('change', e => updateIpv6State(e.target.checked));
$('#btnSaveListen').addEventListener('click', async () => {
  const el = $('#listenResult');
  try {
    const on = $('#setIpv6Listen').checked;
    await api('/settings', { method: 'POST', body: JSON.stringify({ ipv6_listen: on ? '1' : '0' }) });
    updateIpv6State(on);
    el.innerHTML = on
      ? '<span class="ok">✓ 已开启 IPv6 监听，请确认防火墙已限制公网访问</span>'
      : '<span class="ok">✓ 已关闭 IPv6 监听，仅监听 IPv4</span>';
    toast(on ? 'IPv6 监听已开启，注意公网风险' : 'IPv6 监听已关闭');
  } catch (e) { el.innerHTML = `<span class="fail">保存失败：${esc(e.message)}</span>`; }
});
$('#btnSaveAccess').addEventListener('click', async () => {
  const clear = $('#setAccessClear').value.trim().toUpperCase() === 'CLR';
  const pwd = $('#setAccessPwd').value;
  if (!pwd && !clear) { toast('输入新密码，或填写 CLR 清除'); return; }
  try {
    await api('/settings', { method: 'POST', body: JSON.stringify({ access_password: clear ? '' : pwd }) });
    if (clear) { setToken(''); toast('访问密码已清除'); }
    else { const t = await api('/auth', { method: 'POST', body: JSON.stringify({ password: pwd }) }); setToken(t.token || ''); toast('访问密码已设置'); }
    $('#setAccessPwd').value = ''; $('#setAccessClear').value = '';
    $('#accessResult').innerHTML = clear ? '<span class="ok">已清除，页面不再锁定</span>' : '<span class="ok">已设置，新开页面需解锁</span>';
  } catch (e) { toast('保存失败：' + e.message); }
});
// 对所有仍掉线且未成功送达的报警补发通知
async function resendAllOffline(force) {
  const r = await api('/records/notify-all', { method: 'POST', body: JSON.stringify({ force: force ? 1 : 0 }) });
  return r;
}
$('#btnResendAll').addEventListener('click', async () => {
  const btn = $('#btnResendAll');
  const old = btn.textContent;
  btn.disabled = true; btn.textContent = '补发中…';
  try {
    const r = await resendAllOffline(true);
    toast(`已补发 ${r.done}/${r.total} 条离线报警：邮件成功 ${r.mailOk}，微信成功 ${r.wxOk}`, 5000);
    loadRecords();
  } catch (e) { toast('补发失败：' + e.message); }
  finally { btn.disabled = false; btn.textContent = old; }
});
$('#btnTestMail').addEventListener('click', async () => {
  const el = $('#testMailResult');
  el.innerHTML = '正在发送测试邮件…';
  await api('/settings', { method: 'POST', body: collectMail() });
  const r = (await api('/notify/test', { method: 'POST' })).mail;
  const enabledNote = $('#setMailEnabled').checked
    ? ''
    : '<div class="hint" style="color:var(--amber);margin-top:6px">⚠ 测试已通过，但「启用邮件通知」开关未打开——真实掉线时不会发邮件。请打开开关并保存。</div>';
  let autoNote = '';
  // 测试通过且开关已打开时，自动把当前仍掉线、尚未送达的设备一并补发
  if (r.ok && $('#setMailEnabled').checked) {
    try {
      const rr = await resendAllOffline(false);
      if (rr.done > 0) {
        autoNote = `<div class="hint" style="color:var(--green);margin-top:6px">✓ 已自动向 ${rr.done} 台仍掉线且未送达的设备补发报警邮件（成功 ${rr.mailOk} 台）。</div>`;
      }
    } catch (_) {}
  }
  el.innerHTML = (r.ok ? `<span class="ok">✓ 测试邮件已发送，请查收（${esc(r.detail)}）</span>` : `<span class="fail">✗ 发送失败：${esc(r.detail)}</span>`) + enabledNote + autoNote;
});
$('#btnTestWx').addEventListener('click', async () => {
  const el = $('#testWxResult');
  el.innerHTML = '正在发送测试推送…';
  await api('/settings', { method: 'POST', body: JSON.stringify({ wx_enabled: $('#setWxEnabled').checked ? '1' : '0', wx_type: $('#setWxType').value, wx_key: $('#setWxKey').value.trim() }) });
  const r = (await api('/notify/test', { method: 'POST' })).wx;
  const enabledNote = $('#setWxEnabled').checked
    ? ''
    : '<div class="hint" style="color:var(--amber);margin-top:6px">⚠ 测试已通过，但「启用微信推送」开关未打开——真实掉线时不会发推送。请打开开关并保存。</div>';
  el.innerHTML = (r.ok ? `<span class="ok">✓ 测试推送已发送，请在微信查收</span>` : `<span class="fail">✗ 发送失败：${esc(r.detail)}</span>`) + enabledNote;
});

// ---------- 事件委托：翻页 / 补发 / 确认 / 曲线入口 ----------
document.addEventListener('click', async e => {
  // 翻页（控件会被 innerHTML 重建，故用 document 委托）
  const pb = e.target.closest('button[data-pager]');
  if (pb && !pb.disabled) {
    const key = pb.dataset.pager;
    state.page[key] = Math.max(1, parseInt(pb.dataset.page, 10) || 1);
    if (key === 'hosts') renderHosts();
    else if (key === 'down') renderDownList();
    else if (key === 'records') renderRecords();
    return;
  }
  // 补发
  const rb = e.target.closest('button[data-resend]');
  if (rb) {
    const id = rb.dataset.resend;
    rb.disabled = true; rb.textContent = '发送中…';
    try {
      const r = await api(`/records/${id}/notify`, { method: 'POST' });
      const bits = [];
      bits.push(`邮件 ${r.mail && r.mail.ok ? '✓已送达' : '—' + (r.mail ? r.mail.detail : '')}`);
      bits.push(`推送 ${r.wx && r.wx.ok ? '✓已送达' : '—' + (r.wx ? r.wx.detail : '')}`);
      toast('补发完成：' + bits.join(' / '), 5000);
      loadRecords();
    } catch (err) {
      toast('补发失败：' + err.message);
      rb.disabled = false; rb.textContent = '↻ 补发';
    }
    return;
  }
  // 确认 / 备注
  const ab = e.target.closest('[data-ack]');
  if (ab) { openAckModal(parseInt(ab.dataset.ack, 10)); return; }
  // 延迟曲线
  const cb = e.target.closest('[data-chart]');
  if (cb) { openChart(parseInt(cb.dataset.chart, 10)); return; }
});

// ---------- 报警确认 / 备注 ----------
let ackEditingId = null;
function openAckModal(id) {
  const r = state.records.find(x => x.id === id);
  if (!r) { toast('记录数据未同步'); return; }
  ackEditingId = id;
  $('#ackTitle').textContent = r.acked ? '编辑处理记录' : '处理报警';
  $('#ackMeta').innerHTML = `${esc(r.host_name)} · ${esc(r.host_addr || '')} · ${fmtTs(r.start_at)} · ${SEV_LABEL[r.severity] || '警告'}`;
  $('#ackDone').checked = !!r.acked;
  $('#ackDoneLabel').textContent = r.acked ? '保持「已处理」状态' : '标记为已处理';
  $('#ackNote').value = r.note || '';
  $('#ackModal').style.display = 'flex';
  $('#ackNote').focus();
}
$('#ackClose').addEventListener('click', () => hideModal('ackModal'));
$('#ackCancel').addEventListener('click', () => hideModal('ackModal'));
$('#ackSave').addEventListener('click', async () => {
  try {
    await api(`/records/${ackEditingId}/ack`, {
      method: 'POST',
      body: JSON.stringify({ acked: $('#ackDone').checked, note: $('#ackNote').value, actor: 'local' })
    });
    hideModal('ackModal');
    toast('处理记录已保存');
    loadRecords();
  } catch (e) { toast('保存失败：' + e.message); }
});

// ---------- 延迟 / 丢包曲线 ----------
let chartHostId = null;
let chartThreshold = 0; // 当前查看设备的有效延迟上限（ms），0=未启用
async function openChart(hostId) {
  chartHostId = hostId;
  const h = state.hosts.find(x => x.id === hostId);
  $('#chartTitle').textContent = `延迟 / 丢包趋势 — ${h ? esc(h.name) : '#' + hostId}`;
  const defs = await ensureDefaults();
  chartThreshold = h && h.max_latency >= 0 ? h.max_latency : defs.latency;
  $('#chartModal').style.display = 'flex';
  await loadChart();
}
$('#chartClose').addEventListener('click', () => hideModal('chartModal'));
$('#chartRefresh').addEventListener('click', loadChart);
$('#chartHours').addEventListener('change', loadChart);
async function loadChart() {
  if (!chartHostId) return;
  const hours = $('#chartHours').value;
  try {
    const d = await api(`/hosts/${chartHostId}/latency?hours=${hours}`);
    const latTxt = v => v == null ? '—' : `${v < 1 ? '<1' : Number(v).toFixed(1)} ms`;
    $('#chartStats').innerHTML = `
      <div>采样点<b>${d.total}</b></div>
      <div>丢包率<span class="loss"><b>${d.lossRate}%</b></span></div>
      <div>平均延迟<b>${latTxt(d.avg)}</b></div>
      <div>最低<b>${latTxt(d.min)}</b></div>
      <div>最高<b>${latTxt(d.max)}</b></div>`;
    drawChart(d.points, hours);
  } catch (e) { $('#chartStats').innerHTML = `<span class="fail">加载失败：${esc(e.message)}</span>`; }
}
function drawChart(points, hours) {
  const svg = $('#chartSvg');
  const W = 1040, H = 360, padL = 52, padR = 16, padT = 16, padB = 30;
  const iw = W - padL - padR, ih = H - padT - padB;
  if (!points.length) {
    svg.innerHTML = '<text x="520" y="180" fill="#5b6678" font-size="16" text-anchor="middle">该时间段内暂无探测数据</text>';
    return;
  }
  const times = points.map(p => p.ts);
  const tMin = Math.min(...times), tMax = Math.max(...times);
  const latencies = points.filter(p => p.ok && p.latency != null).map(p => p.latency);
  const maxLat = Math.max(10, chartThreshold || 0, ...latencies) * 1.15;
  const x = ts => padL + (tMax === tMin ? iw / 2 : (ts - tMin) / (tMax - tMin) * iw);
  const y = lat => padT + ih - (lat / maxLat) * ih;
  const parts = [];
  // 网格线 + Y 轴刻度
  for (let i = 0; i <= 4; i++) {
    const gy = padT + ih * i / 4;
    const val = Math.round(maxLat * (1 - i / 4));
    parts.push(`<line x1="${padL}" y1="${gy}" x2="${W - padR}" y2="${gy}" stroke="#2a3547" stroke-width="1"/>`);
    parts.push(`<text x="${padL - 8}" y="${gy + 4}" fill="#5b6678" font-size="12" text-anchor="end">${val}</text>`);
  }
  // X 轴时间标签（首尾，精确到秒便于看 1 小时曲线）
  const fmtAxis = ts => { const d = new Date(ts); return `${String(d.getMonth()+1).padStart(2,'0')}/${String(d.getDate()).padStart(2,'0')} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}:${String(d.getSeconds()).padStart(2,'0')}`; };
  parts.push(`<text x="${padL}" y="${H - 8}" fill="#5b6678" font-size="12">${fmtAxis(tMin)}</text>`);
  parts.push(`<text x="${W - padR}" y="${H - 8}" fill="#5b6678" font-size="12" text-anchor="end">${fmtAxis(tMax)}</text>`);
  // 掉线点（红色竖线标记）
  for (const p of points) {
    if (!p.ok) {
      parts.push(`<line x1="${x(p.ts)}" y1="${padT}" x2="${x(p.ts)}" y2="${padT + ih}" stroke="rgba(255,77,90,.35)" stroke-width="1"/>`);
    }
  }
  // 延迟阈值虚线（启用时）
  if (chartThreshold > 0) {
    const ty = y(chartThreshold);
    parts.push(`<line x1="${padL}" y1="${ty.toFixed(1)}" x2="${W - padR}" y2="${ty.toFixed(1)}" stroke="#f5a623" stroke-width="1.2" stroke-dasharray="6 4"/>`);
    parts.push(`<text x="${W - padR - 4}" y="${(ty - 6).toFixed(1)}" fill="#f5a623" font-size="12" text-anchor="end">阈值 ${chartThreshold}ms</text>`);
  }
  // 延迟折线
  const line = points.filter(p => p.ok && p.latency != null).map((p, i) => `${i ? 'L' : 'M'}${x(p.ts).toFixed(1)},${y(p.latency).toFixed(1)}`).join(' ');
  if (line) parts.push(`<path d="${line}" fill="none" stroke="#3498db" stroke-width="2.2" stroke-linejoin="round"/>`);
  // 在线点
  for (const p of points) {
    if (p.ok && p.latency != null) parts.push(`<circle cx="${x(p.ts).toFixed(1)}" cy="${y(p.latency).toFixed(1)}" r="2.2" fill="#5dade2"/>`);
  }
  svg.innerHTML = parts.join('');
}

// ---------- 启动 ----------
(async () => {
  const ok = await authCheck();
  if (!ok) return;
  refreshAll();

  state.timer = setInterval(() => {
    if (state.locked || state.needSetup || $('#lockModal').style.display === 'flex') return;
    if (Date.now() - state.lastActivity >= IDLE_MS) { showLock(); return; }
    const opts = { autoPoll: true }; // 定时刷新不续期服务端会话，30 分钟无操作即锁定
    if (state.view === 'overview' || state.view === 'hosts') refreshAll(opts);
    if (state.view === 'records') loadRecords(opts); // 进行中的报警持续时长实时更新
  }, 10000);
})();
