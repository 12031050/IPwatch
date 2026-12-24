'use strict';
// monitor.js —— 主机在线探测引擎：ICMP Ping → TCP（含 RST 判活）→ 同网段 ARP 兜底
// 端口可留空：port=0 时不做 TCP 探测，仅用 Ping / ARP 判定在线，满足"只有 IP 也要能检测"的场景
const net = require('net');
const fs = require('fs');
const os = require('os');
const dgram = require('dgram');
const { spawn } = require('child_process');
const { getDb, getSetting } = require('./db');

const PROBE_TIMEOUT_MS = 3000;
const PING_TIMEOUT_MS = 1500;
const ARP_TIMEOUT_MS = 900;
let pingUnavailable = false; // 系统无 ping 命令时停用 ICMP，避免每轮无用开销

// 记录一次探测结果到延迟历史（用于趋势曲线 / 丢包率）
function recordLatency(db, hostId, ok, latency) {
  try {
    db.prepare('INSERT INTO latency_history (host_id, ts, latency, ok) VALUES (?, ?, ?, ?)')
      .run(hostId, Date.now(), ok ? latency : null, ok ? 1 : 0);
  } catch (_) { /* 历史表缺失等异常不应影响主探测流程 */ }
}

// 质量阈值生效值：设备级 -1=跟随全局，0=关闭，>0=自定义
function qualityThresholds(h) {
  const pick = (v, setting, max) => {
    const n = Number(v);
    const eff = n >= 0 ? n : (parseInt(getSetting(setting) || '0', 10) || 0);
    return Math.min(Math.max(eff, 0), max);
  };
  const latencyMs = pick(h.max_latency, 'latency_threshold_ms', 60000);
  const lossPct = pick(h.max_loss, 'loss_threshold_pct', 100);
  return { latencyMs, lossPct, enabled: latencyMs > 0 || lossPct > 0 };
}

// 最近 N 次探测的丢包率（%）；采样不足 5 次时返回 0，避免刚添加设备就误报
function recentLossRate(db, hostId, window = 10) {
  try {
    const rows = db.prepare('SELECT ok FROM latency_history WHERE host_id = ? ORDER BY id DESC LIMIT ?').all(hostId, window);
    if (rows.length < 5) return { pct: 0, total: rows.length };
    const lost = rows.filter(r => !r.ok).length;
    return { pct: Math.round(lost / rows.length * 100), total: rows.length };
  } catch (_) { return { pct: 0, total: 0 }; }
}

// 关闭某台设备当前未结束的 degraded 记录（与 down 记录的闭合方式一致）
function closeOpenDegraded(db, hostId, now, duration) {
  db.prepare(
    "UPDATE records SET ended_at=?, duration_s=? WHERE event='degraded' AND host_id=? AND ended_at=0"
  ).run(now, Math.max(1, Math.round(duration / 1000)), hostId);
}

// TCP 探测：connect 成功 = 在线；ECONNREFUSED/ECONNRESET（主机回 RST）= 端口没开但主机在线；
// 只有超时/网络不可达才算失败。这样门禁机、摄像头等"没有配的端口"也不会被误判掉线。
//
// 支持多个候选端口（逗号分隔，如 "80,443,8080"）：任一端口有响应即判定在线。
// 这是应对「跨网段 + ICMP 不可用」最实用的办法 —— 用户自行指定该设备实际开放的
// 端口，而不是由程序盲猜端口（盲猜会被中间设备的回包误导，产生误判）。
function parsePorts(port) {
  const list = String(port == null ? '' : port)
    .split(/[,，\s]+/)
    .map(s => parseInt(s, 10))
    .filter(n => Number.isInteger(n) && n >= 1 && n <= 65535);
  return [...new Set(list)];
}

function tcpProbeOne(host, port, timeoutMs) {
  return new Promise(resolve => {
    const start = Date.now();
    let settled = false;
    let socket;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { socket && socket.destroy(); } catch (_) {}
      resolve(ok ? Math.max(1, Date.now() - start) : -1);
    };
    try { socket = net.connect({ host, port }); } catch (_) { return resolve(-1); }
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('error', e => {
      const code = e && e.code;
      if (code === 'ECONNREFUSED' || code === 'ECONNRESET') done(true);
      else done(false);
    });
    socket.once('timeout', () => done(false));
  });
}

