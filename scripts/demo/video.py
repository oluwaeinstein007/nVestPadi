"""Renders the promo video from the real screenshots in docs/screenshots (no retouching of the app pixels).

    python3 scripts/demo/video.py                       # 1920x1080 landscape  -> docs/video/nvestpadi-promo-16x9.mp4
    ASPECT=9x16 python3 scripts/demo/video.py           # 1080x1920 vertical   -> docs/video/nvestpadi-promo-9x16.mp4
    THEME=light python3 scripts/demo/video.py           # light screenshots and backdrop
    START=12 END=16 OUT=/tmp/clip.mp4 python3 scripts/demo/video.py   # render just a slice (for checking)
    FRAME=14.5 python3 scripts/demo/video.py            # write one PNG (at OUT, default /tmp/frame.png) and stop
    CTA="Start free at example.com" python3 scripts/demo/video.py     # a line on the closing card

Frames are drawn with Pillow and piped to ffmpeg; the soundtrack is synthesised here too (a quiet chord bed, a pluck
line and a soft pulse, all generated from sine waves, so there is nothing to license).
"""

import math
import os
import struct
import subprocess
import sys
import wave
from functools import lru_cache
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parents[2]
SHOTS = ROOT / "docs" / "screenshots"
OUT_DIR = ROOT / "docs" / "video"
FONT_DIR = Path("/usr/share/fonts/truetype/noto")
BOLD, REG = FONT_DIR / "NotoSans-Bold.ttf", FONT_DIR / "NotoSans-Regular.ttf"

ASPECT = os.environ.get("ASPECT", "16x9")
PORTRAIT = ASPECT == "9x16"
W, H = (1080, 1920) if PORTRAIT else (1920, 1080)
FPS = 30
THEME = os.environ.get("THEME", "dark")
CTA = os.environ.get("CTA", "")
TOTAL = 36.0

THEMES = {
    "dark": {
        "bg_a": (12, 44, 32), "bg_b": (8, 12, 11), "ink": (240, 248, 243), "muted": (160, 184, 172),
        "accent": (52, 211, 153), "accent_ink": (6, 24, 16), "shadow": 200, "edge": (52, 74, 66), "bad": (248, 113, 113),
    },
    "light": {
        "bg_a": (222, 243, 232), "bg_b": (247, 251, 248), "ink": (14, 26, 20), "muted": (72, 92, 82),
        "accent": (11, 122, 75), "accent_ink": (255, 255, 255), "shadow": 90, "edge": (205, 222, 213), "bad": (200, 52, 52),
    },
}
T = THEMES[THEME]
SHOT_DIR = SHOTS / ("dark" if THEME == "dark" else "")


# ---------------------------------------------------------------- helpers

def clamp(x, a=0.0, b=1.0):
    return max(a, min(b, x))


def prog(t, a, b):
    return clamp((t - a) / (b - a))


def out_cubic(x):
    return 1 - (1 - x) ** 3


def in_out(x):
    return 3 * x * x - 2 * x ** 3


def out_back(x, s=1.4):
    x -= 1
    return 1 + (s + 1) * x ** 3 + s * x ** 2


def lerp(a, b, k):
    return a + (b - a) * k


@lru_cache(maxsize=None)
def font(bold, size):
    return ImageFont.truetype(str(BOLD if bold else REG), size)


@lru_cache(maxsize=None)
def shot(name):
    return Image.open(SHOT_DIR / f"{name}.png").convert("RGB")


def S(v):
    """Scale a landscape pixel value to the current canvas (phone cuts are 1080 wide)."""
    return round(v * (0.56 if PORTRAIT else 1))


def wrap(draw, text, fnt, width):
    lines, line = [], ""
    for word in text.split():
        trial = f"{line} {word}".strip()
        if draw.textlength(trial, font=fnt) <= width or not line:
            line = trial
        else:
            lines.append(line)
            line = word
    return lines + [line]


