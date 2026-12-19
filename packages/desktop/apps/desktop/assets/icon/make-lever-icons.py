"""Builds every Lever icon from one drawing: a lever (plank) tipping on a fulcrum, lifting a load.

Run from anywhere: python3 make-lever-icons.py   (needs rsvg-convert, iconutil, Pillow; ImageMagick `magick` for .ico)

Writes, per channel (accent colour differs so side-by-side installs are told apart):
  assets/icon/        beta/default   violet   -> icon.icns, icon.ico, icon-1024.png, art-512.png, linux/<n>.png
  assets/icon-dev/    dev/local      amber    -> the same + icon.png, 32x32.png, 64x64.png, 128x128.png, 128x128@2x.png
  assets/icon-prod/   stable         mint     -> the same + icon.icon (Liquid Glass layer)
  assets/stray-icon.icns, assets/lever-mark.svg, apps/web/pwa/icons/*  (PWA, favicons, maskable)
art-512.png is the full-bleed rounded art; the .icns places it on Apple's icon grid (824/1024 body, soft shadow).
"""
import os, subprocess, tempfile, shutil
from PIL import Image
import numpy as np
from scipy import ndimage as ndi

HERE = os.path.dirname(os.path.abspath(__file__))
ASSETS = os.path.dirname(HERE)
WEB = os.path.abspath(os.path.join(ASSETS, "..", "..", "web", "pwa", "icons"))
CHANNELS = {"icon": "#A78BFA", "icon-dev": "#FFB454", "icon-prod": "#5EEAD4"}


def svg(accent, rounded=True, scale=1.0):
    """512 x 512 drawing. `scale` shrinks the glyph about the centre (maskable safe zone)."""
    rx = 112 if rounded else 0
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#20252D"/>
      <stop offset="1" stop-color="#0E1014"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="{rx}" fill="url(#bg)"/>
  <g transform="translate(256 256) scale({scale}) translate(-256 -256)">
    <path d="M256 300 L192 396 H320 Z" fill="#F4F6F8" stroke="#F4F6F8" stroke-width="14" stroke-linejoin="round"/>
    <g transform="rotate(16 256 284)">
      <rect x="84" y="268" width="344" height="32" rx="16" fill="#F4F6F8"/>
      <circle cx="132" cy="232" r="36" fill="{accent}"/>
    </g>
    <rect x="156" y="400" width="200" height="16" rx="8" fill="{accent}"/>
  </g>
</svg>
'''


def render(svg_text, px, out):
    with tempfile.NamedTemporaryFile("w", suffix=".svg", delete=False) as f:
        f.write(svg_text)
    subprocess.run(["rsvg-convert", "-w", str(px), "-h", str(px), f.name, "-o", out], check=True)
    os.unlink(f.name)


def on_icon_grid(art, s):
    body = round(s * 824 / 1024)
    a = art.resize((body, body), Image.LANCZOS)
    out = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    off = (s - body) // 2
    m = np.zeros((s, s))
    m[off:off + body, off:off + body] = np.asarray(a)[..., 3] / 255
    sh = ndi.gaussian_filter(ndi.shift(m, (12 * s / 1024, 0), order=1), 12 * s / 1024) * 0.35
    out.putalpha(Image.fromarray((sh * 255 + 0.5).astype(np.uint8)))
    out.alpha_composite(a, (off, off))
    return out


def icns(art, dest):
    slots = {"16x16": 16, "16x16@2x": 32, "32x32": 32, "32x32@2x": 64, "128x128": 128, "128x128@2x": 256,
             "256x256": 256, "256x256@2x": 512, "512x512": 512, "512x512@2x": 1024}
    with tempfile.TemporaryDirectory() as t:
        d = os.path.join(t, "icon.iconset")
        os.mkdir(d)
        for name, s in slots.items():
            on_icon_grid(art, s).save(os.path.join(d, f"icon_{name}.png"))
        subprocess.run(["iconutil", "-c", "icns", d, "-o", dest], check=True)


def build_channel(name, accent):
    d = os.path.join(ASSETS, name)
    os.makedirs(os.path.join(d, "linux"), exist_ok=True)
    art_path = os.path.join(d, "art-512.png")
    render(svg(accent), 512, art_path)
    art = Image.open(art_path).convert("RGBA")
    if name != "icon-prod":
        on_icon_grid(art, 1024).save(os.path.join(d, "icon-1024.png"))
    for n in (16, 22, 24, 32, 48, 64, 128, 256):
        art.resize((n, n), Image.LANCZOS).save(os.path.join(d, "linux", f"{n}.png"))
    # Windows: the exe, Start menu and taskbar icon.
    ico = os.path.join(ASSETS, "icon.ico") if name == "icon" else os.path.join(d, "icon.ico")
    subprocess.run(["magick", art_path, "-define", "icon:auto-resize=256,128,96,64,48,40,32,24,20,16", ico], check=True)
    icns_dest = os.path.join(d, "icon.icns") if name != "icon" else os.path.join(ASSETS, "icon.icns")
    icns(art, icns_dest)
    if name != "icon":
        art.save(os.path.join(d, "icon.png"))
        for n, f in ((32, "32x32"), (64, "64x64"), (128, "128x128"), (256, "128x128@2x")):
            art.resize((n, n), Image.LANCZOS).save(os.path.join(d, f"{f}.png"))
    if name == "icon-prod":
        # Liquid Glass layer: full-bleed square; the system applies its own mask.
        layer = os.path.join(d, "icon.icon", "Assets", "icon.png")
        render(svg(accent, rounded=False), 1024, layer)
    return art


def main():
    arts = {n: build_channel(n, a) for n, a in CHANNELS.items()}
    open(os.path.join(ASSETS, "lever-mark.svg"), "w").write(svg(CHANNELS["icon-prod"]))
    # The macOS tabs badge reuses a small icon.
    with tempfile.TemporaryDirectory() as t:
        d = os.path.join(t, "icon.iconset")
        os.mkdir(d)
        for name, s in {"16x16": 16, "16x16@2x": 32, "32x32": 32, "32x32@2x": 64}.items():
            on_icon_grid(arts["icon-dev"], s).save(os.path.join(d, f"icon_{name}.png"))
        subprocess.run(["iconutil", "-c", "icns", d, "-o", os.path.join(ASSETS, "stray-icon.icns")], check=True)
    # PWA: any-purpose icons, maskable (full-bleed square, glyph inside the 80% safe zone), favicons.
    os.makedirs(WEB, exist_ok=True)
    accent = CHANNELS["icon-prod"]
    for px in (192, 512):
        render(svg(accent), px, os.path.join(WEB, f"icon-{px}.png"))
        render(svg(accent, rounded=False, scale=0.72), px, os.path.join(WEB, f"maskable-{px}.png"))
    render(svg(accent, rounded=False, scale=0.86), 180, os.path.join(WEB, "apple-touch-icon.png"))
    for px in (32, 96):
        render(svg(accent), px, os.path.join(WEB, f"favicon-{px}.png"))


if __name__ == "__main__":
    main()