function tcpProbe(host, port, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise(resolve => {
    const ports = parsePorts(port);
    if (!ports.length) return resolve(-1); // 端口留空：不做 TCP 探测
    // 端口串行探测：任一有响应即在线；整体耗时受超时约束，故单端口超时取总预算的一部分
    (async () => {
      const per = Math.max(800, Math.floor(timeoutMs / ports.length));
      for (const p of ports) {
        const r = await tcpProbeOne(host, p, per);
        if (r >= 0) return resolve(r);
      }
      resolve(-1);
    })();
  });
}

// 同网段 ARP 探测：先发一个 UDP 包触发内核 ARP 解析，再读 /proc/net/arp 看是否拿到 MAC。
// 不依赖端口、不依赖设备是否回 Ping——只要网卡在线并响应 ARP 即为在线。仅对同网段 IPv4 有效。
function localIPv4() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push({ addr: ni.address.split('.').map(Number), mask: ni.netmask.split('.').map(Number) });
    }
  }
  return out;
}
function sameLan(host) {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  const ip = host.split('.').map(Number);
  return localIPv4().some(n => ip.every((v, i) => (v & n.mask[i]) === (n.addr[i] & n.mask[i])));
}
function arpProbe(host, timeoutMs = ARP_TIMEOUT_MS) {
  if (process.platform !== 'linux' || !sameLan(host)) return Promise.resolve(-1);
  return new Promise(resolve => {
    let sock;
    try {
      sock = dgram.createSocket('udp4');
      sock.on('error', () => {});
      sock.send(Buffer.from([0]), 9, host, () => { try { sock.close(); } catch (_) {} });
    } catch (_) { try { sock && sock.close(); } catch (_) {} }
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      try {
        const lines = fs.readFileSync('/proc/net/arp', 'utf8').split('\n').slice(1);
        for (const line of lines) {
          const c = line.trim().split(/\s+/);
          if (c[0] === host && parseInt(c[2], 16) & 2 && c[3] && !/^00:00:00:00:00:00$/i.test(c[3])) {
            try { sock && sock.close(); } catch (_) {}
            return resolve(1);
          }
        }
      } catch (_) {}
      if (Date.now() >= deadline) { try { sock && sock.close(); } catch (_) {} return resolve(-1); }
      setTimeout(check, 120);
    };
    setTimeout(check, 150);
  });
}

// 从 ping 输出里解析真实 RTT（往返时间）：
// Linux: "time=0.045 ms" / "time<1 ms"；Windows: "时间=0ms" / "时间<1ms" / "time=1ms"。
// 返回毫秒数（浮点）；解析不到返回 null，由调用方回退到墙钟时间。
function parsePingRtt(text) {
  if (!text) return null;
  const s = String(text);
  // 优先严格匹配："time=0.045 ms"（Linux）、"时间=1ms"（Windows 英文/Unicode 解码）
  let m = s.match(/(?:time|时间)\s*[=<]\s*(\d+(?:\.\d+)?)\s*ms/i);
  if (!m) {
    // 某些系统 ping 输出为本地编码（如 Windows 中文 GBK，"时间"被 UTF-8 解码成乱码），
    // 退而从带 TTL 的应答行里取 "=<数字>ms"，数字与 ms 均为 ASCII 不受编码影响
    const reply = s.split(/\r?\n/).find(line => /TTL/i.test(line) && /[=<]\s*\d+(?:\.\d+)?\s*ms/i.test(line));
    if (reply) m = reply.match(/[=<]\s*(\d+(?:\.\d+)?)\s*ms/i);
  }
  if (!m) return null;
  const v = parseFloat(m[1]);
  return Number.isFinite(v) && v >= 0 ? v : null;
}

// ICMP 探测的失败原因分类（用于给用户明确提示，而不是静默判定掉线）。
const ICMP_FAIL = {
  NONE: '',            // 成功
  TIMEOUT: 'timeout',  // 目标无响应 —— 真的可能掉线，也可能是禁 ping
  PERMISSION: 'perm',  // 系统权限不允许发 ICMP（ping_group_range / CAP_NET_RAW）
  ABSENT: 'absent'     // 系统没有 ping 命令
};

// 最近一次 ICMP 探测的失败原因，供 /status 与前端展示。
let icmpLastError = '';

