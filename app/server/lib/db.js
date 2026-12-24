'use strict';
// db.js —— SQLite 存储（node:sqlite，随 Node 22 运行时内置，零原生编译依赖）
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

let db = null;

const DEFAULT_SETTINGS = {
  check_interval: '30',     // 探测间隔（秒）
  retries: '3',             // 连续失败多少次判定掉线
  keep_days: '90',          // 报警记录保留天数
  latency_threshold_ms: '0', // 全局延迟上限（ms），0=关闭
  loss_threshold_pct: '0',  // 全局丢包率上限（%），0=关闭
  ipv6_listen: '0',         // 是否额外监听 IPv6 5210 端口，0=关闭（默认不暴露公网 IPv6）
  mail_enabled: '0',
  smtp_host: '',
  smtp_port: '465',
  smtp_secure: '1',         // 1=SSL(465) 0=STARTTLS(587)
  smtp_user: '',
  smtp_pass: '',
  mail_from: '',
  mail_to: '',
  wx_enabled: '0',
  wx_type: 'serverchan',    // serverchan | wecom | dingtalk | feishu | custom
  wx_key: '',               // Server酱 SendKey 或 各类机器人 Webhook URL
  notify_on_recovery: '1',  // 全局：设备恢复时是否发通知 1=发 0=不发
  repeat_notify_hours: '0', // 持续掉线重复提醒间隔（小时），0=关闭
  access_password: '',      // 访问密码（空 = 不锁定页面）
  auth_setup_done: '0'      // 是否已完成首次密码初始化
};

// 历史数据自愈：旧版恢复时只新增 up 记录、不关闭对应的 down 记录，
// 导致报警记录里历史掉线永远显示「进行中」。按 up.start_at（掉线时刻）匹配并回填
// down 记录的 ended_at 与 duration_s；当前仍掉线的那条保持 ended_at=0。
function healFinishedDownRecords() {
  const db = getDb();
  const ups = db.prepare("SELECT host_id, start_at, created_at, duration_s FROM records WHERE event='up' ORDER BY id").all();
  const upd = db.prepare(
    "UPDATE records SET ended_at=?, duration_s=? WHERE event='down' AND host_id=? AND ended_at=0 AND created_at>=? AND created_at<=?"
  );
  for (const u of ups) {
    if (!u.start_at) continue;
    upd.run(u.created_at, u.duration_s || 0, u.host_id, u.start_at - 3000, u.created_at);
  }
  // 兜底：若某台存在多条未结束的 down（如恢复记录被清除），把较早的按相邻下一条掉线时刻闭合
  const hosts = db.prepare('SELECT DISTINCT host_id FROM records').all();
  for (const { host_id } of hosts) {
    const open = db.prepare("SELECT id, created_at FROM records WHERE event='down' AND host_id=? AND ended_at=0 ORDER BY created_at").all(host_id);
    for (let i = 0; i < open.length - 1; i++) {
      const end = open[i + 1].created_at;
      db.prepare('UPDATE records SET ended_at=?, duration_s=? WHERE id=?')
        .run(end, Math.max(1, Math.round((end - open[i].created_at) / 1000)), open[i].id);
    }
  }
}

function initDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  db = new DatabaseSync(path.join(dataDir, 'ipwatch.db'));
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS hosts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL,
      interval_s INTEGER NOT NULL DEFAULT 30,
      retries INTEGER NOT NULL DEFAULT 3,
      grp TEXT NOT NULL DEFAULT '',
      notify TEXT NOT NULL DEFAULT 'default',
      severity TEXT NOT NULL DEFAULT 'warning',   -- info | warning | critical 告警级别
      notify_recovery INTEGER NOT NULL DEFAULT -1, -- -1=跟随全局 1=恢复时发通知 0=不发
      maint_enabled INTEGER NOT NULL DEFAULT 0,   -- 维护窗口开关
      maint_start TEXT NOT NULL DEFAULT '',        -- 维护开始 HH:MM
      maint_end TEXT NOT NULL DEFAULT '',          -- 维护结束 HH:MM（可跨天）
      paused INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'unknown',
      fails INTEGER NOT NULL DEFAULT 0,
      last_change INTEGER NOT NULL DEFAULT 0,
      last_latency REAL,
      last_check INTEGER NOT NULL DEFAULT 0,
      creator TEXT DEFAULT '',
      created_at INTEGER NOT NULL,
      max_latency INTEGER NOT NULL DEFAULT -1,  -- -1=跟随全局 0=关闭 >0=延迟上限 ms
      max_loss INTEGER NOT NULL DEFAULT -1,     -- -1=跟随全局 0=关闭 >0=丢包率上限 %
      quality INTEGER NOT NULL DEFAULT 0,       -- 0=正常 1=在线但质量劣化（不影响 status）
      quality_since INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      host_id INTEGER NOT NULL,
      host_name TEXT NOT NULL,
      host_addr TEXT NOT NULL,
      event TEXT NOT NULL,            -- down | up | notify_failed
      start_at INTEGER NOT NULL,      -- 掉线发生时间
      created_at INTEGER NOT NULL,    -- 记录写入时间
      duration_s INTEGER,             -- 掉线持续秒数（恢复记录用；已结束的 down 记录也回填）
      ended_at INTEGER DEFAULT 0,     -- down 记录的恢复时刻，0=仍在进行中
      mail_status TEXT DEFAULT '',    -- sent | failed | skip
      mail_detail TEXT DEFAULT '',
      wx_status TEXT DEFAULT '',
      wx_detail TEXT DEFAULT '',
      severity TEXT DEFAULT '',        -- 触发时的告警级别快照
      acked INTEGER NOT NULL DEFAULT 0, -- 是否已确认 0/1
      ack_by TEXT DEFAULT '',           -- 确认人
      ack_at INTEGER DEFAULT 0,         -- 确认时间
      note TEXT DEFAULT '',             -- 处理备注
      notify_count INTEGER NOT NULL DEFAULT 0,  -- 已发送通知次数（含首次）
      last_notify_at INTEGER DEFAULT 0          -- 上次发送通知的时间戳
    );
    CREATE TABLE IF NOT EXISTS latency_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      host_id INTEGER NOT NULL,
      ts INTEGER NOT NULL,
      latency REAL,                     -- 探测延迟 ms；掉线为 NULL
      ok INTEGER NOT NULL DEFAULT 1     -- 1=在线 0=掉线
    );
    CREATE INDEX IF NOT EXISTS idx_latency_host_ts ON latency_history(host_id, ts);
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      pass_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  // 旧版本数据库自动补列（幂等：已存在则跳过）
  const hostCols = db.prepare('PRAGMA table_info(hosts)').all().map(c => c.name);
  if (!hostCols.includes('grp')) db.exec("ALTER TABLE hosts ADD COLUMN grp TEXT NOT NULL DEFAULT ''");
  if (!hostCols.includes('notify')) db.exec("ALTER TABLE hosts ADD COLUMN notify TEXT NOT NULL DEFAULT 'default'");
  if (!hostCols.includes('severity')) db.exec("ALTER TABLE hosts ADD COLUMN severity TEXT NOT NULL DEFAULT 'warning'");
  if (!hostCols.includes('notify_recovery')) db.exec("ALTER TABLE hosts ADD COLUMN notify_recovery INTEGER NOT NULL DEFAULT -1");
  if (!hostCols.includes('maint_enabled')) db.exec("ALTER TABLE hosts ADD COLUMN maint_enabled INTEGER NOT NULL DEFAULT 0");
  if (!hostCols.includes('maint_start')) db.exec("ALTER TABLE hosts ADD COLUMN maint_start TEXT NOT NULL DEFAULT ''");
  if (!hostCols.includes('maint_end')) db.exec("ALTER TABLE hosts ADD COLUMN maint_end TEXT NOT NULL DEFAULT ''");
  // 多端口候选：逗号分隔（如 "80,443,8080"）。跨网段 + ICMP 受限时的实用方案：
  // 任一端口有响应即判定在线。旧数据只有 port 单值，保持兼容（port 仍生效）。
  if (!hostCols.includes('ports')) db.exec("ALTER TABLE hosts ADD COLUMN ports TEXT NOT NULL DEFAULT ''");
  // 质量阈值：沿用 notify_recovery 的三态约定（-1=跟随全局 0=关闭 >0=自定义）
  if (!hostCols.includes('max_latency')) db.exec("ALTER TABLE hosts ADD COLUMN max_latency INTEGER NOT NULL DEFAULT -1");
  if (!hostCols.includes('max_loss')) db.exec("ALTER TABLE hosts ADD COLUMN max_loss INTEGER NOT NULL DEFAULT -1");
  if (!hostCols.includes('quality')) db.exec("ALTER TABLE hosts ADD COLUMN quality INTEGER NOT NULL DEFAULT 0");
  if (!hostCols.includes('quality_since')) db.exec("ALTER TABLE hosts ADD COLUMN quality_since INTEGER NOT NULL DEFAULT 0");

  const recCols = db.prepare('PRAGMA table_info(records)').all().map(c => c.name);
  if (!recCols.includes('severity')) db.exec("ALTER TABLE records ADD COLUMN severity TEXT DEFAULT ''");
  if (!recCols.includes('acked')) db.exec("ALTER TABLE records ADD COLUMN acked INTEGER NOT NULL DEFAULT 0");
  if (!recCols.includes('ack_by')) db.exec("ALTER TABLE records ADD COLUMN ack_by TEXT DEFAULT ''");
  if (!recCols.includes('ack_at')) db.exec("ALTER TABLE records ADD COLUMN ack_at INTEGER DEFAULT 0");
  if (!recCols.includes('note')) db.exec("ALTER TABLE records ADD COLUMN note TEXT DEFAULT ''");
  if (!recCols.includes('notify_count')) db.exec("ALTER TABLE records ADD COLUMN notify_count INTEGER NOT NULL DEFAULT 0");
  if (!recCols.includes('last_notify_at')) db.exec("ALTER TABLE records ADD COLUMN last_notify_at INTEGER DEFAULT 0");
  if (!recCols.includes('ended_at')) db.exec("ALTER TABLE records ADD COLUMN ended_at INTEGER DEFAULT 0");

  const ins = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) ins.run(k, v);
  healFinishedDownRecords();
  cleanupRecords();
  return db;
}