@lru_cache(maxsize=None)
def text_layer(text, size, bold, color, width, line_gap=1.16, align="left", accent_word=None):
    """Wrapped text as a transparent layer. `accent_word` is drawn in the accent colour."""
    fnt = font(bold, size)
    probe = ImageDraw.Draw(Image.new("RGB", (4, 4)))
    lines = []
    for para in text.split("\n"):
        lines += wrap(probe, para, fnt, width)
    lh = round(size * line_gap)
    layer = Image.new("RGBA", (width + 8, lh * len(lines) + size // 2), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    for i, ln in enumerate(lines):
        w = d.textlength(ln, font=fnt)
        x = {"left": 0, "center": (width - w) / 2, "right": width - w}[align]
        if accent_word and accent_word in ln:
            before, after = ln.split(accent_word, 1)
            d.text((x, i * lh), before, font=fnt, fill=color)
            x2 = x + d.textlength(before, font=fnt)
            d.text((x2, i * lh), accent_word, font=fnt, fill=T["accent"])
            d.text((x2 + d.textlength(accent_word, font=fnt), i * lh), after, font=fnt, fill=color)
        else:
            d.text((x, i * lh), ln, font=fnt, fill=color)
    return layer


def put(canvas, layer, x, y, alpha=1.0):
    if alpha <= 0.002:
        return
    if alpha < 0.998:
        layer = layer.copy()
        layer.putalpha(layer.getchannel("A").point(lambda v: int(v * alpha)))
    canvas.paste(layer, (round(x), round(y)), layer)


def text(canvas, s, x, y, size, bold=True, color=None, width=900, alpha=1.0, dy=0.0, align="left", accent_word=None):
    layer = text_layer(s, size, bold, color or T["ink"], width, align=align, accent_word=accent_word)
    put(canvas, layer, x, y + dy, alpha)
    return layer.height


def text_h(s, size, bold, width):
    return text_layer(s, size, bold, T["ink"], width).height


def reveal(t, start, dur=0.55):
    """(alpha, dy) for something that rises into place at `start`."""
    k = out_cubic(prog(t, start, start + dur))
    return k, (1 - k) * S(34)


@lru_cache(maxsize=None)
def backdrop():
    """Diagonal wash with a green glow, larger than the canvas so it can drift."""
    bw, bh = W + 240, H + 240
    w, h = bw // 30, bh // 30
    small = Image.new("RGB", (w, h))
    px = small.load()
    for y in range(h):
        for x in range(w):
            k = max(0.0, 1 - ((x / w) * 0.6 + (y / h) * 0.9)) ** 1.2
            g = max(0.0, 1 - math.hypot((x / w - 0.85), (y / h - 1.0)) * 1.7) ** 2 * 0.55
            px[x, y] = tuple(
                min(255, round(T["bg_b"][i] + (T["bg_a"][i] - T["bg_b"][i]) * min(1, k + g))) for i in range(3)
            )
    return small.resize((bw, bh), Image.BICUBIC)


def draw_bg(t):
    bg = backdrop()
    ox = round(120 + math.sin(t * 0.35) * 70)
    oy = round(120 + math.cos(t * 0.28) * 50)
    return bg.crop((ox, oy, ox + W, oy + H))


@lru_cache(maxsize=None)
def window_assets(w, h, radius):
    mask = Image.new("L", (w, h), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, w - 1, h - 1), radius, fill=255)
    pad = 110
    sh = Image.new("RGBA", (w + pad * 2, h + pad * 2), (0, 0, 0, 0))
    ImageDraw.Draw(sh).rounded_rectangle((pad, pad + 28, pad + w, pad + 28 + h), radius, fill=(0, 6, 3, T["shadow"]))
    return mask, sh.filter(ImageFilter.GaussianBlur(40)), pad


def window(canvas, name, rect, box=None, alpha=1.0, radius=None):
    """The screenshot (or a crop box of it, in source pixels) in a rounded, shadowed window at rect=(x, y, w, h)."""
    x, y, w, h = (round(v) for v in rect)
    if alpha <= 0.002 or w < 8 or h < 8:
        return
    radius = radius or S(30)
    src = shot(name)
    img = src.resize((w, h), Image.BICUBIC, box=box) if box else src.resize((w, h), Image.LANCZOS)
    mask, sh, pad = window_assets(w, h, radius)
    if alpha < 0.998:
        mask = mask.point(lambda v: int(v * alpha))
        sh = sh.copy()
        sh.putalpha(sh.getchannel("A").point(lambda v: int(v * alpha)))
    canvas.paste(sh, (x - pad, y - pad), sh)
    canvas.paste(img, (x, y), mask)
    d = ImageDraw.Draw(canvas)
    if alpha > 0.5:
        d.rounded_rectangle((x, y, x + w - 1, y + h - 1), radius, outline=T["edge"], width=2)


def pill(canvas, label, x, y, size=None, alpha=1.0, solid=False, dy=0):
    size = size or (S(28) if not PORTRAIT else 30)
    f = font(True, size)
    d0 = ImageDraw.Draw(Image.new("RGB", (4, 4)))
    tw = d0.textlength(label, font=f)
    pw, ph = round(tw + size * 1.4), round(size * 1.9)
    layer = Image.new("RGBA", (pw + 4, ph + 4), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    a = T["accent"]
    if solid:
        d.rounded_rectangle((0, 0, pw, ph), ph // 2, fill=a)
        d.text((size * 0.7, ph / 2), label, font=f, fill=T["accent_ink"], anchor="lm")
    else:
        d.rounded_rectangle((0, 0, pw, ph), ph // 2, fill=a + (46,), outline=a + (170,), width=2)
        d.text((size * 0.7, ph / 2), label, font=f, fill=a, anchor="lm")
    put(canvas, layer, x, y + dy, alpha)
    return pw


def logo(canvas, x, y, size, alpha=1.0, word=True):
    k = size / 84
    layer = Image.new("RGBA", (round(520 * k), round(90 * k)), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.rounded_rectangle((0, 0, 84 * k, 84 * k), 22 * k, fill=T["accent"])
    pts = [(18, 56), (34, 40), (46, 50), (66, 28)]
    d.line([(px * k, py * k) for px, py in pts], fill=(255, 255, 255), width=round(8 * k), joint="curve")
    if word:
        f1, f2 = font(False, round(56 * k)), font(True, round(56 * k))
        d.text((108 * k, 8 * k), "nVest", font=f1, fill=T["ink"])
        d.text((108 * k + d.textlength("nVest", font=f1), 8 * k), "Padi", font=f2, fill=T["accent"])
    put(canvas, layer, x, y, alpha)


def underline_sweep(canvas, x, y, w, k, thickness=6):
    if k <= 0:
        return
    ImageDraw.Draw(canvas).rounded_rectangle((x, y, x + w * k, y + thickness), thickness // 2, fill=T["accent"])


def footer(canvas, alpha=1.0):
    msg = "Screens show a demo account. Market data as of 2026-12-01. Not investment advice."
    layer = text_layer(msg, S(22), False, T["muted"], W - 2 * S(110), align="center" if PORTRAIT else "left")
    put(canvas, layer, S(110) if not PORTRAIT else 0, H - (S(54) if not PORTRAIT else 90), alpha * 0.8)


# ---------------------------------------------------------------- layout

M = S(110)  # side margin


def lay_top(win_aspect, head_lines=2, pa=None):
    """Headline above, window below. Landscape windows bleed off the bottom edge; portrait ones fill the space under the
    headline (`pa` forces their aspect so wide shots become a crop). Returns (text_x, text_y, text_w, win_rect)."""
    if PORTRAIT:
        ww = W - 100
        wh = round(ww / (pa or win_aspect))
        top, bottom = 760, H - 110
        wh = min(wh, bottom - top)
        ww = round(wh * (pa or win_aspect)) if pa or wh < ww / win_aspect else ww
        return 70, 170, W - 140, ((W - ww) // 2, top + (bottom - top - wh) // 2, ww, wh)
    ww = min(1560, round(W - 2 * 150))
    wh = round(ww / win_aspect)
    return M, 130, 1700, ((W - ww) // 2, 345, ww, wh)


def fit_box(src_size, ra, cx, cy, zoom=1.0):
    """Largest crop box at aspect `ra` (shrunk by `zoom`), centred on (cx, cy) and kept inside the image."""
    sw, sh = src_size
    return crop_box(src_size, ra, cx, cy, min(sw, sh * ra) / zoom)


def lay_side(win_aspect, right=True):
    if PORTRAIT:
        return lay_top(win_aspect)
    wh = H - 150
    ww = min(round(wh * win_aspect), 1000)
    wh = round(ww / win_aspect)
    wy = (H - wh) // 2
    if right:
        return M, 230, 640, (W - ww - 90, wy, ww, wh)
    return W - M - 640, 230, 640, (90, wy, ww, wh)


def crop_box(src_size, rect_aspect, cx, cy, width):
    """A crop box of the given width (source px), centred on (cx, cy), at the window's aspect, kept inside the image."""
    sw, sh = src_size
    h = width / rect_aspect
    x0 = clamp(cx - width / 2, 0, sw - width)
    y0 = clamp(cy - h / 2, 0, sh - h)
    return (x0, y0, x0 + width, y0 + h)


def mix_box(a, b, k):
    return tuple(lerp(a[i], b[i], k) for i in range(4))


# ---------------------------------------------------------------- scenes

def scene_hook(c, t, dur):
    out = out_cubic(prog(t, dur - 0.4, dur))
    items = ["NGX website", "Broker PDFs", "Spreadsheets", "WhatsApp groups"]
    size = S(92) if not PORTRAIT else 100
    y0 = H // 2 - (S(250) if not PORTRAIT else 330)
    probe = ImageDraw.Draw(Image.new("RGB", (4, 4)))
    for i, s in enumerate(items):
        a, dy = reveal(t, 0.15 + i * 0.42, 0.45)
        fade = a * (1 - prog(t, 2.55, 3.0)) * (1 - out)
        yy = y0 + i * round(size * 1.28)
        put(c, text_layer(s, size, True, T["ink"], W, align="center"), -4, yy + dy, fade)
        # a sweep strikes each one through, top to bottom
        k = out_cubic(prog(t, 1.95 + i * 0.12, 2.3 + i * 0.12))
        tw = probe.textlength(s, font=font(True, size))
        if k > 0 and fade > 0.01:
            x0 = (W - tw) / 2 - 14
            line = Image.new("RGBA", (round(tw + 28), 12), (0, 0, 0, 0))
            ImageDraw.Draw(line).rounded_rectangle((0, 0, (tw + 28) * k, 9), 4, fill=T["bad"])
            put(c, line, x0, yy + dy + size * 0.68, fade)
    a, dy = reveal(t, 3.0, 0.6)
    text(c, "There is a better way.", 0, H // 2 - S(60) - (0 if not PORTRAIT else 60), S(104) if not PORTRAIT else 96, True,
         width=W, alpha=a * (1 - out), dy=dy, align="center", accent_word="better way.")


def scene_dashboard(c, t, dur):
    out = out_cubic(prog(t, dur - 0.4, dur))
    aspect = 2880 / 1800
    tx, ty, tw, (wx, wy, ww, wh) = lay_top(aspect, pa=1.0)
    ra = ww / wh
    logo(c, tx, S(48) if not PORTRAIT else 70, S(60) if not PORTRAIT else 76, alpha=out_cubic(prog(t, 0, 0.5)) * (1 - out))
    a, dy = reveal(t, 0.25)
    hy = ty + (0 if not PORTRAIT else 120)
    text(c, "One research desk for NGX, US stocks and crypto", tx, hy, S(66) if not PORTRAIT else 70, True, width=tw,
         alpha=a * (1 - out), dy=dy)
    a2, dy2 = reveal(t, 0.6)
    sub_y = hy + text_h("One research desk for NGX, US stocks and crypto", S(66) if not PORTRAIT else 70, True, tw) + S(10)
    text(c, "Breadth, movers, signals and your portfolio, in one calm screen.", tx, sub_y, S(32) if not PORTRAIT else 38, False,
         T["muted"], width=tw, alpha=a2 * (1 - out), dy=dy2)
    k = out_back(prog(t, 0.5, 1.5), 0.8)
    if PORTRAIT:
        box = mix_box(fit_box((2880, 1800), ra, 760, 900), fit_box((2880, 1800), ra, 2200, 700, 1.15), in_out(prog(t, 1.4, dur - 0.2)))
    else:
        box = mix_box((0, 0, 2880, 1800), crop_box((2880, 1800), aspect, 1500, 700, 2250), in_out(prog(t, 1.8, dur - 0.2)))
    window(c, "04-dashboard", (wx, wy + (1 - k) * 420 + out * 60, ww, wh), box, alpha=out_cubic(prog(t, 0.45, 1.1)) * (1 - out))


def scene_signals(c, t, dur):
    out = out_cubic(prog(t, dur - 0.4, dur))
    aspect = 1000 / 930 if not PORTRAIT else 0.86
    tx, ty, tw, (wx, wy, ww, wh) = lay_side(aspect, right=True)
    size = S(64) if not PORTRAIT else 74
    a, dy = reveal(t, 0.2)
    head = "Every signal says whether its rule beats chance"
    hh = text(c, head, tx, ty, size, True, width=tw, alpha=a * (1 - out), dy=dy)
    a2, dy2 = reveal(t, 0.55)
    text(c, "Entry, stop, target and an honest chance of profit after costs.", tx, ty + hh + S(14), S(30) if not PORTRAIT else 36, False,
         T["muted"], width=tw, alpha=a2 * (1 - out), dy=dy2)
    a3, dy3 = reveal(t, 1.0)
    px = pill(c, "Proven edge", tx, ty + hh + S(170) if not PORTRAIT else ty + hh + 190, alpha=a3 * (1 - out), dy=dy3)
    pill(c, "No proven edge", tx + px + S(18), ty + hh + S(170) if not PORTRAIT else ty + hh + 190, alpha=a3 * (1 - out), dy=dy3)
    chh = 1920 / (ww / wh)
    y0 = in_out(prog(t, 1.0, dur - 0.5)) * (2320 - chh)
    k = out_back(prog(t, 0.15, 1.0), 0.8)
    window(c, "06-signals", (wx + ((1 - k) * 360 if not PORTRAIT else 0), wy + ((1 - k) * 300 if PORTRAIT else 0) + out * 40, ww, wh),
           (0, y0, 1920, y0 + chh), alpha=out_cubic(prog(t, 0.15, 0.7)) * (1 - out))


def scene_chart(c, t, dur):
    out = out_cubic(prog(t, dur - 0.4, dur))
    aspect = 2880 / 1800
    tx, ty, tw, (wx, wy, ww, wh) = lay_top(aspect, pa=1.0)
    ra = ww / wh
    a, dy = reveal(t, 0.2)
    size = S(66) if not PORTRAIT else 70
    head = "See the best trade you could have made"
    hy = ty + (0 if not PORTRAIT else 120)
    hh = text(c, head, tx, hy, size, True, width=tw, alpha=a * (1 - out), dy=dy)
    a2, dy2 = reveal(t, 0.55)
    text(c, "A hindsight overlay on every chart. A ceiling, not a strategy.", tx, hy + hh + S(10), S(32) if not PORTRAIT else 38, False,
         T["muted"], width=tw, alpha=a2 * (1 - out), dy=dy2)
    full = (0, 0, 2880, 1800) if not PORTRAIT else fit_box((2880, 1800), ra, 2000, 900)
    zoom = crop_box((2880, 1800), ra, 2260, 760, 1240)
    zoom2 = crop_box((2880, 1800), ra, 2260, 1130, 1240)
    k = in_out(prog(t, 1.4, 2.6))
    box = mix_box(full, zoom, k)
    box = mix_box(box, zoom2, in_out(prog(t, 3.3, dur - 0.2)))
    kin = out_back(prog(t, 0.3, 1.3), 0.8)
    window(c, "07-stock-panel", (wx, wy + (1 - kin) * 400 + out * 50, ww, wh), box, alpha=out_cubic(prog(t, 0.3, 0.9)) * (1 - out))


def scene_naira(c, t, dur):
    out = out_cubic(prog(t, dur - 0.4, dur))
    aspect = 1920 / 484
    tx, ty, tw, (wx, wy, ww, wh) = lay_top(aspect)
    a, dy = reveal(t, 0.2)
    size = S(66) if not PORTRAIT else 78
    head = "Know what your naira has to beat"
    hy = ty + (0 if not PORTRAIT else 120)
    hh = text(c, head, tx, hy, size, True, width=tw, alpha=a * (1 - out), dy=dy)
    a2, dy2 = reveal(t, 0.55)
    text(c, "Dollar rate, inflation and the 364-day T-bill, from the CBN, beside every holding.", tx, hy + hh + S(10),
         S(32) if not PORTRAIT else 38, False, T["muted"], width=tw, alpha=a2 * (1 - out), dy=dy2)
    wy2 = (H // 2 + S(40)) if not PORTRAIT else 900
    ww2 = ww
    wh2 = round(ww2 / aspect)
    kin = out_back(prog(t, 0.4, 1.3), 0.9)
    wx2 = wx
    y = wy2 - wh2 // 2 + (1 - kin) * 300 + out * 40
    window(c, "17-naira-reality", (wx2, y, ww2, wh2), None, alpha=out_cubic(prog(t, 0.4, 0.9)) * (1 - out))
    # spotlight each card in turn: x ranges in the 1920px source
    cards = [(62, 648), (668, 1252), (1272, 1858)]
    s = ww2 / 1920
    d = ImageDraw.Draw(c)
    for i, (x0, x1) in enumerate(cards):
        k = prog(t, 1.5 + i * 0.7, 1.9 + i * 0.7) * (1 - prog(t, 2.1 + i * 0.7, 2.5 + i * 0.7)) if i < 2 else prog(t, 2.9, 3.3)
        if k > 0 and out < 0.5:
            r = (wx2 + x0 * s, y + 172 * s, wx2 + x1 * s, y + 366 * s)
            d.rounded_rectangle(r, round(26 * s), outline=T["accent"], width=max(3, round(5 * s * k)))
    # the three numbers it compares, as chips
    a3, dy3 = reveal(t, 3.0, 0.5)
    yy = y + wh2 + S(44)
    x = wx2
    for lab in ("Dollar", "Inflation", "T-bill"):
        x += pill(c, lab, x, yy, alpha=a3 * (1 - out), dy=dy3) + S(14)


def scene_montage(c, t, dur):
    out = out_cubic(prog(t, dur - 0.35, dur))
    cards = [
        ("05-movers-heatmap", "The whole market at a glance", "Gainers, losers and a heatmap of the biggest names.", "Heatmap"),
        ("10-dividends-us", "Never miss an ex-dividend date", "Buy-by dates worked out for you, NGX and US.", "Dividends"),
        ("11-news-and-community", "Headlines, and what members think", "News read for tone, beside a community that has to say why.", "News + Community"),
        ("19-crypto-staking", "Crypto, with the yields spelled out", "Staking returns with the risks that come with them.", "Staking"),
    ]
    each = dur / len(cards)
    i = min(int(t / each), len(cards) - 1)
    lt = t - i * each
    name, head, sub, tag = cards[i]
    src_w, src_h = shot(name).size
    aspect = src_w / src_h
    right = i % 2 == 0
    tx, ty, tw, (wx, wy, ww, wh) = lay_side(aspect, right=right) if not PORTRAIT else lay_top(aspect)
    cut = out_cubic(prog(lt, each - 0.28, each)) if i < len(cards) - 1 else out
    cut = max(cut, out) if i == len(cards) - 1 else cut
    a, dy = reveal(lt, 0.0, 0.45)
    a *= 1 - cut
    pill(c, tag, tx, (ty - S(70)) if not PORTRAIT else 130, alpha=a, dy=dy, solid=True)
    size = S(60) if not PORTRAIT else 74
    hh = text(c, head, tx, ty + (0 if not PORTRAIT else 60), size, True, width=tw, alpha=a, dy=dy)
    a2, dy2 = reveal(lt, 0.2, 0.45)
    text(c, sub, tx, ty + hh + S(14) + (0 if not PORTRAIT else 60), S(30) if not PORTRAIT else 36, False, T["muted"], width=tw,
         alpha=a2 * (1 - cut), dy=dy2)
    k = out_back(prog(lt, 0.0, 0.7), 0.8)
    dx = (1 if right else -1) * (1 - k) * 420
    zoom = 1.0 + 0.08 * prog(lt, 0, each)
    box = (0, 0, src_w, src_h)
    cx, cy = src_w / 2, src_h * 0.45
    bw = src_w / zoom
    bh = bw / aspect
    box = (cx - bw / 2, max(0, cy - bh / 2), cx + bw / 2, max(0, cy - bh / 2) + bh)
    window(c, name, (wx + (dx if not PORTRAIT else 0), wy + (0 if not PORTRAIT else (1 - k) * 300) + cut * 40, ww, wh), box,
           alpha=out_cubic(prog(lt, 0, 0.4)) * (1 - cut))
    # progress dots
    for j in range(len(cards)):
        r = S(8)
        cx0 = (W // 2 - (len(cards) - 1) * S(22) + j * S(44)) if PORTRAIT else tx + j * S(30)
        cy0 = H - 130 if PORTRAIT else H - S(86)
        col = T["accent"] if j == i else T["edge"]
        ImageDraw.Draw(c).ellipse((cx0 - r, cy0 - r, cx0 + r, cy0 + r), fill=col)


def scene_phones(c, t, dur):
    out = out_cubic(prog(t, dur - 0.4, dur))
    a, dy = reveal(t, 0.15)
    tx = M if not PORTRAIT else 70
    ty = S(150) if not PORTRAIT else 190
    size = S(70) if not PORTRAIT else 82
    hh = text(c, "The same desk on your phone", tx, ty, size, True, width=1400 if not PORTRAIT else 940, alpha=a * (1 - out), dy=dy)
    a2, dy2 = reveal(t, 0.5)
    text(c, "Signals, charts and your portfolio, one tap away.", tx, ty + hh + S(10), S(32) if not PORTRAIT else 40, False, T["muted"],
         width=1400 if not PORTRAIT else 940, alpha=a2 * (1 - out), dy=dy2)
    names = ["21-mobile-dashboard", "22-mobile-signals", "23-mobile-stock-panel"]
    if PORTRAIT:
        names = [names[0], names[2]]
    ph_h = S(760) if not PORTRAIT else 1000
    ph_w = round(ph_h * 1170 / 2532)
    gap = S(70) if not PORTRAIT else 44
    total = ph_w * len(names) + gap * (len(names) - 1)
    x0 = (W - total) // 2
    base = H - ph_h + (S(70) if not PORTRAIT else 120)
    for i, n in enumerate(names):
        k = out_back(prog(t, 0.35 + i * 0.18, 1.2 + i * 0.18), 0.9)
        al = out_cubic(prog(t, 0.35 + i * 0.18, 0.8 + i * 0.18))
        lift = (1 - k) * 700 + out * 90
        window(c, n, (x0 + i * (ph_w + gap), base + lift - (i == 1) * S(60) - (60 if PORTRAIT and i == 1 else 0), ph_w, ph_h), None,
               alpha=al * (1 - out), radius=S(60) if not PORTRAIT else 56)
    # the middle phone drifts a touch higher: parallax
    return


def scene_end(c, t, dur):
    a = out_cubic(prog(t, 0.0, 0.7))
    k = out_back(prog(t, 0.0, 0.9), 1.1)
    size = S(150) if not PORTRAIT else 130
    lw = round(size * 403 / 84)
    lx = (W - lw) // 2
    ly = H // 2 - S(270) if not PORTRAIT else 560
    logo(c, lx, ly + (1 - k) * 40, size, alpha=a)
    a2, dy2 = reveal(t, 0.7)
    text(c, "Research before you invest.", 0 if not PORTRAIT else 70, ly + size + (S(60) if not PORTRAIT else 70), S(80) if not PORTRAIT else 80,
         True, width=W if not PORTRAIT else W - 140, alpha=a2, dy=dy2, align="center", accent_word="invest.")
    a3, dy3 = reveal(t, 1.2)
    chips = ["Free to start", "No card required", "Open source, self-host any time"]
    wtot = sum(ImageDraw.Draw(Image.new("RGB", (4, 4))).textlength(s, font=font(True, S(28))) + S(28) * 1.4 for s in chips) + S(16) * (len(chips) - 1)
    if PORTRAIT:
        yy = ly + size + 330
        for j, s in enumerate(chips):
            w = ImageDraw.Draw(Image.new("RGB", (4, 4))).textlength(s, font=font(True, S(28))) + S(28) * 1.4
            pill(c, s, (W - w) // 2, yy + j * 90, size=34, alpha=a3, dy=dy3)
    else:
        x = (W - wtot) // 2
        yy = ly + size + S(60) + S(150)
        for s in chips:
            x += pill(c, s, x, yy, alpha=a3, dy=dy3) + S(16)
    if CTA:
        a4, dy4 = reveal(t, 1.8)
        cw = ImageDraw.Draw(Image.new("RGB", (4, 4))).textlength(CTA, font=font(True, S(40) if not PORTRAIT else 48)) + 90
        bx, by = (W - cw) // 2, (H // 2 + S(330) if not PORTRAIT else ly + size + 560)
        d = ImageDraw.Draw(c)
        d.rounded_rectangle((bx, by + dy4, bx + cw, by + dy4 + S(84)), S(42), fill=T["accent"])
        d.text((bx + cw / 2, by + dy4 + S(42)), CTA, font=font(True, S(40) if not PORTRAIT else 48), fill=T["accent_ink"], anchor="mm")
    footer(c, out_cubic(prog(t, 2.0, 2.6)))


# (start, duration, fn): sum of durations = TOTAL
SCENES = [
    (0.0, 4.2, scene_hook),
    (4.2, 5.0, scene_dashboard),
    (9.2, 5.6, scene_signals),
    (14.8, 5.4, scene_chart),
    (20.2, 4.4, scene_naira),
    (24.6, 5.6, scene_montage),
    (30.2, 3.0, scene_phones),
    (33.2, 2.8, scene_end),
]


def render(t):
    c = draw_bg(t).convert("RGB")
    for start, dur, fn in SCENES:
        if start <= t < start + dur + 1e-6:
            fn(c, t - start, dur)
            if fn in (scene_signals, scene_naira, scene_montage) and not PORTRAIT:
                footer(c, 0.9 * out_cubic(prog(t - start, 0.3, 0.8)) * (1 - out_cubic(prog(t - start, dur - 0.4, dur))))
            break
    # a hairline progress bar along the bottom edge
    ImageDraw.Draw(c).rectangle((0, H - 5, round(W * t / TOTAL), H), fill=T["accent"])
    return c


# ---------------------------------------------------------------- soundtrack

def synth(path, seconds=TOTAL, sr=44100):
    """Quiet pad + pluck arpeggio + soft pulse. Am - F - C - G at 100 BPM, 4 beats per chord."""
    bpm = 100
    beat = 60 / bpm
    chords = [(57, 60, 64), (53, 57, 60), (48, 52, 55), (55, 59, 62)]  # A3 C4 E4 / F3 A3 C4 / C3 E3 G3 / G3 B3 D4
    n = int(seconds * sr)
    buf = [0.0] * n
    f = lambda m: 440 * 2 ** ((m - 69) / 12)
    for bar in range(int(seconds / (beat * 4)) + 1):
        notes = chords[bar % 4]
        t0 = bar * beat * 4
        # pad: each chord tone as two detuned sines, swelling in and out of the bar
        for m in notes:
            for det in (-0.4, 0.4):
                fr = f(m) * (1 + det / 100)
                i0 = int(t0 * sr)
                ln = int(beat * 4 * sr * 1.15)
                for i in range(min(ln, n - i0)):
                    x = i / ln
                    env = math.sin(math.pi * min(1, x * 1.05)) ** 1.6
                    buf[i0 + i] += 0.045 * env * math.sin(2 * math.pi * fr * (i / sr))
        # bass note
        fr = f(notes[0] - 12)
        i0 = int(t0 * sr)
        ln = int(beat * 4 * sr)
        for i in range(min(ln, n - i0)):
            x = i / ln
            buf[i0 + i] += 0.11 * min(1, i / 800) * math.exp(-x * 1.6) * math.sin(2 * math.pi * fr * (i / sr))
        # pluck arpeggio: eighth notes, up and back
        arp = [notes[0] + 12, notes[1] + 12, notes[2] + 12, notes[1] + 24, notes[2] + 12, notes[1] + 12, notes[0] + 12, notes[2]]
        if bar >= 1:
            for j in range(8):
                fr = f(arp[j])
                i0 = int((t0 + j * beat / 2) * sr)
                ln = int(0.55 * sr)
                for i in range(min(ln, n - i0)):
                    x = i / sr
                    buf[i0 + i] += 0.05 * math.exp(-x * 7) * (math.sin(2 * math.pi * fr * x) + 0.3 * math.sin(4 * math.pi * fr * x))
        # soft pulse on each beat from bar 2 (a sine thump), hat on the offbeat from bar 4
        if bar >= 2:
            for j in range(4):
                i0 = int((t0 + j * beat) * sr)
                ln = int(0.22 * sr)
                for i in range(min(ln, n - i0)):
                    x = i / sr
                    buf[i0 + i] += 0.2 * math.exp(-x * 20) * math.sin(2 * math.pi * (48 + 70 * math.exp(-x * 35)) * x)
        if bar >= 4:
            for j in range(4):
                i0 = int((t0 + j * beat + beat / 2) * sr)
                ln = int(0.05 * sr)
                seed = 12345 + bar * 7 + j
                for i in range(min(ln, n - i0)):
                    seed = (seed * 1103515245 + 12345) & 0x7FFFFFFF
                    buf[i0 + i] += 0.018 * (1 - i / ln) * ((seed / 0x7FFFFFFF) * 2 - 1)
    # a rising swell into each scene change, and fade in/out overall
    for st, _, _ in SCENES[1:]:
        i0 = int((st - 0.5) * sr)
        for i in range(int(0.5 * sr)):
            x = i / (0.5 * sr)
            seed = (i * 2654435761) & 0xFFFF
            buf[i0 + i] += 0.012 * x * x * ((seed / 0xFFFF) * 2 - 1)
    peak = max(abs(v) for v in buf) or 1
    gain = 0.6 / peak
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        frames = bytearray()
        for i, v in enumerate(buf):
            t = i / sr
            fade = min(1, t / 1.0) * min(1, (seconds - t) / 2.0)
            frames += struct.pack("<h", int(max(-1, min(1, v * gain * fade)) * 32000))
        w.writeframes(bytes(frames))


# ---------------------------------------------------------------- main

def main():
    only = os.environ.get("FRAME")
    if only:
        out = Path(os.environ.get("OUT", "/tmp/frame.png"))
        render(float(only)).save(out)
        print("frame", out)
        return
    start = float(os.environ.get("START", 0))
    end = float(os.environ.get("END", TOTAL))
    default = OUT_DIR / f"nvestpadi-promo-{ASPECT}{'' if THEME == 'dark' else '-light'}.mp4"
    out = Path(os.environ.get("OUT", default))
    out.parent.mkdir(parents=True, exist_ok=True)
    wav = out.with_suffix(".wav")
    synth(wav)
    cmd = [
        "ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
        "-ss", str(start), "-t", str(end - start), "-i", str(wav),
        "-c:v", "libx264", "-preset", "slow", "-crf", "17", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
        "-c:a", "aac", "-b:a", "160k", "-shortest", str(out),
    ]
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    n0, n1 = round(start * FPS), round(end * FPS)
    for n in range(n0, n1):
        p.stdin.write(render(n / FPS).tobytes())
        if n % 60 == 0:
            print(f"  {n / FPS:5.1f}s / {end:.0f}s", flush=True)
    p.stdin.close()
    p.wait()
    wav.unlink(missing_ok=True)
    print("wrote", out)


if __name__ == "__main__":
    main()