// 识别 ping 的权限类失败。
// Linux iputils-ping 在无 raw socket 权限时输出：
//   "ping: socktype: SOCK_RAW" / "ping: socket: Operation not permitted"
//   "ping: => missing cap_net_raw+p capability or setuid?"
// 退出码通常为 2；部分发行版为 1。
// 这种情况与「目标无响应」完全不同：前者是本机发不出包，后者才是真的掉线。
//
// ⚠️ 重要背景（已在真实 fnOS 1.2.1202 上实测）：
//   Debian 的 iputils-ping.postinst 会在安装时执行 `setcap cap_net_raw+ep /bin/ping`，
//   让非特权用户也能发 ICMP。但部分 fnOS 系统上这个 file capability 会丢失
//   （表现为 /bin/ping 权限为 -rwxr-xr-x 且 getcap 为空），叠加内核
//   net.ipv4.ping_group_range=1 0（空区间）后，**任何非 root 用户都发不出 ICMP**。
//   结果就是：应用只能靠 TCP 探测 → 跨网段目标必须填端口才能探测通。
//   修复只需一行：sudo setcap cap_net_raw+ep /bin/ping（实测修复后跨网段 ICMP 立即恢复）。
function isPermissionDenied(stderrText, code) {
  const s = String(stderrText || '').toLowerCase();
  if (!s) return false;
  const hit = s.includes('operation not permitted')
    || s.includes('permission denied')
    || s.includes('ping_group_range')
    || s.includes('socket: operation')
    || s.includes('raw sockets')
    || s.includes('cap_net_raw');
  return hit || (code === 2 && /not permitted|permission|range/i.test(s));
}

// ICMP ping：调用系统 ping（飞牛基础系统自带 iputils-ping）。
// 延迟取 ping 输出里的真实 RTT，而不是"spawn 子进程到退出"的墙钟耗时——
// 后者包含进程启动与事件循环调度开销，在 NAS 上可达数百毫秒，会让趋势图整体虚高。
// ⚠️ 关键：第三方应用以低权用户运行，若内核 ping_group_range 不允许该用户组发 ICMP，
//    ping 会因权限失败（而非目标无响应）。必须区分这两者，否则跨网段目标会被
//    误判为掉线，而用户完全看不出原因。权限不足时通过 ICMP_FAIL.PERMISSION 报出。
function icmpProbe(host, timeoutMs = PING_TIMEOUT_MS) {
  return new Promise(resolve => {
    if (pingUnavailable) { icmpLastError = ICMP_FAIL.ABSENT; return resolve(-1); }
    const start = Date.now();
    const args = process.platform === 'win32'
      ? ['-n', '1', '-w', String(timeoutMs), host]
      : ['-c', '1', '-W', String(Math.ceil(timeoutMs / 1000)), host];
    let settled = false, child, out = '', err = '';
    const finish = (ok, noCmd) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (noCmd) { pingUnavailable = true; icmpLastError = ICMP_FAIL.ABSENT; }
      if (!ok) {
        // 权限不足与真超时分开记账：前者是本机发不出包，不代表设备掉线
        icmpLastError = isPermissionDenied(err, lastCode) ? ICMP_FAIL.PERMISSION : ICMP_FAIL.TIMEOUT;
        return resolve(-1);
      }
      icmpLastError = ICMP_FAIL.NONE;
      const rtt = parsePingRtt(out);
      // 真实 RTT 优先；某些 ping 实现输出格式特殊解析不到时，回退墙钟耗时（至少不会判失败）
      resolve(rtt != null ? rtt : Math.max(1, Date.now() - start));
    };
    let lastCode = 0;
    try {
      // 捕获 stderr：权限错误信息只出现在 stderr，忽略它就等于放弃诊断
      child = spawn('ping', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', chunk => { out += chunk.toString(); });
      child.stderr.on('data', chunk => { err += chunk.toString(); });
      child.once('error', e => finish(false, e && e.code === 'ENOENT'));
      child.once('close', code => { lastCode = code; finish(code === 0, false); });
    } catch (_) { return finish(false, true); }
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} finish(false, false); }, timeoutMs + 400);
  });
}

