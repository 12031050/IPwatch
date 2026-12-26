'use strict';
// IPwatch server —— fnOS 统一网关模式（Unix Socket）+ 本地开发模式（PORT）
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { initDb, getDb, getSetting, setSetting, cleanupRecords, healFinishedDownRecords, rebuildActiveDownRecords, ensureActiveDownRecords, listUsers, findUser, addUser, deleteUser, countUsers } = require('./lib/db');
const { Monitor, icmpDiagnostics, selfCheckIcmp } = require('./lib/monitor');
const { sendMail, sendWx } = require('./lib/notify');

const PORT = process.env.PORT || 5001;
const SOCKET_PATH = process.env.SOCKET_PATH || '';
const GATEWAY_PREFIX = process.env.GATEWAY_PREFIX || '/app/ipwatch';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');

// 解析系统默认路由所在网卡（Linux 读 /proc/net/route，零依赖、无需 sudo）。
// 多默认路由时取 metric 最小的那条，与内核选路一致。
function defaultRouteIface() {
  try {
    const lines = fs.readFileSync('/proc/net/route', 'utf8').trim().split('\n').slice(1);
    let best = null;
    for (const line of lines) {
      const f = line.trim().split(/\s+/);
      if (f.length < 8) continue;
      const [iface, dest, , flags, , , metricHex] = f;
      if (dest !== '00000000') continue;                 // 目标 0.0.0.0 即默认路由
      if (!(parseInt(flags, 16) & 0x1)) continue;        // RTF_UP
      const metric = parseInt(metricHex, 10) || 0;
      if (!best || metric < best.metric) best = { iface, metric };
    }
    return best ? best.iface : '';
  } catch (_) { return ''; }
}

// 取本机内网 IPv4，供「关于」面板显示内网直连地址（动态取自本机，不硬编码 IP）。
// 规则：① 有默认网关（默认路由）→ 取默认路由所在网卡的 IP；
// ② 无默认网关、只插一个网口 → 取该网口；
// ③ 无默认网关、插多个网口 → 按系统网卡顺序取第一个有 IPv4 的网口。
function lanAddress() {
  const ifs = os.networkInterfaces() || {};
  const candidates = [];
  for (const [name, list] of Object.entries(ifs)) {
    if (/^(lo|docker|br-|veth|virbr|tun|tap|tailscale|wg|zt)/i.test(name)) continue;
    for (const it of list || []) {
      if (it.family !== 'IPv4' || it.internal) continue;
      const a = it.address;
      const pri = /^192\.168\./.test(a) ? 3
        : (/^10\./.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a)) ? 2 : 1;
      candidates.push({ name, address: a, pri });
    }
  }
  if (!candidates.length) return '';

  const defName = defaultRouteIface();
  if (defName) {
    const onDefault = candidates.filter(c => c.name === defName);
    if (onDefault.length) {
      onDefault.sort((x, y) => y.pri - x.pri);
      return onDefault[0].address;
    }
  }
  // 无默认路由（或默认路由网卡暂无 IPv4）：保持 os.networkInterfaces() 的系统枚举顺序，
  // 单网口即该网口，多网口即第一个插好且有 IPv4 的网口，不按网段优先级重排。
  return candidates[0].address;
}

// 从 manifest 读取版本号，避免多处硬编码导致与应用实际版本不一致。
function readManifestVersion() {
  try {
    // server.js 在 <target>/server/，manifest 在 <target>/manifest → 上一级即可。
    // 注意：不能用 '../..'（那是 <target>/../manifest，实机安装布局下读不到）。
    const mf = fs.readFileSync(path.join(__dirname, '..', 'manifest'), 'utf8');
    const m = mf.match(/^\s*version\s*=\s*(\S+)/m);
    return m ? m[1] : '0.0.0';
  } catch (_) { return '0.0.0'; }
}

initDb(DATA_DIR);
cleanupRecords();

// ---------- 告警级别 / 维护窗口 工具 ----------
const SEVERITY_LABEL = { info: '提示', warning: '警告', critical: '严重' };
function sevText(s) { return SEVERITY_LABEL[s] || '警告'; }

// 判断某主机当前是否处于维护窗口内（静默告警，但仍记录状态/报警）
function inMaintenance(host) {
  if (!host || !host.maint_enabled) return false;
  const start = host.maint_start, end = host.maint_end;
  if (!start || !end) return false;
  const now = new Date();
  const mins = now.getHours() * 60 + now.getMinutes();
  const toMin = s => { const [h, m] = String(s).split(':').map(Number); return h * 60 + (m || 0); };
  const a = toMin(start), b = toMin(end);
  if (a === b) return false;
  // 跨天窗口：如 23:00-06:00
  if (a < b) return mins >= a && mins < b;
  return mins >= a || mins < b;
}

// ---------- 通知配置（掉线通知与手动补发共用） ----------
function notifyConfig() {
  return {
    smtp_host: getSetting('smtp_host'), smtp_port: getSetting('smtp_port'),
    smtp_secure: getSetting('smtp_secure'), smtp_user: getSetting('smtp_user'),
    smtp_pass: getSetting('smtp_pass'), mail_from: getSetting('mail_from'), mail_to: getSetting('mail_to'),
    wx_enabled: getSetting('wx_enabled'), wx_type: getSetting('wx_type'), wx_key: getSetting('wx_key')
  };
}

// 构造掉线通知标题/正文（首次、手动补发、重复提醒共用），带告警级别
function buildDownMessage(rec, host, mode, count) {
  const sev = rec.severity || (host && host.severity) || 'warning';
  const sevTag = `【${sevText(sev)}】`;
  const ts = new Date().toLocaleString('zh-CN');
  const downAt = new Date(rec.start_at || rec.created_at).toLocaleString('zh-CN');
  const isQuality = rec.event === 'degraded';
  const prefix = mode === 'repeat' ? `【IPwatch 重复提醒 第${count || 2}次】`
    : mode === 'resend' ? '【IPwatch 补发】' : (isQuality ? '【IPwatch 质量劣化】' : '【IPwatch 掉线】');
  const title = `${prefix}${sevTag}${rec.host_name} ${isQuality ? '质量劣化提醒' : '掉线提醒'}`;
  const modeLine = mode === 'repeat' ? `\n提醒次数：第 ${count || 2} 次（设备仍掉线）`
    : mode === 'resend' ? '\n\n—— 此条为手动补发的历史报警 ——' : '';
  const addr = rec.host_addr || (host ? (host.port ? `${host.host}:${host.port}` : host.host) : '');
  const text = `告警级别：${sevText(sev)}\n主机：${rec.host_name}（${addr}）\n掉线时间：${downAt}${modeLine}\n当前时间：${ts}\n\n—— 来自 NAS 上的 IPwatch`;
  return { title, text };
}

