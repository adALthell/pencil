"""Pilot mode's status pill, drawn with PIL: a dark glass capsule at the top of the
screen with a turning reticle, the step it is on, the time and a scan line.

MODIFIED FOR PENCIL: restyled to ivory and antique-gold with serif lettering and
a deep red accent on blocked/error states. Zero Marvel/franchise assets.

Drawn 3x larger and scaled down, so edges are smooth (Tk's own shapes are jagged).
Everything outside the capsule is KEY, which the desktop window makes see-through.
"""

from __future__ import annotations

import functools
import math

from PIL import Image, ImageDraw, ImageFont

KEY = (1, 2, 3)  # the see-through colour of the desktop window
W, H = 440, 44  # logical size; scaled by the screen's size factor
SS = 3  # supersampling
ACCENT = {  # ivory & antique-gold palette; deep red on block/error
    "busy": (166, 124, 46),
    "done": (46, 111, 78),
    "halt": (139, 30, 36),
}


@functools.cache
def _font(name: str, size: int, variation: str = "") -> ImageFont.FreeTypeFont:
    try:
        f = ImageFont.truetype(name, size)
        if variation:
            f.set_variation_by_name(variation)
        return f
    except OSError:  # a font this PC lacks
        return ImageFont.load_default(size)


def mood(status: str) -> str:
    if status in ("done",):
        return "done"
    if status in ("stopped", "error", "blocked") or status.startswith("waiting"):
        return "halt"
    return "busy"


def _mix(a: tuple[int, ...], b: tuple[int, ...], t: float) -> tuple[int, ...]:
    return tuple(round(x + (y - x) * t) for x, y in zip(a, b, strict=False))


def render(status: str, step: int, secs: float, tick: int, scale: float) -> Image.Image:
    """One frame. *tick* counts frames (~14 a second) and drives the motion."""
    s = SS * scale
    w, h = round(W * s), round(H * s)
    acc = ACCENT[mood(status)]
    working = mood(status) == "busy" and status not in ("ready", "")
    img = Image.new("RGB", (w, h), KEY)

    # the capsule: a warm ivory gradient, masked to a rounded shape
    grad = Image.new("RGB", (1, h))
    for y in range(h):
        grad.putpixel((0, y), _mix((252, 249, 242), (239, 231, 214), y / h))
    mask = Image.new("L", (w, h), 0)
    md = ImageDraw.Draw(mask)
    md.rounded_rectangle((0, 0, w - 1, h - 1), radius=h // 2, fill=255)
    img.paste(grad.resize((w, h)), (0, 0), mask)

    d = ImageDraw.Draw(img)
    u = s  # one logical pixel
    # rim: antique gold (deep red on block/halt)
    rim = _mix((200, 182, 146), acc, 0.9 if (working or mood(status) == "halt") else 0.55)
    d.rounded_rectangle(
        (u * 0.5, u * 0.5, w - u * 1.5, h - u * 1.5),
        radius=h // 2,
        outline=rim,
        width=round(u * 1.4),
    )

    # one gold line (ripples when busy, circled in deep red when halted/blocked)
    cx, cy, r = 24 * u, h / 2, 10 * u
    if mood(status) == "halt":
        d.ellipse((cx - r, cy - r, cx + r, cy + r), outline=acc, width=round(u * 2.0))
    pts = []
    for i in range(17):
        t = i / 16
        px = cx - r * 0.72 + t * r * 1.44
        py = cy + (math.sin(t * math.pi * 2 + tick * 0.55) * r * 0.34 * math.sin(t * math.pi) if working else 0)
        pts.append((px, py))
    d.line(pts, fill=acc, width=round(u * 1.8), joint="curve")

    # PENCIL, letter-spaced serif
    x = 44 * u
    title = _font("georgia.ttf", round(14 * s))
    for ch in "PENCIL":
        d.text((x, cy), ch, font=title, fill=(35, 28, 20), anchor="lm")
        x += d.textlength(ch, font=title) + 2.2 * u
    x += 9 * u
    d.line((x, cy - 9 * u, x, cy + 9 * u), fill=(195, 178, 145), width=round(u))
    x += 11 * u

    # right side: elapsed time, and the way out while it works
    mono = _font("CascadiaMono.ttf", round(12 * s))
    small = _font("CascadiaMono.ttf", round(9 * s))
    right = w - 20 * u
    if secs > 0:
        d.text(
            (right, cy), f"{secs:4.1f}s", font=mono, fill=(111, 98, 78), anchor="rm"
        )
        right -= d.textlength(f"{secs:4.1f}s", font=mono) + 10 * u
    if working:
        label = "ESC×2"
        bw = d.textlength(label, font=small) + 10 * u
        d.rounded_rectangle(
            (right - bw, cy - 8 * u, right, cy + 8 * u),
            radius=round(4 * u),
            outline=(176, 152, 108),
            width=round(u),
        )
        d.text(
            (right - bw / 2, cy), label, font=small, fill=(111, 98, 78), anchor="mm"
        )
        right -= bw + 10 * u

    # step and status, cut to fit
    if step:
        num = f"{step:02d}"
        d.text((x, cy), num, font=mono, fill=acc, anchor="lm")
        x += d.textlength(num, font=mono) + 8 * u
    text = status or "ready"
    while text and d.textlength(text, font=mono) > right - x:
        text = text[:-2] + "…"
    d.text((x, cy), text, font=mono, fill=(58, 48, 34), anchor="lm")

    # subtle gold shimmer along the bottom while it works
    if working:
        span, y = w * 0.22, h - 3.2 * u
        head = (tick * 0.045 % 1.3 - 0.15) * w
        for i in range(24):
            t = i / 23
            x0 = head - span * (1 - t)
            seg = (x0, y, x0 + span / 23 + 1, y + 1.4 * u)
            if h / 2 < seg[0] < w - h / 2:
                d.rectangle(seg, fill=_mix((239, 231, 214), acc, t**2))

    return img.resize((round(W * scale), round(H * scale)), Image.LANCZOS)


if __name__ == "__main__":  # self-check: every state draws, at two sizes
    for st, n, sec in [("ready", 0, 0), ('click "Equals"', 3, 2.4), ("done", 4, 7.8)]:
        for sc in (1.0, 1.5):
            im = render(st, n, sec, 7, sc)
            assert im.size == (round(W * sc), round(H * sc))
            assert im.getpixel((0, 0)) == KEY  # the corner stays see-through
    assert mood("waiting for your yes") == "halt" and mood("looking") == "busy"
    print("pilot pill ok")
