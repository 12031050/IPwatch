#!/usr/bin/env bash
# 商店截图生成脚本（桌面端 5 张 + 移动端 3 张）
#
# 原理：Chrome headless 访问本地服务，通过 __boot.html 写入登录 token 与目标视图，
#       应用加载后由 app.js 内的截图钩子切换到指定视图，再由 Chrome 截图。
#
# 用法：
#   bash scripts/shoot-store-shots.sh <端口> <输出目录>
# 例：
#   bash scripts/shoot-store-shots.sh 5160 ipwatch/store-shots
#
# 前置：本地已启动服务且已设置访问密码（脚本用 ROOT_SHOT_TOKEN 传入 token）。

set -euo pipefail

PORT="${1:?用法: shoot-store-shots.sh <端口> <输出目录>}"
OUTDIR="${2:?用法: shoot-store-shots.sh <端口> <输出目录>}"
DATA_DIR="${3:?用法: shoot-store-shots.sh <端口> <输出目录> <数据目录>}"
PUB="D:/飞牛开发应用/Ctp/ipwatch/app/server/public"
CHROME="/c/Program Files/Google/Chrome/Application/chrome.exe"
UDROOT="D:/飞牛开发应用/Ctp/.demo-build/shot-profile"

# 输出目录转绝对路径（Chrome 的 cwd 与脚本目录不一致，相对路径会写错位置）
mkdir -p "$OUTDIR"
OUTDIR="$(cd "$OUTDIR" && pwd)"
echo "[shot] 输出目录：$OUTDIR"

# 探测引擎每 5 秒跑一轮，会把演示用的假设备全部改写成「掉线」。
# 截图前把探测间隔调到极大（等效暂停），并把状态复位成演示需要的在线/掉线分布。
python3 - "$DATA_DIR/ipwatch.db" <<'PY'
import sqlite3,sys,time
db=sqlite3.connect(sys.argv[1])
now=int(time.time()*1000)
# 探测间隔调到 1 天，截图期间不会被探测覆盖
db.execute('UPDATE hosts SET interval_s=86400')
# 复位状态：除演示指定的掉线设备外，其余在线
db.execute("UPDATE hosts SET status='up', fails=0, last_latency=last_latency WHERE status<>'down'")
db.execute("UPDATE hosts SET status='down', fails=3 WHERE name='智能门锁'")
db.commit()
print('[shot] 设备状态已复位，探测间隔已置为 1 天')
PY

# 1) 注入引导页：写入 token 并指定视图
cat > "$PUB/__boot.html" <<EOF
<!doctype html><html><head><meta charset="utf-8"></head><body>
<script>
localStorage.setItem('ipwatch_token','${ROOT_SHOT_TOKEN}');
const q=new URLSearchParams(location.search);
sessionStorage.setItem('__targetView', q.get('v')||'');
location.replace('/app/ipwatch/');
</script>
</body></html>
EOF

# 2) 注入视图切换钩子（截图后会被 git checkout 还原）
python3 - "$PUB/app.js" <<'PY'
import pathlib,sys
p=pathlib.Path(sys.argv[1]); t=p.read_text(encoding='utf-8')
old="""(async () => {
  const ok = await authCheck();
  if (!ok) return;
  refreshAll();"""
new="""(async () => {
  const ok = await authCheck();
  if (!ok) return;
  refreshAll();
  // ==== 商店截图钩子（临时，截图后还原）====
  const __tv = sessionStorage.getItem('__targetView');
  if (__tv) setTimeout(() => { try { switchView(__tv); } catch(e){} }, 900);"""
if '__targetView' not in t:
    assert old in t, '未找到注入锚点'
    t=t.replace(old,new,1); p.write_text(t,encoding='utf-8')
print('[shot] 钩子就绪')
PY

shoot() {  # shoot <视图> <输出文件名> <宽> <高>
  local view="$1" file="$2" w="$3" h="$4"
  local ud="$UDROOT-$view-$w"
  rm -rf "$ud"; mkdir -p "$ud"
  # 每张图前再复位一次：探测引擎可能已在上张图期间改写了状态
  python3 - "$DATA_DIR/ipwatch.db" <<'PY'
import sqlite3,sys
db=sqlite3.connect(sys.argv[1])
db.execute("UPDATE hosts SET status='up', fails=0 WHERE name<>'智能门锁'")
db.execute("UPDATE hosts SET status='down', fails=3 WHERE name='智能门锁'")
db.commit()
PY
  "$CHROME" --headless --disable-gpu --user-data-dir="$ud" \
    --virtual-time-budget=9000 --window-size="$w,$h" \
    --hide-scrollbars --force-device-scale-factor=1 \
    --screenshot="$OUTDIR/$file" \
    "http://127.0.0.1:$PORT/app/ipwatch/__boot.html?v=$view" >/dev/null 2>&1
  echo "[shot] $file  ($w x $h)"
}

