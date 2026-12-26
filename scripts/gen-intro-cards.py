#!/usr/bin/env python3
"""生成飞牛应用中心「应用介绍」卡片图（4 张，1920x1080 PNG，单张 < 5MB）。

规格：1920 × 1080 px，JPG/PNG，单张不超过 5 MB。
风格：深色渐变背景 + 主题色柔光 + 白色居中卖点标题 + 真实界面截图（圆角、描边、投影）。
素材来自 store-shots/，截图底部旧版本号区域裁掉。
输出：store-intro/intro-1..4.png 与 preview-4up.png（横排预览，非上传素材）
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
SHOTS = ROOT / 'store-shots'
OUT = ROOT / 'store-intro'
OUT.mkdir(exist_ok=True)

W, H = 1920, 1080
S = W / 1280.0            # 相对初版的缩放系数
FONT_BOLD = 'C:/Windows/Fonts/msyhbd.ttc'
FONT_REG = 'C:/Windows/Fonts/msyh.ttc'

CARDS = [
    {
        'file': 'intro-1-overview.png',
        'shot': 'desktop-overview.png',
        'title': '主机在线状态，一眼尽在掌握',
        'accent': (2, 249, 207),       # IPwatch 品牌青绿
        'glow': [(640, 220, 520, 220, 0.26), (240, 400, 340, 260, 0.13)],
    },
    {
        'file': 'intro-2-hosts.png',
        'shot': 'desktop-hosts.png',
        'title': 'ICMP / TCP / ARP 三级探测，端口可留空',
        'accent': (56, 152, 255),      # 科技蓝
        'glow': [(640, 220, 520, 220, 0.26), (1050, 430, 340, 260, 0.14)],
    },
    {
        'file': 'intro-3-notify.png',
        'shot': 'desktop-notify.png',
        'title': '掉线即刻推送，邮件与 Webhook 全覆盖',
        'accent': (255, 148, 66),      # 暖橙
        'glow': [(640, 220, 520, 220, 0.26), (260, 430, 340, 260, 0.13)],
    },
    {
        'file': 'intro-4-records.png',
        'shot': 'desktop-records.png',
        'title': '告警留痕可追溯，数据全存本地',
        'accent': (139, 120, 255),     # 紫蓝
        'glow': [(640, 220, 520, 220, 0.26), (1030, 430, 340, 260, 0.14)],
    },
]


def lerp(a, b, t):
    return int(a + (b - a) * t)


def base_bg():
    """深色纵向渐变底图"""
    img = Image.new('RGB', (W, H))
    d = ImageDraw.Draw(img)
    for y in range(H):
        t = y / (H - 1)
        c = (lerp(15, 7, t), lerp(19, 9, t), lerp(34, 16, t))
        d.line([(0, y), (W, y)], fill=c)
    return img


def add_glow(img, color, ellipses):
    """叠加柔和径向光晕"""
    layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    for cx, cy, rx, ry, alpha in ellipses:
        a = int(255 * alpha)
        d.ellipse([int((cx - rx) * S), int((cy - ry) * S),
                   int((cx + rx) * S), int((cy + ry) * S)],
                  fill=(color[0], color[1], color[2], a))
    layer = layer.filter(ImageFilter.GaussianBlur(int(95 * S)))
    return Image.alpha_composite(img.convert('RGBA'), layer)


def rounded_mask(size, radius):
    m = Image.new('L', size, 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, size[0] - 1, size[1] - 1],
                                        radius=radius, fill=255)
    return m


def make_card(card):
    img = add_glow(base_bg(), card['accent'], card['glow'])

    # 标题（轻微阴影提升对比）
    font = ImageFont.truetype(FONT_BOLD, int(42 * S))
    d = ImageDraw.Draw(img)
    bbox = d.textbbox((0, 0), card['title'], font=font)
    tw = bbox[2] - bbox[0]
    tx = (W - tw) // 2
    ty = int(24 * S)
    d.text((tx + 1, ty + 2), card['title'], font=font, fill=(0, 0, 0, 160))
    d.text((tx, ty), card['title'], font=font, fill=(246, 249, 255, 255))

    # 标题下细装饰线
    d.rounded_rectangle([(W - int(64 * S)) // 2, int(88 * S),
                         (W + int(64 * S)) // 2, int(91 * S)],
                        radius=2, fill=(*card['accent'], 210))

    # 真实界面截图：裁掉底部 48px（旧版本号/分页栏），等比缩放
    src = Image.open(SHOTS / card['shot']).convert('RGB')
    src = src.crop((0, 0, src.width, src.height - 48))
    sw = int(1120 * S)
    sh = round(sw * src.height / src.width)
    shot = src.resize((sw, sh), Image.Resampling.LANCZOS).convert('RGBA')
    sx, sy = (W - sw) // 2, int(104 * S)
    radius = int(14 * S)

    # 投影
    shadow = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).rounded_rectangle(
        [sx, sy + int(10 * S), sx + sw, sy + sh + int(10 * S)],
        radius=radius + 2, fill=(0, 0, 0, 190))
    shadow = shadow.filter(ImageFilter.GaussianBlur(int(22 * S)))
    img = Image.alpha_composite(img, shadow)

    # 圆角截图
    img.paste(shot, (sx, sy), rounded_mask(shot.size, radius))

    # 细描边
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([sx, sy, sx + sw - 1, sy + sh - 1], radius=radius,
                        outline=(*card['accent'], 90), width=1)

    out = OUT / card['file']
    rgb = img.convert('RGB')
    rgb.save(out, format='PNG', optimize=True)
    size = out.stat().st_size
    assert rgb.size == (1920, 1080) and size <= 5 * 1024 * 1024, '不满足商店规格'
    print('[ok]', out.name, rgb.size, f'{size:,} bytes ({size/1024:.1f} KB)')
    return out


def make_preview(paths):
    """生成 4 张横排预览图，方便对照应用中心效果（非上传素材）"""
    tw, th = 300, 169
    gap, pad = 14, 22
    pw = pad * 2 + tw * 4 + gap * 3
    ph = th + pad * 2 + 34
    canvas = Image.new('RGB', (pw, ph), (12, 14, 24))
    d = ImageDraw.Draw(canvas)
    font = ImageFont.truetype(FONT_REG, 18)
    d.text((pad, 10), 'IPwatch · 应用介绍卡片预览（4 张，1920×1080）',
           font=font, fill=(215, 224, 240))
    for i, p in enumerate(paths):
        im = Image.open(p).resize((tw, th), Image.Resampling.LANCZOS)
        x = pad + i * (tw + gap)
        canvas.paste(im, (x, 42))
        d.rounded_rectangle([x, 42, x + tw - 1, 42 + th - 1], radius=4,
                            outline=(70, 80, 100), width=1)
    out = OUT / 'preview-4up.png'
    canvas.save(out, optimize=True)
    print('[ok]', out.name, out.stat().st_size, 'bytes')


if __name__ == '__main__':
    paths = [make_card(c) for c in CARDS]
    make_preview(paths)
