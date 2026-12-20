import os
from PIL import Image

d = os.path.dirname(os.path.abspath(__file__))
names = [
    "01-baseline-v1.0-demo-console.png",
    "02-baseline-buyer-progress-paid.png",
    "03-switch-v1.1-old-order-unchanged.png",
    "04-switch-v1.1-new-200h-allowed.png",
    "05-switch-v1.1-240h-boundary-rejected.png",
    "06-rollback-v1.0-refunded-old-order.png",
    "07-rollback-buyer-progress-old-refunded.png",
]
imgs = [Image.open(os.path.join(d, n)).convert("RGB") for n in names]
W = 900
scaled = []
for im in imgs:
    h = int(im.height * W / im.width)
    scaled.append(im.resize((W, h), Image.LANCZOS))
H = max(im.height for im in scaled)
frames = []
for im in scaled:
    canvas = Image.new("RGB", (W, H), (255, 255, 255))
    canvas.paste(im, (0, 0))
    frames.append(canvas)
out = os.path.join(d, "演示回放.gif")
frames[0].save(out, save_all=True, append_images=frames[1:], duration=2600, loop=0, optimize=True)
print("gif:", out, os.path.getsize(out), "bytes", "frames:", len(frames), W, "x", H)
