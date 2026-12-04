"""Composes ad-ready images from the captured screenshots: docs/screenshots/promo/*.png (and promo/dark/).

    python3 scripts/demo/promo.py

Each image is 2880x1800 (16:10): a soft brand-green backdrop, the real screenshot in a rounded, shadowed window, and a
short headline. Wide shots sit under their headline; tall or narrow ones sit beside it. Nothing is retouched: the
pixels in the window are exactly the ones in docs/screenshots.
"""

import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parents[2] / "docs" / "screenshots"
W, H = 2880, 1800
FONT_DIR = Path("/usr/share/fonts/truetype/noto")
BOLD, REG = FONT_DIR / "NotoSans-Bold.ttf", FONT_DIR / "NotoSans-Regular.ttf"

THEMES = {
    "light": {
        "bg_a": (232, 246, 238), "bg_b": (246, 250, 247), "ink": (14, 26, 20), "muted": (72, 92, 82),
        "accent": (11, 122, 75), "pill": (11, 122, 75), "pill_ink": (255, 255, 255), "shadow": 70,
    },
    "dark": {
        "bg_a": (9, 30, 22), "bg_b": (10, 14, 13), "ink": (240, 248, 243), "muted": (160, 184, 172),
        "accent": (52, 211, 153), "pill": (52, 211, 153), "pill_ink": (6, 24, 16), "shadow": 160,
    },
}

# file, headline, sub-line, layout ("top" puts the image under the text, "side" beside it)
SLIDES = [
    ("04-dashboard", "One research desk for NGX, US stocks and crypto", "Breadth, movers, signals and your portfolio, in one calm screen.", "top"),
    ("06-signals", "Every signal says whether its rule beats chance", "Entry, stop, target and an honest chance of profit after costs.", "side"),
    ("07-stock-panel", "See the best trade you could have made", "Candles, averages and a hindsight overlay on every stock.", "top"),
    ("17-naira-reality", "Know what your naira has to beat", "Inflation, T-bill yields and the dollar, beside every holding.", "top"),
    ("10-dividends-us", "Never miss an ex-dividend date", "Buy-by dates worked out for you, for NGX and US stocks.", "side"),
    ("05-movers-heatmap", "The whole market at a glance", "Gainers, losers and a heatmap of the biggest names.", "top"),
    ("11-news-and-community", "Headlines, and what members think", "News read for tone, beside a community that has to say why.", "top"),
    ("19-crypto-staking", "Crypto, with the yields spelled out", "Staking returns with the risks that come with them.", "top"),
]

# added later, numbered after the mobile pair so the earlier file names stay put
EXTRA = [
    ("28-stock-buy-signal", "A plan for every signal, and an honest label", "Entry, stop, target and chance of profit, with 'no proven edge' said out loud.", "side"),
    ("24-sign-up", "Free to start. No card required.", "Create an account and be set up in a minute.", "top"),
]


def font(path, size):
    return ImageFont.truetype(str(path), size)


def backdrop(t):
    """Diagonal wash from the top-left corner: built at 1/40 size and scaled up (smooth, and fast)."""
    w, h = W // 40, H // 40
    small = Image.new("RGB", (w, h))
    px = small.load()
    for y in range(h):
        for x in range(w):
            k = max(0.0, 1 - ((x / w) * 0.55 + (y / h) * 0.9))
            px[x, y] = tuple(round(t["bg_b"][i] + (t["bg_a"][i] - t["bg_b"][i]) * k) for i in range(3))
    return small.resize((W, H), Image.BICUBIC)


def window(shot, max_w, max_h, t, radius=40):
    """The screenshot scaled to fit, with rounded corners and a soft shadow, as an RGBA layer with padding."""
    s = min(max_w / shot.width, max_h / shot.height)
    shot = shot.resize((round(shot.width * s), round(shot.height * s)), Image.LANCZOS).convert("RGBA")
    mask = Image.new("L", shot.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, *shot.size), radius, fill=255)
    pad = 120
    layer = Image.new("RGBA", (shot.width + pad * 2, shot.height + pad * 2), (0, 0, 0, 0))
    sh = Image.new("RGBA", layer.size, (0, 0, 0, 0))
    ImageDraw.Draw(sh).rounded_rectangle((pad, pad + 30, pad + shot.width, pad + 30 + shot.height), radius, fill=(8, 30, 20, t["shadow"]))
    layer.alpha_composite(sh.filter(ImageFilter.GaussianBlur(46)))
    layer.paste(shot, (pad, pad), mask)
    return layer, pad


def wrap(draw, text, fnt, width):
    lines, line = [], ""
    for word in text.split():
        trial = f"{line} {word}".strip()
        if draw.textlength(trial, font=fnt) <= width:
            line = trial
        else:
            lines.append(line)
            line = word
    return lines + [line]