// 对指定报警记录重新发送通知并回写状态。
// mode: 'resend'=手动补发 | 'repeat'=持续掉线重复提醒
async function resendRecordNotify(recordId, mode) {
  mode = mode || 'resend';
  const db = getDb();
  const rec = db.prepare('SELECT * FROM records WHERE id = ?').get(recordId);
  if (!rec) return { error: '记录不存在' };
  const host = db.prepare('SELECT notify, severity FROM hosts WHERE id = ?').get(rec.host_id);
  const n = (host && host.notify) || 'default';
  const mailEnabled = getSetting('mail_enabled') === '1';
  const wxEnabled = getSetting('wx_enabled') === '1';
  const wantMail = n === 'default' ? mailEnabled : (n === 'mail' || n === 'both');
  const wantWx = n === 'default' ? wxEnabled : (n === 'wx' || n === 'both');
  const cfg = notifyConfig();
  const count = (rec.notify_count || 0) + 1;
  const { title, text } = buildDownMessage(rec, host, mode, count);
  const updates = {};
  const result = {};
  const tag = mode === 'repeat' ? '重复提醒' : '补发';
  const skipMail = n === 'none' ? '设备设为不通知' : (n === 'wx' ? '本设备仅微信通知' : '邮件通知未开启');
  const skipWx = n === 'none' ? '设备设为不通知' : (n === 'mail' ? '本设备仅邮件通知' : 'Webhook 通知未开启');
  if (wantMail) {
    const mr = await sendMail(cfg, title, text);
    updates.mail_status = mr.ok ? 'sent' : 'failed';
    updates.mail_detail = tag + '：' + mr.detail;
    result.mail = mr;
  } else {
    updates.mail_status = 'skip'; updates.mail_detail = skipMail;
    result.mail = { ok: false, detail: skipMail };
  }
  if (wantWx) {
    const wr = await sendWx(cfg, title, text);
    updates.wx_status = wr.ok ? 'sent' : 'failed';
    updates.wx_detail = tag + '：' + wr.detail;
    result.wx = wr;
  } else {
    updates.wx_status = 'skip'; updates.wx_detail = skipWx;
    result.wx = { ok: false, detail: skipWx };
  }
  // 仅当至少有一个渠道真正尝试发送时，才累加计数并更新时间戳
  if (wantMail || wantWx) {
    updates.notify_count = count;
    updates.last_notify_at = Date.now();
  }
  const sets = Object.keys(updates).map(k => `${k} = ?`).join(', ');
  db.prepare(`UPDATE records SET ${sets} WHERE id = ?`).run(...Object.values(updates), recordId);
  result.notifyCount = updates.notify_count || rec.notify_count || 0;
  return result;
}

// ---------- 通知事件处理 ----------
async function onMonitorEvent(host, event, extra) {
  const db = getDb();
  const now = new Date();
  const ts = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
  const mailEnabled = getSetting('mail_enabled') === '1';
  const wxEnabled = getSetting('wx_enabled') === '1';
  const n = host.notify || 'default';
  let wantMail = n === 'default' ? mailEnabled : (n === 'mail' || n === 'both');
  let wantWx = n === 'default' ? wxEnabled : (n === 'wx' || n === 'both');

  // ① 恢复通知开关：全局 + 每台设备（-1 跟随全局 / 1 发 / 0 不发）
  if (event === 'up' || event === 'recovered') {
    let recovery = host.notify_recovery == null ? -1 : Number(host.notify_recovery);
    const globalRecovery = getSetting('notify_on_recovery') !== '0';
    const sendRecovery = recovery === -1 ? globalRecovery : recovery === 1;
    if (!sendRecovery) { wantMail = false; wantWx = false; }
  }

  // ② 维护窗口静默：在窗口内仍记录状态/报警，但不发通知
  const maintSilent = (event === 'down' || event === 'degraded') && inMaintenance(host);
  if (maintSilent) { wantMail = false; wantWx = false; }

  const cfg = notifyConfig();
  const sev = host.severity || 'warning';
  const sevTag = `【${sevText(sev)}】`;

  let title, text;
  const addrLabel = host.port ? `${host.host}:${host.port}` : host.host;
  if (event === 'down') {
    title = `【IPwatch 掉线】${sevTag}${host.name}`;
    text = `告警级别：${sevText(sev)}\n主机：${host.name}（${addrLabel}）\n状态：探测失败，连续 ${host.fails || '?'} 次无响应\n时间：${ts}\n\n—— 来自 NAS 上的 IPwatch`;
  } else if (event === 'degraded') {
    title = `【IPwatch 质量劣化】${sevTag}${host.name}`;
    text = `告警级别：${sevText(sev)}\n主机：${host.name}（${addrLabel}）\n状态：在线但质量超过阈值\n原因：${(extra && extra.reason) || '延迟或丢包超限'}\n时间：${ts}\n\n—— 来自 NAS 上的 IPwatch`;
  } else if (event === 'recovered') {
    const mins = extra && extra.duration ? Math.round(extra.duration / 60) : 0;
    const durText = mins >= 1 ? `${mins} 分钟` : `${extra.duration || '?'} 秒`;
    title = `【IPwatch 质量恢复】${host.name}`;
    text = `主机：${host.name}（${addrLabel}）\n状态：质量指标恢复正常\n劣化时长：${durText}\n时间：${ts}\n\n—— 来自 NAS 上的 IPwatch`;
  } else {
    const mins = extra && extra.duration ? Math.round(extra.duration / 60) : 0;
    const durText = mins >= 1 ? `${mins} 分钟` : `${extra.duration || '?'} 秒`;
    title = `【IPwatch 已恢复】${host.name}`;
    text = `主机：${host.name}（${addrLabel}）\n状态：恢复在线\n掉线时长：${durText}\n时间：${ts}\n\n—— 来自 NAS 上的 IPwatch`;
  }

  const updates = {};
  const recoverySkip = (event === 'up' || event === 'recovered') && !wantMail && n !== 'none';
  const recoverySkipWx = (event === 'up' || event === 'recovered') && !wantWx && n !== 'none';
  const skipMailDetail = maintSilent ? '维护窗口内静默'
    : (recoverySkip ? '恢复通知已关闭'
    : (n === 'none' ? '设备设为不通知' : (n === 'wx' ? '本设备仅微信通知' : '邮件通知未开启')));
  const skipWxDetail = maintSilent ? '维护窗口内静默'
    : (recoverySkipWx ? '恢复通知已关闭'
    : (n === 'none' ? '设备设为不通知' : (n === 'mail' ? '本设备仅邮件通知' : 'Webhook 通知未开启')));

  if (wantMail) {
    const mr = await sendMail(cfg, title, text);
    updates.mail_status = mr.ok ? 'sent' : 'failed';
    updates.mail_detail = mr.detail;
    if (!mr.ok) console.error(`[notify] mail failed: ${mr.detail}`);
  } else {
    updates.mail_status = 'skip';
    updates.mail_detail = skipMailDetail;
  }
  if (wantWx) {
    const wr = await sendWx(cfg, title, text);
    updates.wx_status = wr.ok ? 'sent' : 'failed';
    updates.wx_detail = wr.detail;
    if (!wr.ok) console.error(`[notify] wx failed: ${wr.detail}`);
  } else {
    updates.wx_status = 'skip';
    updates.wx_detail = skipWxDetail;
  }
  // 首次掉线通知成功后，初始化通知计数（供重复提醒判断）
  if ((event === 'down' || event === 'degraded') && (wantMail || wantWx)) {
    updates.notify_count = 1;
    updates.last_notify_at = Date.now();
  }
  if (extra && extra.recordId && Object.keys(updates).length) {
    const sets = Object.keys(updates).map(k => `${k} = ?`).join(', ');
    db.prepare(`UPDATE records SET ${sets} WHERE id = ?`).run(...Object.values(updates), extra.recordId);
  }
}

