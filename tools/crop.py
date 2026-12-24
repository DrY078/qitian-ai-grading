#!/usr/bin/env python3
# crop.py — 裁切放大卷面局部，看不清时用
# 用法：
#   python tools/crop.py <输入图> <输出图> <x> <y> <宽> <高> [放大倍数]
#   例：python tools/crop.py data/shots/A-001.jpg tmp.png 0 400 800 300 2
import sys
from PIL import Image

def main():
    if len(sys.argv) < 7:
        print('usage: crop.py <in> <out> <x> <y> <w> <h> [scale]')
        sys.exit(1)
    src, out = sys.argv[1], sys.argv[2]
    x, y, w, h = map(int, sys.argv[3:7])
    scale = float(sys.argv[7]) if len(sys.argv) > 7 else 2.0
    im = Image.open(src).convert('RGB')
    W, H = im.size
    x, y = max(0, x), max(0, y)
    w, h = min(w, W - x), min(h, H - y)
    crop = im.crop((x, y, x + w, y + h))
    if scale != 1.0:
        crop = crop.resize((int(w * scale), int(h * scale)), Image.LANCZOS)
    crop.save(out, quality=92)
    print(f'saved {out} ({crop.size[0]}x{crop.size[1]})')

if __name__ == '__main__':
    main()
