"""Rasterize the product mark at the sizes Windows uses for its shortcuts."""

import sys
from pathlib import Path

from PIL import Image, ImageDraw

icon = Image.new("RGBA", (256, 256))
draw = ImageDraw.Draw(icon)
draw.rounded_rectangle((8, 8, 248, 248), radius=54, fill="#282b27")
white = "#fffefa"
for points in (
    ((58, 128), (198, 128)),
    ((128, 58), (128, 198)),
    ((78, 148), (58, 128), (78, 108)),
    ((178, 108), (198, 128), (178, 148)),
    ((108, 78), (128, 58), (148, 78)),
    ((148, 178), (128, 198), (108, 178)),
):
    draw.line(points, fill=white, width=14, joint="curve")
icon.save(Path(sys.argv[1]), sizes=[(i, i) for i in (16, 24, 32, 48, 64, 128, 256)])