const monitor = new Monitor(onMonitorEvent);
// IPWATCH_NO_MONITOR=1 时不启动探测引擎，仅供本地截图/调试使用；
// 正式运行不设置该变量，行为不变。
if (process.env.IPWATCH_NO_MONITOR !== '1') monitor.start();
// ICMP 能力自检：启动后立刻探一次，把「系统不允许发 ICMP」这类权限问题
// 暴露到界面上，而不是等到某台设备掉线了才让用户去猜原因。
setTimeout(() => { selfCheckIcmp().catch(() => {}); }, 1500);

// ---------- 持续掉线重复提醒定时器（每 1 分钟检查一次） ----------
// 对仍掉线、已启用重复提醒（repeat_notify_hours>0）的设备：距上次通知超过 N 小时则重发
function checkRepeatNotify() {
  try {
    const hours = parseInt(getSetting('repeat_notify_hours') || '0', 10) || 0;
    if (hours <= 0) return;
    // 两个渠道都没启用时无需重发
    if (getSetting('mail_enabled') !== '1' && getSetting('wx_enabled') !== '1') return;
    const db = getDb();
    const intervalMs = hours * 3600 * 1000;
    const now = Date.now();
    // 取每台当前掉线主机对应的最新一条 down 记录
    const rows = db.prepare(`
      SELECT r.* FROM records r
      JOIN hosts h ON h.id = r.host_id
      WHERE r.event = 'down' AND h.status = 'down' AND h.paused = 0
        AND r.id = (SELECT MAX(id) FROM records WHERE host_id = r.host_id AND event = 'down')
    `).all();
    for (const rec of rows) {
      const host = db.prepare('SELECT * FROM hosts WHERE id = ?').get(rec.host_id);
      if (!host || inMaintenance(host)) continue; // 维护窗口内不重复提醒
      if (host.notify === 'none') continue;        // 设备设为不通知
      const lastAt = rec.last_notify_at || rec.created_at || 0;
      if (now - lastAt >= intervalMs) {
        const count = (rec.notify_count || 1) + 1;
        console.log(`[repeat] ${host.name} 掉线已超 ${hours}h，发送第 ${count} 次提醒`);
        // 异步发送，不阻塞定时器
        resendRecordNotify(rec.id, 'repeat').catch(e => console.error('[repeat] failed:', e.message));
      }
    }
  } catch (e) { console.error('[repeat] check error:', e.message); }
}
setInterval(checkRepeatNotify, 60 * 1000);

// ---------- HTTP 基础设施 ----------
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limit = 200 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch (e) { reject(new Error('invalid json')); }
    });
    req.on('error', reject);
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

function serveStatic(res, file) {
  let fp = path.join(PUBLIC_DIR, file);
  // 目录请求自动映射到目录下的 index.html（如 /intro/ → intro/index.html）
  if (fs.existsSync(fp) && fs.statSync(fp).isDirectory()) fp = path.join(fp, 'index.html');
  if (!fp.startsWith(PUBLIC_DIR) || !fs.existsSync(fp) || !fs.statSync(fp).isFile()) {
    // SPA fallback
    const idx = path.join(PUBLIC_DIR, 'index.html');
    if (fs.existsSync(idx)) {
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store, no-cache, must-revalidate' });
      return res.end(fs.readFileSync(idx));
    }
    res.writeHead(404); return res.end('Not Found');
  }
  // 静态资源禁用缓存：否则飞牛 WebView 会沿用旧 app.js，导致升级后改动不生效
  res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream', 'Cache-Control': 'no-store, no-cache, must-revalidate' });
  res.end(fs.readFileSync(fp));
}

// ---------- API ----------
function maskEmail(v) {
  // 邮箱地址打码：只保留前 2 位 + 域名，如 12***@qq.com
  // 支持逗号/分号分隔的多个收件人，逐个打码，避免后面的地址明文泄露。
  const one = a => {
    const i = a.indexOf('@');
    if (i <= 0) return a;
    return a.slice(0, Math.min(2, i)) + '***' + a.slice(i);
  };
  const s = String(v || '');
  return s.split(/([,;，；]\s*)/).map(part => /^[,;，；]\s*$/.test(part) ? part : one(part.trim())).join('');
}

function maskSettings() {
  const keys = ['check_interval', 'retries', 'keep_days', 'mail_enabled', 'smtp_host', 'smtp_port', 'smtp_secure', 'mail_enabled', 'wx_enabled', 'wx_type', 'wx_key', 'notify_on_recovery', 'repeat_notify_hours', 'latency_threshold_ms', 'loss_threshold_pct', 'ipv6_listen'];
  const out = {};
  for (const k of keys) out[k] = getSetting(k) || '';
  // 含邮箱的字段打码显示，前端回传含 *** 的值会被忽略（保留原值）
  out.smtp_user = maskEmail(getSetting('smtp_user'));
  out.mail_from = maskEmail(getSetting('mail_from'));
  out.mail_to = maskEmail(getSetting('mail_to'));
  out.smtp_pass_set = !!(getSetting('smtp_pass') || '');
  out.access_password_set = !!(getSetting('access_password') || '');
  out.user_count = countUsers();
  return out;
}

// ---------- 访问控制（端口模式下局域网直达，提供应用级口令保护） ----------
// 两类凭证：① 访问密码（全局） ② 用户账户（用户名+密码）。任一通过即可。
// 会话只存内存：应用重启后全部失效，必须由用户重新登录；不再保留由访问密码
// 派生的固定兼容 token（它会导致重启后长期免登录）。
// 空闲超时 30 分钟：只有用户主动操作才刷新活动时间，后台自动轮询不续期。
const SESSION_IDLE_MS = 30 * 60 * 1000;
const sessionTokens = new Map(); // token -> lastActiveMs
const userHash = (u, p) => crypto.createHash('sha256').update(`ipwatch-user|${u}|${p}`).digest('hex');