def brand(draw, x, y, t):
    draw.rounded_rectangle((x, y, x + 84, y + 84), 22, fill=t["accent"])
    pts = [(x + 18, y + 56), (x + 34, y + 40), (x + 46, y + 50), (x + 66, y + 28)]
    draw.line(pts, fill=(255, 255, 255), width=8, joint="curve")
    f = font(BOLD, 56)
    draw.text((x + 108, y + 8), "nVest", font=font(REG, 56), fill=t["ink"])
    draw.text((x + 108 + draw.textlength("nVest", font=font(REG, 56)), y + 8), "Padi", font=f, fill=t["accent"])


def slide(src, head, sub, layout, t, out):
    shot = Image.open(src).convert("RGB")
    img = backdrop(t)
    d = ImageDraw.Draw(img)
    brand(d, 140, 110, t)
    if layout == "top":
        hf, sf = font(BOLD, 100), font(REG, 48)
        lines = wrap(d, head, hf, 2640)
        y = 270
        for ln in lines:
            d.text((140, y), ln, font=hf, fill=t["ink"])
            y += 120
        d.text((140, y + 10), sub, font=sf, fill=t["muted"])
        top, bottom = y + 130, H - 90
        layer, pad = window(shot, W - 280, bottom - top, t)
        inner = layer.height - 2 * pad
        img.paste(layer, ((W - layer.width) // 2, top + (bottom - top - inner) // 2 - pad), layer)
    else:
        hf, sf = font(BOLD, 96), font(REG, 48)
        col = 900
        y = 330
        for ln in wrap(d, head, hf, col):
            d.text((140, y), ln, font=hf, fill=t["ink"])
            y += 116
        for ln in wrap(d, sub, sf, col):
            d.text((140, y + 30), ln, font=sf, fill=t["muted"])
            y += 66
        layer, pad = window(shot, W - 140 - col - 200 - 140, H - 160, t)
        img.paste(layer, (W - layer.width - 60, (H - layer.height) // 2), layer)
    img.save(out, optimize=True)
    print("promo", out.relative_to(ROOT))


def phones(left, right, t, out):
    """Two phone-shaped captures under a headline, like an app-store pair."""
    img = backdrop(t)
    d = ImageDraw.Draw(img)
    brand(d, 140, 110, t)
    d.text((140, 270), "The same research desk on your phone", font=font(BOLD, 100), fill=t["ink"])
    d.text((140, 400), "Signals, charts and your portfolio, one tap away.", font=font(REG, 48), fill=t["muted"])
    pair = []
    for path in (left, right):
        s = Image.open(path).convert("RGB")
        s = s.crop((0, 0, s.width, min(s.height, round(s.width * 2.16))))
        pair.append(window(s, 640, 1100, t, radius=90))
    total = sum(l.width for l, _ in pair) + 80
    x = (W - total) // 2
    for i, (layer, pad) in enumerate(pair):
        img.paste(layer, (x, 520 + (50 if i else 0) - pad + 60), layer)
        x += layer.width + 80
    img.save(out, optimize=True)
    print("promo", out.relative_to(ROOT))


def steps(shots, t, out):
    """The three onboarding steps side by side under a headline."""
    img = backdrop(t)
    d = ImageDraw.Draw(img)
    brand(d, 140, 110, t)
    d.text((140, 270), "Set up in under a minute", font=font(BOLD, 100), fill=t["ink"])
    d.text((140, 400), "Pick your market, add a few stocks, choose where alerts go.", font=font(REG, 48), fill=t["muted"])
    layers = []
    for path in shots:
        s = Image.open(path).convert("RGB")
        layers.append(window(s, 1000, 760, t, radius=44))
    total = sum(l.width - 2 * pad for l, pad in layers) + 70 * (len(layers) - 1)
    x = (W - total) // 2
    for layer, pad in layers:
        inner = layer.height - 2 * pad
        img.paste(layer, (x - pad, 520 + (H - 520 - inner) // 4 - pad), layer)
        x += layer.width - 2 * pad + 70
    img.save(out, optimize=True)
    print("promo", out.relative_to(ROOT))


def main():
    for name, t in THEMES.items():
        src = ROOT / ("dark" if name == "dark" else "")
        out_dir = ROOT / "promo" / ("dark" if name == "dark" else "")
        out_dir.mkdir(parents=True, exist_ok=True)
        for n, (f, head, sub, layout) in enumerate(SLIDES, 1):
            slide(src / f"{f}.png", head, sub, layout, t, out_dir / f"{n:02d}-{f.split('-', 1)[1]}.png")
        phones(src / "21-mobile-dashboard.png", src / "23-mobile-stock-panel.png", t, out_dir / f"{len(SLIDES) + 1:02d}-mobile-pair.png")
        for n, (f, head, sub, layout) in enumerate(EXTRA, len(SLIDES) + 2):
            slide(src / f"{f}.png", head, sub, layout, t, out_dir / f"{n:02d}-{f.split('-', 1)[1]}.png")
        steps([src / f"{n}.png" for n in ("25-onboarding-market", "26-onboarding-watchlist", "27-onboarding-alerts")], t, out_dir / f"{len(SLIDES) + 2 + len(EXTRA):02d}-onboarding-steps.png")


if __name__ == "__main__":
    sys.exit(main())