function getDb() {
  if (!db) throw new Error('DB not initialized');
  return db;
}

function getSetting(key) {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : undefined;
}

function setSetting(key, value) {
  getDb().prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value));
}

// ---------- 用户管理 ----------
function listUsers() {
  return getDb().prepare('SELECT id, username, created_at FROM users ORDER BY id').all();
}
function findUser(username) {
  return getDb().prepare('SELECT * FROM users WHERE username = ?').get(String(username || ''));
}
function addUser(username, passHash) {
  return getDb().prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)')
    .run(String(username), String(passHash), Date.now());
}
function deleteUser(id) {
  return getDb().prepare('DELETE FROM users WHERE id = ?').run(id);
}
function countUsers() {
  return getDb().prepare('SELECT COUNT(*) c FROM users').get().c;
}

// 按保留天数清理旧记录（启动时 + 每天一次由 server 调用）
function cleanupRecords() {
  const days = parseInt(getSetting('keep_days') || '90', 10) || 90;
  const ts = Date.now() - days * 86400 * 1000;
  const r = getDb().prepare('DELETE FROM records WHERE created_at < ?').run(ts);
  // 延迟历史保留 7 天：曲线默认只看 24h，7 天足够回溯；采样量远大于报警记录，
  // 保留过久会让数据库膨胀到数百 MB（上百台尤其明显）。该数据可再生，不进备份。
  try { getDb().prepare('DELETE FROM latency_history WHERE ts < ?').run(Date.now() - 7 * 86400 * 1000); } catch (_) {}
  return r.changes;
}

// 为「当前仍处于掉线状态、但没有对应活动记录」的设备补写一条 down 记录。
//
// 背景：records 表只在设备状态发生跳变（up→down）时写入一条记录。
// 若历史记录被清空（或从别的原因缺失），而设备至今仍未恢复，它在 hosts 里
// 仍是 status='down'，状态机不会再跳变，也就永远不会补写 —— 结果是
// 「掉线主机」里明明有设备，「报警记录」却空空如也，两者自相矛盾。
//
// 掉线是设备的实时状态而非流水，清除历史不应抹掉「此刻仍在掉线」这个事实。
// 这里按 host.last_change（真实掉线时刻）补写，保证时间线与「持续」时长正确。
// 只为仍处于 down 的设备补写；已恢复的历史记录不补。
//
// 调用时机：①清除记录后立即调用；②读取记录/事件流前调用（自愈，覆盖历史遗留
// 与其它导致缺失的路径）。补写是幂等的 —— 已有活动记录则跳过，不会重复。
function rebuildActiveDownRecords() {
  const db = getDb();
  const downs = db.prepare("SELECT id, name, host, port, last_change, severity FROM hosts WHERE status = 'down'").all();
  if (!downs.length) return 0;
  const ins = db.prepare(
    'INSERT INTO records (host_id, host_name, host_addr, event, start_at, created_at, severity) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const openRec = db.prepare(
    "SELECT id FROM records WHERE host_id = ? AND event = 'down' ORDER BY created_at DESC LIMIT 1"
  );
  let n = 0;
  for (const h of downs) {
    // 该设备已有未闭合的 down 记录则不重复补写（正常情况：记录还在）
    if (openRec.get(h.id)) continue;
    const ts = h.last_change || Date.now();
    ins.run(h.id, h.name, h.port ? `${h.host}:${h.port}` : h.host, 'down', ts, ts, h.severity || 'warning');
    n++;
  }
  return n;
}

// 读取记录前的自愈：确保「仍掉线的设备」一定有记录可显示。
// 放在读取路径上，任何导致记录缺失的路径（清空、手工删库、导入覆盖等）
// 都能在下次查看时自动恢复一致。
function ensureActiveDownRecords() {
  try { return rebuildActiveDownRecords(); } catch (_) { return 0; }
}

module.exports = { initDb, getDb, getSetting, setSetting, cleanupRecords, healFinishedDownRecords, rebuildActiveDownRecords, ensureActiveDownRecords, listUsers, findUser, addUser, deleteUser, countUsers };