function isAuthed(req) {
  const token = String(req.headers['x-auth-token'] || '');
  const last = token ? sessionTokens.get(token) : undefined;
  if (last != null) {
    const now = Date.now();
    if (now - last > SESSION_IDLE_MS) {
      sessionTokens.delete(token);
      return false;
    }
    // 后台轮询只读取数据，不算用户活动，不延长会话有效期
    if (req.headers['x-auto-poll'] !== '1') sessionTokens.set(token, now);
    return true;
  }
  // 无密码且无用户 = 不锁定
  return !getSetting('access_password') && countUsers() === 0;
}

function issueToken() {
  const t = crypto.randomBytes(32).toString('hex');
  sessionTokens.set(t, Date.now());
  return t;
}

// 定期清理空闲超时的会话，避免内存里堆积无效 token
setInterval(() => {
  const now = Date.now();
  for (const [t, last] of sessionTokens) if (now - last > SESSION_IDLE_MS) sessionTokens.delete(t);
}, 5 * 60 * 1000).unref();

function validateHost(body) {
  const name = String(body.name || '').trim().slice(0, 64);
  const host = String(body.host || '').trim().slice(0, 120);
  const portRaw = parseInt(body.port, 10);
  const port = Number.isNaN(portRaw) ? 0 : portRaw; // 留空 = 0，不用端口探测
  // 多端口候选（逗号分隔）。跨网段 + ICMP 受限时，用户可指定该设备实际开放的
  // 若干端口，任一有响应即判定在线。只允许合法端口号，最多 8 个，避免探测耗时过长。
  const ports = String(body.ports || '')
    .split(/[,，\s]+/)
    .map(s => parseInt(s, 10))
    .filter(n => Number.isInteger(n) && n >= 1 && n <= 65535)
    .filter((n, i, a) => a.indexOf(n) === i)
    .slice(0, 8)
    .join(',');
  const interval = Math.min(Math.max(parseInt(body.interval_s, 10) || 60, 30), 3600);
  const retries = parseInt(body.retries, 10) || 3;
  const grp = String(body.grp || '').trim().slice(0, 32);
  const notify = ['default', 'mail', 'wx', 'both', 'none'].includes(body.notify) ? body.notify : 'default';
  const severity = ['info', 'warning', 'critical'].includes(body.severity) ? body.severity : 'warning';
  const notifyRecovery = [-1, 0, 1].includes(Number(body.notify_recovery)) ? Number(body.notify_recovery) : -1;
  // 质量阈值三态：-1=跟随全局 0=关闭 >0=自定义（上限 60000ms / 100%）
  const normThreshold = (v, max) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < -1) return -1;
    return Math.min(Math.round(n), max);
  };
  const maxLatency = normThreshold(body.max_latency, 60000);
  const maxLoss = normThreshold(body.max_loss, 100);
  const maintEnabled = body.maint_enabled ? 1 : 0;
  const hhmm = s => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(s || '')) ? String(s) : '';
  const maintStart = hhmm(body.maint_start);
  const maintEnd = hhmm(body.maint_end);
  if (!name) return { err: '名称不能为空' };
  if (!/^([a-zA-Z0-9._-]+|\[[0-9a-fA-F:]+\])$/.test(host)) return { err: 'IP 或域名格式不正确' };
  // 端口可留空（0）：只用 Ping + ARP 判定在线，不依赖任何 TCP 端口
  if (!(port >= 0 && port <= 65535)) return { err: '端口留空或填 1-65535' };
  return {
    name, host, port, ports, interval: Math.min(Math.max(interval, 30), 3600),
    retries: Math.min(Math.max(retries, 1), 10), grp, notify,
    severity, notifyRecovery, maintEnabled, maintStart, maintEnd, maxLatency, maxLoss
  };
}