// 综合可达性（端口可留空）：
// 端口来源有两处：port（单值，历史字段）与 ports（多端口候选，逗号分隔），两者合并生效。
async function reachability(host, port, extraPorts) {
  const icmp = await icmpProbe(host);
  if (icmp >= 0) return { ok: true, latency: icmp, via: 'icmp' };
  const portSpec = extraPorts ? `${port || ''},${extraPorts}` : port;
  const own = await tcpProbe(host, portSpec, PROBE_TIMEOUT_MS);
  if (own >= 0) return { ok: true, latency: own, via: 'tcp' };
  const arp = await arpProbe(host);
  // ARP 只是"问 MAC 拿回应"，没有 RTT 概念；返回 null 让前端显示 —，曲线也不画假点
  if (arp >= 0) return { ok: true, latency: null, via: 'arp' };
  return { ok: false, latency: -1, via: '' };
}

class Monitor {
  constructor(onEvent) {
    this.onEvent = onEvent;          // async (host, event, extra) => void
    this.state = new Map();          // id -> { nextCheck, probing }
    this.qualityState = new Map();   // id -> { badLat, badLoss, good } 质量劣化防抖计数
    this.timer = null;
    this.dailyTimer = null;
    this.scanning = false;
  }

  defaults() {
    return {
      interval: Math.max(30, parseInt(getSetting('check_interval') || '60', 10) || 60),
      retries: Math.max(1, parseInt(getSetting('retries') || '3', 10) || 3)
    };
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick().catch(e => console.error('[monitor] tick error:', e.message)), 5000);
    // 每天凌晨 4 点清理过期记录
    this.dailyTimer = setInterval(() => {
      const { cleanupRecords } = require('./db');
      const n = cleanupRecords();
      if (n > 0) console.log(`[monitor] cleaned ${n} expired records`);
    }, 6 * 3600 * 1000);
    console.log('[monitor] started');
  }

  stop() {
    clearInterval(this.timer);
    clearInterval(this.dailyTimer);
    this.timer = null;
    this.dailyTimer = null;
  }

  async tick() {
    if (this.scanning) return;
    this.scanning = true;
    try {
      const now = Date.now();
      const hosts = getDb().prepare('SELECT * FROM hosts WHERE paused = 0').all();
      const def = this.defaults();
      for (const h of hosts) {
        let st = this.state.get(h.id);
        if (!st) { st = { nextCheck: 0, probing: false }; this.state.set(h.id, st); }
        if (st.probing) continue;
        const interval = Math.max(30, h.interval_s || def.interval) * 1000;
        if (now < st.nextCheck) continue;
        st.nextCheck = now + interval;
        st.probing = true;
        this.probeHost(h, def).catch(e => console.error(`[monitor] probe ${h.name}:`, e.message)).finally(() => { st.probing = false; });
      }
    } finally {
      this.scanning = false;
    }
  }

  async probeHost(h, def) {
    const db = getDb();
    const now = Date.now();
    const probe = await reachability(h.host, h.port, h.ports);
    const latency = probe.latency;
    const retries = Math.max(1, h.retries || def.retries);

    // 每次探测都写入延迟历史（无论在线/掉线）；ARP 在线无 RTT，latency 为 null，不画延迟点但计入成功采样
    recordLatency(db, h.id, probe.ok, latency);

    if (probe.ok) {
      // 探测成功
      if (h.status === 'down') {
        const duration = Math.max(1, Math.round((now - (h.last_change || now)) / 1000));
        // 关闭对应的掉线记录：补上结束时刻与真实时长，避免旧掉线永远显示「进行中」
        db.prepare(
          "UPDATE records SET ended_at=?, duration_s=? WHERE event='down' AND host_id=? AND ended_at=0 AND created_at>=? AND created_at<=?"
        ).run(now, duration, h.id, (h.last_change || now) - 3000, now);
        db.prepare('UPDATE hosts SET status = ?, fails = 0, last_change = ?, last_latency = ?, last_check = ? WHERE id = ?')
          .run('up', now, latency, now, h.id);
        const r = db.prepare(
          'INSERT INTO records (host_id, host_name, host_addr, event, start_at, created_at, duration_s, severity) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(h.id, h.name, h.port ? `${h.host}:${h.port}` : h.host, 'up', h.last_change || now, now, duration, h.severity || 'warning');
        if (this.onEvent) this.onEvent({ ...h, status: 'up' }, 'up', { recordId: r.lastInsertRowid, duration });
        } else {
          // 首次探测成功（unknown -> up）时，把在线起始时间记为现在，避免"保持在线 2 万天"
          const since = h.status === 'up' ? (h.last_change || now) : now;
          db.prepare('UPDATE hosts SET status = ?, fails = 0, last_change = ?, last_latency = ?, last_check = ? WHERE id = ?')
            .run('up', since, latency, now, h.id);
        }
      await this.applyQuality(h, probe, now);
    } else {
      // 探测失败
      // 已掉线时不再讨论「在线但质量劣化」：关闭未结束的 degraded 记录并归零
      this.qualityState.set(h.id, { badLat: 0, badLoss: 0, good: 0 });
      const cur = db.prepare('SELECT quality, quality_since FROM hosts WHERE id = ?').get(h.id);
      if (cur && cur.quality === 1) {
        closeOpenDegraded(db, h.id, now, now - (cur.quality_since || now));
        db.prepare('UPDATE hosts SET quality = 0, quality_since = 0 WHERE id = ?').run(h.id);
      }
      const fails = (h.fails || 0) + 1;
      if (fails >= retries && h.status !== 'down') {
        db.prepare('UPDATE hosts SET status = ?, fails = ?, last_change = ?, last_latency = NULL, last_check = ? WHERE id = ?')
          .run('down', fails, now, now, h.id);
        const r = db.prepare(
          'INSERT INTO records (host_id, host_name, host_addr, event, start_at, created_at, severity) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(h.id, h.name, h.port ? `${h.host}:${h.port}` : h.host, 'down', now, now, h.severity || 'warning');
        if (this.onEvent) this.onEvent({ ...h, status: 'down', fails }, 'down', { recordId: r.lastInsertRowid });
      } else {
        db.prepare('UPDATE hosts SET fails = ?, last_check = ? WHERE id = ?').run(fails, now, h.id);
      }
    }
  }

  // 质量劣化判定：仅对 status='up' 且启用阈值（延迟或丢包）的设备生效。
  // 延迟连续 N 次超限 或 最近 10 次采样丢包率连续 2 轮超限 → degraded；
  // 连续 2 次均恢复正常 → recovered。不改动 status，不影响原有 up/down 语义。
  async applyQuality(h, probe, now) {
    const q = qualityThresholds(h);
    const qs = this.qualityState.get(h.id) || { badLat: 0, badLoss: 0, good: 0 };
    if (!q.enabled) {
      this.qualityState.set(h.id, { badLat: 0, badLoss: 0, good: 0 });
      return;
    }
    const db = getDb();
    const cur = db.prepare('SELECT * FROM hosts WHERE id = ?').get(h.id);
    if (!cur || cur.status !== 'up' || cur.paused) {
      if (cur && cur.quality === 1) {
        closeOpenDegraded(db, cur.id, now, now - (cur.quality_since || now));
        db.prepare('UPDATE hosts SET quality = 0, quality_since = 0 WHERE id = ?').run(cur.id);
      }
      this.qualityState.set(h.id, { badLat: 0, badLoss: 0, good: 0 });
      return;
    }
    const lat = probe.latency;
    const loss = recentLossRate(db, h.id, 10);
    const latBad = q.latencyMs > 0 && lat != null && lat > q.latencyMs;
    const lossBad = q.lossPct > 0 && loss.pct > q.lossPct;
    qs.badLat = latBad ? qs.badLat + 1 : 0;
    qs.badLoss = lossBad ? qs.badLoss + 1 : 0;
    qs.good = (latBad || lossBad) ? 0 : qs.good + 1;
    const badLatNeed = Math.max(2, Math.min(cur.retries || 3, 5));
    const shouldDegrade = qs.badLat >= badLatNeed || qs.badLoss >= 2;
    const shouldRecover = qs.good >= 2;

    if (cur.quality !== 1 && shouldDegrade) {
      const reasons = [];
      if (latBad) reasons.push(`延迟 ${Math.round(lat)}ms 超过上限 ${q.latencyMs}ms`);
      if (lossBad) reasons.push(`丢包率 ${loss.pct}% 超过上限 ${q.lossPct}%`);
      db.prepare('UPDATE hosts SET quality = 1, quality_since = ? WHERE id = ?').run(now, cur.id);
      const r = db.prepare(
        'INSERT INTO records (host_id, host_name, host_addr, event, start_at, created_at, severity) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(cur.id, cur.name, cur.port ? `${cur.host}:${cur.port}` : cur.host, 'degraded', now, now, cur.severity || 'warning');
      if (this.onEvent) this.onEvent({ ...cur, status: 'up', quality: 1 }, 'degraded', {
        recordId: r.lastInsertRowid, reason: reasons.join('；'), latency: lat, lossPct: loss.pct,
        maxLatency: q.latencyMs, maxLoss: q.lossPct
      });
      qs.badLat = 0; qs.badLoss = 0; qs.good = 0;
    } else if (cur.quality === 1 && shouldRecover) {
      const duration = Math.max(1, now - (cur.quality_since || now));
      closeOpenDegraded(db, cur.id, now, duration);
      db.prepare('UPDATE hosts SET quality = 0, quality_since = 0 WHERE id = ?').run(cur.id);
      const r = db.prepare(
        'INSERT INTO records (host_id, host_name, host_addr, event, start_at, created_at, duration_s, severity) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(cur.id, cur.name, cur.port ? `${cur.host}:${cur.port}` : cur.host, 'recovered',
        cur.quality_since || now, now, Math.round(duration / 1000), cur.severity || 'warning');
      if (this.onEvent) this.onEvent({ ...cur, status: 'up', quality: 0 }, 'recovered', { recordId: r.lastInsertRowid, duration });
      qs.badLat = 0; qs.badLoss = 0; qs.good = 0;
    }
    this.qualityState.set(h.id, qs);
  }

  // 手动立即探测（不触发状态机/通知，只返回结果）
  async probeOnce(h) {
    const probe = await reachability(h.host, h.port, h.ports);
    const db = getDb();
    if (probe.ok) {
      db.prepare('UPDATE hosts SET last_latency = ?, last_check = ? WHERE id = ?').run(probe.latency, Date.now(), h.id);
    } else {
      db.prepare('UPDATE hosts SET last_check = ? WHERE id = ?').run(Date.now(), h.id);
    }
    recordLatency(db, h.id, probe.ok, probe.ok ? probe.latency : null);
    return { ok: probe.ok, latency: probe.latency, via: probe.via };
  }
}

// 导出 ICMP 探测诊断信息，供 /status 与前端展示。
// 返回 { lastError, permissionBlocked, hint }：
//   lastError —— 最近一次 ICMP 失败的分类（'' 成功，'perm' 权限不足，'timeout' 超时，'absent' 无 ping 命令）
//   permissionBlocked —— 权限不足时为 true，此时跨网段目标必须填写端口才能探测
//   hint —— 面向用户的修复指引（仅权限不足时给出）
function icmpDiagnostics() {
  const blocked = icmpLastError === ICMP_FAIL.PERMISSION;
  return {
    lastError: icmpLastError,
    permissionBlocked: blocked,
    hint: blocked
      ? '系统 ping 缺少 cap_net_raw 能力，非特权用户无法发送 ICMP 包。'
        + '在 NAS 上执行一次即可恢复（实测有效）：sudo setcap cap_net_raw+ep /bin/ping'
      : ''
  };
}

// 启动时主动做一次 ICMP 能力自检：不依赖业务探测轮次，
// 这样即使当前没有任何设备，系统也能立刻知道 ICMP 是否可用。
// 自检目标是本机默认网关（一定存在且同网段），只有明确的权限错误才记为权限问题；
// 网关禁 ping 造成的超时不算故障（ICMP_FAIL.TIMEOUT 会被清回 NONE）。
async function selfCheckIcmp() {
  if (process.platform !== 'linux') { icmpLastError = ICMP_FAIL.NONE; return; }
  try {
    const os = require('os');
    const nets = os.networkInterfaces();
    let gw = null;
    for (const list of Object.values(nets)) {
      for (const n of list || []) {
        if (n.family === 'IPv4' && !n.internal) { gw = n.address; break; }
      }
      if (gw) break;
    }
    // 用本机自身地址自检：必然可达，且能验证 raw socket 是否可用
    await icmpProbe(gw || '127.0.0.1', 1200);
    if (icmpLastError === ICMP_FAIL.TIMEOUT) icmpLastError = ICMP_FAIL.NONE;
  } catch (_) {}
}

module.exports = { Monitor, tcpProbe, icmpDiagnostics, selfCheckIcmp, parsePorts, ICMP_FAIL };
