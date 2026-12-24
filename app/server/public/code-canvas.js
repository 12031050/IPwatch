/* 监控总览页轻量代码碎片特效：纯 Canvas 2D，零依赖，空闲自动停机 */
(function () {
  const view = document.getElementById('view-overview');
  const canvas = document.getElementById('codeCanvas');
  if (!view || !canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const WORDS = [
    'ping', 'icmp', 'arp', 'tcp', 'udp', '80', '443', '10.', 'up', 'down',
    'ms', 'http', 'ssl', 'snmp', '{', '}', '(', ')', '*', '0', '1',
    '::', '->', 'ok', 'loss', 'ret', 'def'
  ];
  const CELL_W = 42, CELL_H = 18;
  const COLOR = '#02F9CF';
  const FONT = '13px monospace';
  const OPACITY_SCALE = 0.55;
  const EXCLUDE_PAD = 14;

  let w = 0, h = 0, dpr = 1;
  let items = [], grid = new Map();
  let mx = -1000, my = -1000, mouseActive = false, mouseTimer = 0;
  let raf = 0, active = false;

  function resize() {
    const r = view.getBoundingClientRect();
    w = Math.max(0, Math.floor(r.width));
    h = Math.max(0, Math.floor(r.height));
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function isExcluded(x, y) {
    const vr = view.getBoundingClientRect();
    const els = view.querySelectorAll('.code-canvas-exclude');
    for (const el of els) {
      const b = el.getBoundingClientRect();
      const l = b.left - vr.left - EXCLUDE_PAD;
      const t = b.top - vr.top - EXCLUDE_PAD;
      if (x > l && x < b.right - vr.left + EXCLUDE_PAD &&
          y > t && y < b.bottom - vr.top + EXCLUDE_PAD) return true;
    }
    return false;
  }

  function spawn(x, y, fromMouse, colCount) {
    if (x < 6 || y < 6 || x > w - 6 || y > h - 6) return;
    if (isExcluded(x, y)) return;
    const gx = Math.floor(x / CELL_W), gy = Math.floor(y / CELL_H);
    const key = gx + ',' + gy;
    if (grid.has(key)) return;
    const c = colCount.get(gy) || 0;
    if (c >= 6) return;
    const word = WORDS[Math.floor(Math.random() * WORDS.length)];
    const maxLife = fromMouse
      ? Math.round(20 + Math.random() * 20)
      : Math.round(40 + Math.random() * 60);
    items.push({ gx, gy, x: gx * CELL_W, y: gy * CELL_H, word, life: 0, maxLife });
    grid.set(key, true);
    colCount.set(gy, c + 1);
  }

  function loop() {
    if (!active) return;
    ctx.clearRect(0, 0, w, h);
    const colCount = new Map();
    for (const it of items) colCount.set(it.gy, (colCount.get(it.gy) || 0) + 1);

    if (mouseActive) {
      // 鼠标周围高斯式散布，避开标题文字与按钮
      for (let i = 0; i < 6; i++) {
        if (Math.random() < 0.9) {
          spawn(mx + (Math.random() - 0.5) * 180,
                my + (Math.random() - 0.5) * 110, true, colCount);
        }
      }
      if (Math.random() < 0.25) {
        spawn(mx + (Math.random() + Math.random() + Math.random() - 1.5) * w * 0.35,
              my + (Math.random() + Math.random() + Math.random() - 1.5) * h * 0.22,
              false, colCount);
      }
    }
    // 少量随机小簇，维持背景氛围
    if (Math.random() < 0.12) {
      const bx = Math.random() * w, by = Math.random() * h;
      const n = 4 + Math.floor(Math.random() * 6);
      for (let i = 0; i < n; i++) {
        spawn(bx + (Math.random() - 0.5) * 160,
              by + (Math.random() - 0.5) * 80, true, colCount);
      }
    }

    const alive = [];
    grid.clear();
    ctx.font = FONT;
    ctx.fillStyle = COLOR;
    for (const it of items) {
      it.life += 1;
      const opacity = Math.sin((it.life / it.maxLife) * Math.PI);
      if (it.life >= it.maxLife) continue;
      ctx.globalAlpha = Math.max(0, opacity * OPACITY_SCALE);
      ctx.fillText(it.word, it.x, it.y);
      alive.push(it);
      grid.set(it.gx + ',' + it.gy, true);
    }
    ctx.globalAlpha = 1;
    items = alive;

    if (items.length || mouseActive) raf = requestAnimationFrame(loop);
    else { raf = 0; active = false; }
  }

  function start() {
    if (active || document.hidden || getComputedStyle(view).display === 'none') return;
    resize();
    active = true;
    // 切入总览时先撒少量碎片，静止片刻后自动停机
    const colCount = new Map();
    for (let i = 0; i < 10; i++) {
      spawn(Math.random() * w, Math.random() * h, false, colCount);
    }
    raf = requestAnimationFrame(loop);
  }

  function stop() {
    mouseActive = false;
    clearTimeout(mouseTimer);
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    active = false;
    items = [];
    grid.clear();
    ctx.clearRect(0, 0, w, h);
  }

  function visible() {
    return getComputedStyle(view).display !== 'none';
  }

  view.addEventListener('mousemove', function (e) {
    if (getComputedStyle(view).display === 'none') return;
    const r = view.getBoundingClientRect();
    mx = e.clientX - r.left;
    my = e.clientY - r.top;
    mouseActive = true;
    clearTimeout(mouseTimer);
    mouseTimer = setTimeout(function () { mouseActive = false; }, 80);
    start();
  });

  window.addEventListener('resize', function () {
    if (visible()) { resize(); start(); }
  });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) stop();
    else if (visible()) start();
  });
  new MutationObserver(function () {
    if (visible()) start(); else stop();
  }).observe(view, { attributes: true, attributeFilter: ['style'] });

  if (visible()) start();
})();