# 移动端截图：商店要求统一 1920×1080，做成「手机样机 + 说明」的展示图。
# 渲染原理：Chrome 无头视口最小钳到 500px → 用 500 宽视口渲染界面，
#            再用 CSS transform 缩放后嵌入 1920×1080 画布的手机外框中。
shoot_mobile() {  # shoot_mobile <视图> <输出文件名> <标题> <副标题>
  local view="$1" file="$2" title="$3" sub="$4"
  local ud="$UDROOT-m-$view"
  rm -rf "$ud"; mkdir -p "$ud"
  python3 - "$DATA_DIR/ipwatch.db" <<'PY'
import sqlite3,sys
db=sqlite3.connect(sys.argv[1])
db.execute("UPDATE hosts SET status='up', fails=0 WHERE name<>'智能门锁'")
db.execute("UPDATE hosts SET status='down', fails=3 WHERE name='智能门锁'")
db.commit()
PY
  # 手机内容按 500x1200 渲染（长屏比例），再缩放到 486x1166 嵌入机身
  local scale shw
  scale=$(python3 -c "print(486/500)")
  shw=$(python3 -c "print(round(500*$scale)+18)")
  cat > "$PUB/__mobile.html" <<EOF
<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box;}
html,body{margin:0;padding:0;width:1920px;height:1080px;overflow:hidden;
  background:radial-gradient(1300px 780px at 20% 30%, #16202f 0%, #0a0e14 62%);}
.wrap{position:absolute;left:0;top:0;width:1920px;height:1080px;display:flex;align-items:center;}
/* 左侧文案区 */
.txt{width:700px;padding-left:150px;}
.txt .logo{display:flex;align-items:center;gap:13px;margin-bottom:30px;}
.txt .logo i{width:46px;height:46px;border-radius:12px;background:#1f6feb;display:block;}
.txt .logo b{font-size:31px;color:#e8edf5;letter-spacing:.5px;}
.txt h1{font-size:54px;color:#fff;margin:0 0 20px;line-height:1.24;font-weight:700;}
.txt p{font-size:22px;color:#8fa0b8;margin:0;line-height:1.85;}
.txt .tags{margin-top:36px;display:flex;gap:12px;flex-wrap:wrap;max-width:600px;}
.txt .tags span{font-size:17px;color:#7fb2f0;background:rgba(77,159,255,.11);
  border:1px solid rgba(77,159,255,.3);padding:8px 17px;border-radius:20px;}
/* 手机外框：垂直居中 */
.phone{flex:1;display:flex;align-items:center;justify-content:center;height:1080px;}
.shell{width:${shw}px;display:flex;align-items:center;justify-content:center;}
.screen{width:500px;height:1042px;transform:scale($scale);transform-origin:0 0;
  border-radius:40px;overflow:hidden;border:8px solid #22262e;
  box-shadow:0 34px 90px rgba(0,0,0,.62), 0 0 0 1px rgba(255,255,255,.07);}
.screen iframe{width:500px;height:1042px;border:0;display:block;}
</style></head><body>
<div class="wrap">
  <div class="txt">
    <div class="logo"><i></i><b>IPwatch · IP 哨兵</b></div>
    <h1>${title}</h1>
    <p>${sub}</p>
    <div class="tags"><span>自适应分页</span><span>近 24 小时事件流</span><span>邮件 / 微信报警</span><span>免安装 · 本地运行</span></div>
  </div>
  <div class="phone"><div class="shell"><div class="screen">
    <iframe src="/app/ipwatch/__boot.html?v=$view"></iframe>
  </div></div></div>
</div>
</body></html>
EOF
  "$CHROME" --headless --disable-gpu --user-data-dir="$ud" \
    --virtual-time-budget=11000 --window-size=1920,1080 \
    --hide-scrollbars --force-device-scale-factor=1 \
    --screenshot="$OUTDIR/$file" \
    "http://127.0.0.1:$PORT/app/ipwatch/__mobile.html" >/dev/null 2>&1
  echo "[shot] $file  (移动端 1920x1080 手机样机)"
}

echo "== 桌面端（1920x1080）=="
shoot overview desktop-overview.png 1920 1080
shoot hosts    desktop-hosts.png    1920 1080
shoot records  desktop-records.png  1920 1080
shoot notify   desktop-notify.png   1920 1080
shoot settings desktop-settings.png 1920 1080

echo "== 移动端（1920x1080 手机样机）=="
shoot_mobile overview mobile-overview.png "手机浏览器也能随时查看监控状态" "窄屏下自动收起侧边栏、统计卡变双列，列表按可视高度自适应分页，掉线与报警随时掌握。"
shoot_mobile hosts    mobile-hosts.png    "设备管理 · 随时增删改查" "手机上即可添加监控目标、调整探测间隔与通知策略，分组筛选一步到位。"
shoot_mobile records  mobile-records.png  "报警记录 · 逐条核对处理" "掉线与恢复逐条留档，支持标记处理与补发通知，历史记录随时回溯。"

# 3) 清理临时文件与钩子
rm -f "$PUB/__boot.html" "$PUB/__mobile.html"
python3 - "$PUB/app.js" <<'PY'
import pathlib,sys,re
p=pathlib.Path(sys.argv[1]); t=p.read_text(encoding='utf-8')
t=re.sub(r'\n  // ==== 商店截图钩子.*?\n  if \(__tv\).*?\n', '\n', t, flags=re.S)
p.write_text(t,encoding='utf-8')
print('[shot] 钩子已移除')
PY

echo "完成，输出目录：$OUTDIR"
ls -la "$OUTDIR"