// 请求处理器：网关 socket 与 TCP 端口两个入口共用同一套路由逻辑。
// 注意：同一个 http.Server 实例不能 listen 两次（ERR_SERVER_ALREADY_LISTEN），
// 因此两个入口各自创建 server 实例，但共用这个 handler。
const handleRequest = async (req, res) => {
  try {
    let pathname = (req.url || '/').split('?')[0];
    // 统一网关前缀剥离（兼容根路径访问）
    let p = pathname;
    if (p.startsWith(GATEWAY_PREFIX)) p = p.slice(GATEWAY_PREFIX.length) || '/';
    const userid = String(req.headers['x-trim-userid'] || 'local');

    // ---- API ----
    if (p.startsWith('/api/')) {
      const route = p.slice(4); // 去掉 /api
      const method = req.method;

      // 访问口令：除登录/状态检查外全部要求携带有效 token
      const openRoutes = ['/auth', '/auth-check', '/setup-password'];
      if (!openRoutes.includes(route) && !isAuthed(req)) {
        return sendJson(res, 401, { error: '需要访问密码' });
      }

      if (route === '/auth-check' && method === 'GET') {
        const locked = !!getSetting('access_password') || countUsers() > 0;
        const needSetup = !locked; // 从未设过密码/账户 → 前端引导首次设置
        return sendJson(res, 200, { locked, needSetup, authed: isAuthed(req) });
      }

      if (route === '/setup-password' && method === 'POST') {
        // 仅在尚未设置任何凭证时允许初始化，防止被重复调用改密码
        if (getSetting('access_password') || countUsers() > 0) return sendJson(res, 409, { error: '访问密码已初始化，请到系统设置修改' });
        const body = await readBody(req);
        const pwd = String(body.password || '');
        if (pwd.length < 4) return sendJson(res, 400, { error: '密码至少 4 位' });
        setSetting('access_password', pwd);
        setSetting('auth_setup_done', '1');
        return sendJson(res, 200, { ok: true, token: issueToken() });
      }

      if (route === '/auth' && method === 'POST') {
        const body = await readBody(req);
        const username = String(body.username || '').trim();
        const password = String(body.password || '');
        // ① 用户账户登录
        if (username) {
          const u = findUser(username);
          if (u && u.pass_hash === userHash(username, password)) {
            return sendJson(res, 200, { ok: true, token: issueToken(), user: username });
          }
          return sendJson(res, 403, { error: '用户名或密码错误' });
        }
        // ② 访问密码登录（兼容原模式）
        const pwd = getSetting('access_password');
        if (!pwd && countUsers() === 0) return sendJson(res, 200, { ok: true, token: '' });
        if (pwd && password === pwd) return sendJson(res, 200, { ok: true, token: issueToken() });
        return sendJson(res, 403, { error: '密码错误' });
      }

      // ---- 用户管理 ----
      if (route === '/users' && method === 'GET') {
        return sendJson(res, 200, listUsers().map(u => ({ ...u, pass_hash: undefined })));
      }
      if (route === '/users' && method === 'POST') {
        const body = await readBody(req);
        const username = String(body.username || '').trim().slice(0, 32);
        const password = String(body.password || '');
        if (!/^[a-zA-Z0-9_\u4e00-\u9fa5-]{1,32}$/.test(username)) return sendJson(res, 400, { error: '用户名限 1-32 位（中文/字母/数字/_/-）' });
        if (password.length < 4) return sendJson(res, 400, { error: '密码至少 4 位' });
        if (findUser(username)) return sendJson(res, 400, { error: '用户名已存在' });
        addUser(username, userHash(username, password));
        return sendJson(res, 200, { ok: true });
      }
      const userIdMatch = route.match(/^\/users\/(\d+)$/);
      if (userIdMatch && method === 'DELETE') {
        deleteUser(parseInt(userIdMatch[1], 10));
        return sendJson(res, 200, { ok: true });
      }

      if (route === '/status' && method === 'GET') {
        // 版本号从 manifest 读取，避免硬编码导致与应用实际版本不一致。
        const appVersion = readManifestVersion();
        return sendJson(res, 200, {
          app: 'IPwatch', version: appVersion, node: process.version,
          uptime: Math.round(process.uptime()),
          // 只返回数据目录的末级名称，不暴露完整服务器路径
          dataDir: path.basename(DATA_DIR) || DATA_DIR,
          // 内网直连地址，动态取自本机局域网 IPv4 + 服务端口
          lanUrl: (() => { const ip = lanAddress(); return ip ? `http://${ip}:${PORT}/` : ''; })(),
          // ICMP 探测诊断：权限受限时前端提示「跨网段需填端口」，而不是让用户误以为设备掉线
          icmp: icmpDiagnostics(),
          user: userid
        });
      }

      if (route === '/summary' && method === 'GET') {
        const db = getDb();
        // 自愈：今日报警数从 records 统计，需保证仍掉线的设备有记录
        ensureActiveDownRecords();
        const total = db.prepare('SELECT COUNT(*) c FROM hosts').get().c;
        const up = db.prepare("SELECT COUNT(*) c FROM hosts WHERE status = 'up'").get().c;
        const down = db.prepare("SELECT COUNT(*) c FROM hosts WHERE status = 'down'").get().c;
        const paused = db.prepare('SELECT COUNT(*) c FROM hosts WHERE paused = 1').get().c;
        const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
        const todayAlerts = db.prepare("SELECT COUNT(*) c FROM records WHERE event = 'down' AND created_at >= ?").get(dayStart.getTime()).c;
        const degraded = db.prepare("SELECT COUNT(*) c FROM hosts WHERE status = 'up' AND quality = 1").get().c;
        return sendJson(res, 200, { total, up, down, paused, todayAlerts, degraded });
      }

      if (route === '/hosts' && method === 'GET') {
        const rows = getDb().prepare('SELECT * FROM hosts ORDER BY id').all();
        return sendJson(res, 200, rows);
      }

      if (route === '/hosts' && method === 'POST') {
        const body = await readBody(req);
        const v = validateHost(body);
        if (v.err) return sendJson(res, 400, { error: v.err });
        const r = getDb().prepare(
          'INSERT INTO hosts (name, host, port, ports, interval_s, retries, grp, notify, severity, notify_recovery, maint_enabled, maint_start, maint_end, creator, created_at, max_latency, max_loss) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(v.name, v.host, v.port, v.ports, v.interval, v.retries, v.grp, v.notify, v.severity, v.notifyRecovery, v.maintEnabled, v.maintStart, v.maintEnd, userid, Date.now(), v.maxLatency, v.maxLoss);
        return sendJson(res, 200, { id: r.lastInsertRowid });
      }

      // 批量导入监控设备：mode=append（追加，跳过同名同 IP）| replace（先清空再导入）
      if (route === '/hosts/batch' && method === 'POST') {
        const body = await readBody(req);
        const list = Array.isArray(body.hosts) ? body.hosts : [];
        const mode = body.mode === 'replace' ? 'replace' : 'append';
        const db = getDb();
        const ins = db.prepare(
          'INSERT INTO hosts (name, host, port, ports, interval_s, retries, grp, notify, severity, notify_recovery, maint_enabled, maint_start, maint_end, creator, created_at, max_latency, max_loss) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        // 追加模式遇到同名同 IP 时更新其配置字段（探测状态/失败次数不动），
        // 这样「导出 CSV → 表格里改 → 再导入」的批量编辑流程才会生效。
        const upd = db.prepare(
          'UPDATE hosts SET name=?, port=?, ports=?, interval_s=?, retries=?, grp=?, notify=?, severity=?, notify_recovery=?, maint_enabled=?, maint_start=?, maint_end=?, max_latency=?, max_loss=? WHERE id=?'
        );
        const result = { added: 0, updated: 0, skipped: 0, invalid: 0, errors: [] };
        // node:sqlite 没有 transaction() 包装，用显式 BEGIN/COMMIT/ROLLBACK（与 /restore 一致）
        db.exec('BEGIN IMMEDIATE');
        try {
          if (mode === 'replace') db.prepare('DELETE FROM hosts').run();
          const byKey = new Map();
          if (mode === 'append') {
            for (const h of db.prepare('SELECT id, name, host FROM hosts').all()) byKey.set(h.name + '|' + h.host, h.id);
          }
          for (const item of list) {
            const v = validateHost(item);
            if (v.err) { result.invalid++; if (result.errors.length < 10) result.errors.push(v.err); continue; }
            const key = v.name + '|' + v.host;
            const existId = mode === 'append' ? byKey.get(key) : null;
            if (existId != null) {
              upd.run(v.name, v.port, v.ports, v.interval, v.retries, v.grp, v.notify, v.severity, v.notifyRecovery, v.maintEnabled, v.maintStart, v.maintEnd, v.maxLatency, v.maxLoss, existId);
              result.updated++;
              continue;
            }
            ins.run(v.name, v.host, v.port, v.ports, v.interval, v.retries, v.grp, v.notify, v.severity, v.notifyRecovery, v.maintEnabled, v.maintStart, v.maintEnd, userid, Date.now(), v.maxLatency, v.maxLoss);
            byKey.set(key, -1);
            result.added++;
          }
          db.exec('COMMIT');
          return sendJson(res, 200, result);
        } catch (e) {
          try { db.exec('ROLLBACK'); } catch (_) {}
          return sendJson(res, 500, { error: String(e.message || e) });
        }
      }

      const hostIdMatch = route.match(/^\/hosts\/(\d+)(\/check)?$/);
      if (hostIdMatch) {
        const id = parseInt(hostIdMatch[1], 10);
        const db = getDb();
        const host = db.prepare('SELECT * FROM hosts WHERE id = ?').get(id);
        if (!host) return sendJson(res, 404, { error: '主机不存在' });

        if (hostIdMatch[2] === '/check' && method === 'POST') {
          const r = await monitor.probeOnce(host);
          const fresh = db.prepare('SELECT last_latency, last_check FROM hosts WHERE id = ?').get(id);
          return sendJson(res, 200, { ...r, ...fresh });
        }
        if (method === 'PUT') {
          const body = await readBody(req);
          const v = validateHost(body);
          if (v.err) return sendJson(res, 400, { error: v.err });
          const paused = body.paused !== undefined ? (body.paused ? 1 : 0) : host.paused;
          db.prepare('UPDATE hosts SET name = ?, host = ?, port = ?, ports = ?, interval_s = ?, retries = ?, grp = ?, notify = ?, severity = ?, notify_recovery = ?, maint_enabled = ?, maint_start = ?, maint_end = ?, paused = ?, max_latency = ?, max_loss = ? WHERE id = ?')
            .run(v.name, v.host, v.port, v.ports, v.interval, v.retries, v.grp, v.notify, v.severity, v.notifyRecovery, v.maintEnabled, v.maintStart, v.maintEnd, paused, v.maxLatency, v.maxLoss, id);
          return sendJson(res, 200, { ok: true });
        }
        if (method === 'DELETE') {
          db.prepare('DELETE FROM hosts WHERE id = ?').run(id);
          return sendJson(res, 200, { ok: true });
        }
      }

      if (route === '/records' && method === 'GET') {
        const url = new URL(req.url, 'http://x');
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '100', 10) || 100, 500);
        const type = url.searchParams.get('type');
        const db = getDb();
        // 自愈：仍处于掉线状态的设备若缺少活动记录则补写，
        // 避免「掉线主机」有设备而「报警记录」空白
        ensureActiveDownRecords();
        let rows, total;
        if (['down', 'up', 'degraded', 'recovered'].includes(type)) {
          rows = db.prepare('SELECT * FROM records WHERE event = ? ORDER BY created_at DESC LIMIT ?').all(type, limit);
          total = db.prepare('SELECT COUNT(*) c FROM records WHERE event = ?').get(type).c;
        } else {
          rows = db.prepare('SELECT * FROM records ORDER BY created_at DESC LIMIT ?').all(limit);
          total = db.prepare('SELECT COUNT(*) c FROM records').get().c;
        }
        // 带 _meta=1 时返回对象形式（rows + total），供前端分页显示真实总数
        if (url.searchParams.get('_meta') === '1') return sendJson(res, 200, { rows, total });
        return sendJson(res, 200, rows);
      }

      if (route === '/records' && method === 'DELETE') {
        const db = getDb();
        const n = db.prepare('SELECT COUNT(*) c FROM records').get().c;
        db.prepare('DELETE FROM records').run();
        // 清空历史不等于抹掉「此刻仍在掉线」：为仍处于 down 的设备补写记录，
        // 否则掉线主机列表与报警记录会自相矛盾（前者有设备、后者空白）。
        const restored = rebuildActiveDownRecords();
        return sendJson(res, 200, { ok: true, deleted: n, restored });
      }

      // 只清除掉线事件（实时事件流作用域）：
      // 保留恢复(up)记录，不影响设备配置与其它表的数据。
      if (route === '/records/down' && method === 'DELETE') {
        const db = getDb();
        const n = db.prepare("SELECT COUNT(*) c FROM records WHERE event IN ('down','degraded')").get().c;
        db.prepare("DELETE FROM records WHERE event IN ('down','degraded')").run();
        // 同上：仍处于掉线状态的设备要留在事件流里
        const restored = rebuildActiveDownRecords();
        return sendJson(res, 200, { ok: true, deleted: n, restored });
      }

      // 实时事件流：只返回近 24 小时内的掉线事件。
      // 过滤放在 SQL 层，服务端本就无需把更早的历史读进内存再丢弃，
      // 事件量大时能显著降低查询与传输开销。
      if (route === '/feed' && method === 'GET') {
        const url = new URL(req.url, 'http://x');
        const hours = Math.min(Math.max(parseInt(url.searchParams.get('hours') || '24', 10) || 24, 1), 24 * 30);
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '200', 10) || 200, 500);
        const db = getDb();
        // 自愈：事件流只显示掉线事件，同样需要保证仍掉线的设备有记录
        ensureActiveDownRecords();
        const since = Date.now() - hours * 3600 * 1000;
        const rows = db.prepare(
          "SELECT * FROM records WHERE event IN ('down','degraded') AND created_at >= ? ORDER BY created_at DESC LIMIT ?"
        ).all(since, limit);
        const inWindow = db.prepare(
          "SELECT COUNT(*) c FROM records WHERE event IN ('down','degraded') AND created_at >= ?"
        ).get(since).c;
        const total = db.prepare("SELECT COUNT(*) c FROM records WHERE event IN ('down','degraded')").get().c;
        return sendJson(res, 200, {
          rows,
          inWindow,          // 时间窗口内的掉线事件数
          total,             // 全部掉线事件数（含更早的）
          hidden: Math.max(0, total - inWindow),  // 因超出时间窗口被隐藏的条数
          hours
        });
      }

      // 手动补发指定记录的通知（历史记录 / 验证通知关联）
      const recNotifyMatch = route.match(/^\/records\/(\d+)\/notify$/);
      if (recNotifyMatch && method === 'POST') {
        const id = parseInt(recNotifyMatch[1], 10);
        const result = await resendRecordNotify(id);
        if (result.error) return sendJson(res, 404, result);
        return sendJson(res, 200, result);
      }

      // 补发全部仍掉线且未成功送达的报警（一键补发 / 配置邮件后自动补发）
      if (route === '/records/notify-all' && method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        // 默认只补发"仍掉线且未成功送达"的记录；force=1 时补发全部掉线记录
        const force = body && body.force === 1;
        const db = getDb();
        let rows;
        if (force) {
          rows = db.prepare("SELECT id FROM records WHERE event = 'down' ORDER BY id DESC").all();
        } else {
          rows = db.prepare(
            "SELECT id FROM records WHERE event = 'down' AND (mail_status IS NULL OR mail_status != 'sent' OR wx_status IS NULL OR wx_status != 'sent') ORDER BY id DESC"
          ).all();
        }
        let mailOk = 0, wxOk = 0, done = 0;
        for (const row of rows) {
          try {
            const r = await resendRecordNotify(row.id);
            if (r.mail && r.mail.ok) mailOk++;
            if (r.wx && r.wx.ok) wxOk++;
            done++;
          } catch (e) { console.error('[notify-all] record', row.id, e.message); }
        }
        return sendJson(res, 200, { total: rows.length, done, mailOk, wxOk });
      }

      // 报警记录：确认 / 取消确认 + 处理备注
      const recAckMatch = route.match(/^\/records\/(\d+)\/ack$/);
      if (recAckMatch && method === 'POST') {
        const id = parseInt(recAckMatch[1], 10);
        const body = await readBody(req);
        const db = getDb();
        const rec = db.prepare('SELECT id FROM records WHERE id = ?').get(id);
        if (!rec) return sendJson(res, 404, { error: '记录不存在' });
        const acked = body.acked ? 1 : 0;
        const note = String(body.note || '').slice(0, 500);
        const actor = body.actor || userid || 'local';
        if (acked) {
          db.prepare('UPDATE records SET acked = 1, ack_by = ?, ack_at = ?, note = ? WHERE id = ?')
            .run(actor, Date.now(), note, id);
        } else {
          db.prepare('UPDATE records SET acked = 0, ack_by = ?, ack_at = 0, note = ? WHERE id = ?')
            .run('', note, id);
        }
        return sendJson(res, 200, { ok: true });
      }

      // 延迟 / 丢包历史曲线：GET /hosts/:id/latency?hours=24
      const latencyMatch = route.match(/^\/hosts\/(\d+)\/latency$/);
      if (latencyMatch && method === 'GET') {
        const id = parseInt(latencyMatch[1], 10);
        const url = new URL(req.url, 'http://x');
        const hours = Math.min(Math.max(parseInt(url.searchParams.get('hours') || '24', 10) || 24, 1), 720);
        const since = Date.now() - hours * 3600 * 1000;
        const db = getDb();
        const rows = db.prepare(
          'SELECT ts, latency, ok FROM latency_history WHERE host_id = ? AND ts >= ? ORDER BY ts ASC'
        ).all(id, since);
        const total = rows.length;
        const failed = rows.filter(r => !r.ok).length;
        const okRows = rows.filter(r => r.ok && r.latency != null);
        // 全程 ARP（无 RTT）或无采样时返回 null，前端显示 —，避免误报 0 ms
        const avg = okRows.length ? +okRows.reduce((s, r) => s + r.latency, 0) / okRows.length : null;
        const max = okRows.length ? Math.max(...okRows.map(r => r.latency)) : null;
        const min = okRows.length ? Math.min(...okRows.map(r => r.latency)) : null;
        return sendJson(res, 200, { points: rows, total, failed, lossRate: total ? +(failed / total * 100).toFixed(1) : 0, avg, max, min, hours });
      }

      if (route === '/settings' && method === 'GET') {
        return sendJson(res, 200, maskSettings());
      }

      if (route === '/settings' && method === 'POST') {
        const body = await readBody(req);
        const allowed = ['check_interval', 'retries', 'keep_days', 'mail_enabled', 'smtp_host', 'smtp_port', 'smtp_secure', 'smtp_user', 'mail_from', 'mail_to', 'wx_enabled', 'wx_type', 'wx_key', 'notify_on_recovery', 'repeat_notify_hours', 'latency_threshold_ms', 'loss_threshold_pct', 'ipv6_listen'];
        const prevV6 = getSetting('ipv6_listen') === '1';
        for (const k of allowed) {
          // 含 *** 的打码值 = 前端未修改，保留原值
          if (body[k] !== undefined && !String(body[k]).includes('***')) {
            let val = k === 'ipv6_listen' ? (String(body[k]) === '1' ? '1' : '0') : body[k];
            if (k === 'check_interval') val = String(Math.min(Math.max(parseInt(val, 10) || 60, 30), 3600));
            setSetting(k, val);
          }
        }
        // IPv6 监听开关变化时热切换端口监听，无需重启应用
        if (prevV6 !== (getSetting('ipv6_listen') === '1')) {
          setTimeout(() => { applyPortListeners().catch(e => console.error('[server] port switch error:', e.message)); }, 500).unref();
        }
        // 密码：空字符串表示不修改
        if (typeof body.smtp_pass === 'string' && body.smtp_pass.length > 0) setSetting('smtp_pass', body.smtp_pass);
        // 访问密码：显式传空串表示清除，非空则更新
        if (typeof body.access_password === 'string') {
          if (body.access_password.length > 0) setSetting('access_password', body.access_password);
          else setSetting('access_password', '');
        }
        return sendJson(res, 200, { ok: true });
      }

      if (route === '/notify/test' && method === 'POST') {
        const cfg = {
          smtp_host: getSetting('smtp_host'), smtp_port: getSetting('smtp_port'),
          smtp_secure: getSetting('smtp_secure'), smtp_user: getSetting('smtp_user'),
          smtp_pass: getSetting('smtp_pass'), mail_from: getSetting('mail_from'), mail_to: getSetting('mail_to'),
          wx_type: getSetting('wx_type'), wx_key: getSetting('wx_key')
        };
        const now = new Date().toLocaleString('zh-CN');
        const mail = await sendMail(cfg, '【IPwatch】测试邮件', `这是一条测试通知。\n时间：${now}\n\n—— 来自 NAS 上的 IPwatch`);
        const wx = await sendWx(cfg, '【IPwatch】测试推送', `这是一条测试通知。\n时间：${now}\n\n—— 来自 NAS 上的 IPwatch`);
        return sendJson(res, 200, { mail, wx });
      }

      // ---- 系统备份 / 还原 ----
      if (route === '/backup' && method === 'GET') {
        const db = getDb();
        // 备份只含「丢了不可恢复」的核心数据：配置、设备、账户、报警记录。
        // 延迟历史是可再生的过程数据（恢复后重新探测即有），占体积 99.8%，
        // 上百台时会膨胀到近 1GB 并撑爆还原接口，因此从 v3 起不再写入备份。
        const data = {
          app: 'ipwatch', backup_version: 3,
          exported_at: Date.now(),
          settings: Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map(r => [r.key, r.value])),
          hosts: db.prepare('SELECT * FROM hosts ORDER BY id').all(),
          records: db.prepare('SELECT * FROM records ORDER BY id').all(),
          users: db.prepare('SELECT username, pass_hash, created_at FROM users ORDER BY id').all()
        };
        return sendJson(res, 200, data);
      }
      if (route === '/restore' && method === 'POST') {
        const body = await readBody(req, 50 * 1024 * 1024); // 备份文件最大 50MB
        if (body.app !== 'ipwatch' || !Array.isArray(body.hosts)) return sendJson(res, 400, { error: '不是有效的 IPwatch 备份文件' });
        const db = getDb();
        // v2 及更早备份含 latency，v3 起不再备份。旧备份里的延迟历史直接跳过：
        // 它占体积 99.8%、是还原卡死白屏的根因，且恢复后重新探测即可再生，不影响数据完整性。
        const skippedLatency = Array.isArray(body.latency) ? body.latency.length : 0;
        // 全量还原放进单个事务：避免数十万条逐条自动提交把事件循环卡死数分钟（页面白屏根因）。
        // 事务内批量插入从分钟级降到亚秒级，且失败可整体回滚，不会留下半截数据。
        db.exec('BEGIN IMMEDIATE');
        try {
          db.exec('DELETE FROM records; DELETE FROM hosts; DELETE FROM users; DELETE FROM settings; DELETE FROM latency_history;');
          if (body.settings && typeof body.settings === 'object') {
            const ins = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
            for (const [k, v] of Object.entries(body.settings)) ins.run(k, String(v));
          }
          const ih = db.prepare('INSERT INTO hosts (id, name, host, port, interval_s, retries, grp, notify, severity, notify_recovery, maint_enabled, maint_start, maint_end, paused, status, fails, last_change, last_latency, last_check, creator, created_at, max_latency, max_loss, quality, quality_since) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
          for (const h of body.hosts) ih.run(h.id, h.name, h.host, h.port, h.interval_s, h.retries, h.grp || '', h.notify || 'default', h.severity || 'warning', h.notify_recovery == null ? -1 : h.notify_recovery, h.maint_enabled || 0, h.maint_start || '', h.maint_end || '', h.paused, h.status, h.fails, h.last_change, h.last_latency, h.last_check, h.creator, h.created_at, h.max_latency == null ? -1 : h.max_latency, h.max_loss == null ? -1 : h.max_loss, h.quality || 0, h.quality_since || 0);
          const ir = db.prepare('INSERT INTO records (id, host_id, host_name, host_addr, event, start_at, created_at, duration_s, mail_status, mail_detail, wx_status, wx_detail, severity, acked, ack_by, ack_at, note, notify_count, last_notify_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
          for (const r of (body.records || [])) ir.run(r.id, r.host_id, r.host_name, r.host_addr, r.event, r.start_at, r.created_at, r.duration_s, r.mail_status, r.mail_detail, r.wx_status, r.wx_detail, r.severity || '', r.acked || 0, r.ack_by || '', r.ack_at || 0, r.note || '', r.notify_count || 0, r.last_notify_at || 0);
          const iu = db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)');
          for (const u of (body.users || [])) iu.run(u.username, u.pass_hash, u.created_at);
          db.exec('COMMIT');
        } catch (e) {
          try { db.exec('ROLLBACK'); } catch (_) {}
          throw e;
        }
        // 还原后同步自增序号，避免新记录 ID 冲突
        db.exec("UPDATE sqlite_sequence SET seq = (SELECT MAX(id) FROM hosts) WHERE name = 'hosts';" +
                "UPDATE sqlite_sequence SET seq = (SELECT MAX(id) FROM records) WHERE name = 'records';" +
                "UPDATE sqlite_sequence SET seq = (SELECT MAX(id) FROM latency_history) WHERE name = 'latency_history';");
        healFinishedDownRecords();
        cleanupRecords();
        return sendJson(res, 200, {
          ok: true,
          hosts: body.hosts.length,
          records: (body.records || []).length,
          skippedLatency
        });
      }

      return sendJson(res, 404, { error: 'unknown api route' });
    }

    // ---- 静态资源 ----
    if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
    if (p === '/' || p === '/index.html') return serveStatic(res, 'index.html');
    return serveStatic(res, p.replace(/^\/+/, ''));
  } catch (e) {
    console.error('[server]', e.message);
    try { sendJson(res, 500, { error: e.message }); } catch (_) {}
  }
};

