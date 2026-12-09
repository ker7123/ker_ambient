# SPDX-License-Identifier: GPL-3.0-or-later
# 140x140 tile icon: a colour bar (ambient light strip) on a dark rounded tile (as ker_cluster_toggle/tools/make_icon.py). Needs Pillow.
#   python tools/make_icon.py <out.png>
import sys, colorsys
from PIL import Image, ImageDraw
out = sys.argv[1] if len(sys.argv) > 1 else "ker_ambient_test_icon.png"
S = 4; N = 140 * S
img = Image.new("RGBA", (N, N), (0, 0, 0, 0)); d = ImageDraw.Draw(img)
d.rounded_rectangle([8 * S, 8 * S, N - 8 * S, N - 8 * S], radius=28 * S, fill=(28, 32, 44, 255))
x0, x1, y = 28 * S, N - 28 * S, 70 * S
for x in range(x0, x1):
    r, g, b = colorsys.hsv_to_rgb((x - x0) / (x1 - x0) * 0.8, 0.85, 1.0)
    d.line([(x, y - 9 * S), (x, y + 9 * S)], fill=(int(r * 255), int(g * 255), int(b * 255), 255))
d.rounded_rectangle([x0 - 2 * S, y - 11 * S, x1 + 2 * S, y + 11 * S], radius=11 * S, outline=(240, 242, 245, 255), width=3 * S)
img.resize((140, 140), Image.LANCZOS).save(out)
