"""Regenerate checked-in installer icons. Developer-only dependency: Pillow."""
from pathlib import Path
from PIL import Image, ImageDraw

assets = Path(__file__).parent / "assets"
assets.mkdir(exist_ok=True)
image = Image.new("RGBA", (1024, 1024))
draw = ImageDraw.Draw(image)
draw.rounded_rectangle((24, 24, 1000, 1000), radius=220, fill="#0b121b")
draw.polygon([(238, 410), (338, 646), (686, 646), (786, 410),
              (618, 494), (512, 278), (406, 494)], fill="#70dfcc")
draw.rounded_rectangle((335, 695, 689, 745), radius=25, fill="#70dfcc")
for x, y in [(238, 380), (512, 248), (786, 380)]:
    draw.ellipse((x - 42, y - 42, x + 42, y + 42), fill="#70dfcc")
image.save(assets / "icon.png")
image.save(assets / "icon.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
image.save(assets / "icon.icns")