// ---------- 启动 ----------
process.on('SIGTERM', () => { monitor.stop(); process.exit(0); });
process.on('SIGINT', () => { monitor.stop(); process.exit(0); });

// TCP 端口监听：默认仅绑定 IPv4（0.0.0.0），避免 [::]:5210 双栈监听把服务直接暴露到公网 IPv6。
// 若确有 IPv6 访问需求，可在「系统设置」显式开启 ipv6_listen（默认 0），
// 届时会额外以 ipv6Only 方式监听 [::]:PORT，并提示公网暴露风险。
let portServer6 = null;

function closeServer(s) {
  return new Promise(resolve => {
    if (!s || !s.listening) return resolve();
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    try { s.close(finish); if (s.closeIdleConnections) s.closeIdleConnections(); } catch (_) { finish(); }
    // 兜底：若长连接迟迟不释放，强制断开全部连接，确保旧监听真正关闭后再 bind 新监听
    setTimeout(() => {
      try { if (s.closeAllConnections) s.closeAllConnections(); } catch (_) {}
      finish();
    }, 600);
  });
}

// IPv4 监听始终固定为 0.0.0.0，热切换时完全不动它，避免重复 bind 同一地址。
function startPortListeners() {
  const v4 = http.createServer(handleRequest);
  v4.on('error', e => {
    console.error(`[server] IPv4 listen error: ${e.message}`);
    if (e.code === 'EADDRINUSE') console.error(`[server] port ${PORT} is occupied; stop the conflicting process or change service_port.`);
    process.exit(1);
  });
  v4.listen(PORT, '0.0.0.0', () => {
    console.log(`IPwatch fallback port listening on 0.0.0.0:${PORT}${GATEWAY_PREFIX}`);
  });
}

// IPv6 为可选叠加监听，默认关闭；按需启停，不影响 IPv4 与 Unix Socket 网关。
async function applyPortListeners() {
  const wantV6 = getSetting('ipv6_listen') === '1';
  const old = portServer6;
  portServer6 = null;
  await closeServer(old);
  if (!wantV6) {
    console.log('IPwatch IPv6 port listener disabled');
    return;
  }
  const v6 = http.createServer(handleRequest);
  v6.on('error', e => console.error(`[server] IPv6 listen error: ${e.message}`));
  portServer6 = v6;
  await new Promise(resolve => {
    v6.once('error', resolve);
    v6.listen(PORT, '::', { ipv6Only: true }, () => {
      console.log(`IPwatch IPv6 port listening on [::]:${PORT}${GATEWAY_PREFIX}`);
      resolve();
    });
  });
}

// 同时提供两个入口，互为兜底：
// ① Unix Socket —— 统一网关转发（/app/ipwatch）。同域路径，反向代理/内网穿透能正确转发，
//    远程访问不会出现 iframe 加载内网地址失败导致的灰屏。
// ② TCP 端口 —— 保留直连能力（http://<nas-ip>:5210/app/ipwatch），
//    供网关异常时排查、或用户用 IP+端口直接访问；默认仅 IPv4，公网 IPv6 需手动开启。
// 两个入口必须用不同的 http.Server 实例（同一实例 listen 两次会抛
// ERR_SERVER_ALREADY_LISTEN），但共用 handleRequest 路由逻辑。
if (SOCKET_PATH) {
  try { fs.rmSync(SOCKET_PATH, { force: true }); } catch (_) {}
  const gwServer = http.createServer(handleRequest);
  gwServer.listen(SOCKET_PATH, () => {
    console.log(`IPwatch server listening on ${SOCKET_PATH} (gateway: ${GATEWAY_PREFIX})`);
    console.log(`data dir: ${DATA_DIR}`);
  });
  // 网关转发进程可能属不同用户，放开 socket 权限
  setInterval(() => { try { fs.chmodSync(SOCKET_PATH, 0o666); } catch (_) {} }, 3000).unref();
}
startPortListeners();
applyPortListeners().catch(e => console.error('[server] IPv6 switch failed:', e.message));
