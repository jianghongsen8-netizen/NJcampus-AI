#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""把 diagrams/*.svg 导出成 @2x 的 PNG（作品集用）。

为什么值得单独写一个脚本，而不是"我导好了放在那"：

  1. 导出是可复现的。评审拿到仓库能自己重跑一遍，而不是只能相信仓库里
     那张来路不明的 PNG（作品集里最容易夹带的就是这种"图"）。
  2. **渲染是唯一的排版验证手段。** 坐标算得再对，文字也可能溢出盒子、
     徽章也可能骑在边框上、底部区块也可能被画布裁掉 —— 这三种问题本轮
     全都真实发生了，而**看 SVG 源码一个都看不出来**。所以这个脚本同时
     是排版检查工具。

依赖：Microsoft Edge 的 headless 模式（Windows 自带，无需装 Chromium）。
      SVG 里的字体走系统字体栈，Edge 在 Windows 上能正确渲染中文。

用法：
    python -B portfolio_assets/export_png.py
    python -B portfolio_assets/export_png.py --scale 2
"""

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "portfolio_assets" / "diagrams"
OUT = ROOT / "portfolio_assets" / "diagrams_png"

EDGE_CANDIDATES = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]


def find_edge():
    for c in EDGE_CANDIDATES:
        if Path(c).is_file():
            return c
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--scale", type=float, default=2.0, help="导出倍率（默认 2）")
    args = ap.parse_args()

    edge = find_edge()
    if not edge:
        print("✗ 找不到 Microsoft Edge，无法导出 PNG。")
        print("  SVG 本身已经生成好了，可以用任意浏览器打开 diagrams/ 手动导出。")
        return 1

    svgs = sorted(SRC.glob("*.svg"))
    if not svgs:
        print("✗ diagrams/ 里没有 SVG，先跑 make_diagrams.py")
        return 1

    OUT.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix="svgpng_"))
    print("用 %s 导出 %d 张图（%.1fx）" % (Path(edge).name, len(svgs), args.scale))

    import re
    ok = 0
    try:
        for i, svg in enumerate(svgs):
            text = svg.read_text(encoding="utf-8")
            m = re.search(r'width="([\d.]+)" height="([\d.]+)"', text)
            if not m:
                print("  ✗ %s：读不到尺寸" % svg.name)
                continue
            w, h = float(m.group(1)), float(m.group(2))
            # Edge 的 --window-size 是 CSS 像素，--force-device-scale-factor 才放大位图
            html = tmp / ("d%d.html" % i)
            # 复制成 .html：直接截图 .svg 时 Edge 有时会按默认尺寸渲染而不是 viewBox
            shutil.copyfile(str(svg), str(html))
            png = OUT / (svg.stem + ".png")
            cmd = [
                edge, "--headless=new", "--disable-gpu", "--no-sandbox",
                "--hide-scrollbars", "--user-data-dir=%s" % (tmp / ("ud%d" % i)),
                "--virtual-time-budget=4000",
                "--force-device-scale-factor=%g" % args.scale,
                "--window-size=%d,%d" % (int(w), int(h)),
                "--screenshot=%s" % png,
                "file:///%s" % str(html).replace("\\", "/"),
            ]
            subprocess.run(cmd, capture_output=True, text=True, timeout=120)
            if png.is_file():
                print("  ✓ %-24s %dx%d  %s B" % (svg.stem, int(w * args.scale),
                                                 int(h * args.scale), png.stat().st_size))
                ok += 1
            else:
                print("  ✗ %s：截图未生成" % svg.name)
    finally:
        shutil.rmtree(str(tmp), ignore_errors=True)

    print("\n导出 %d/%d 张。输出目录：%s" % (ok, len(svgs), OUT.relative_to(ROOT)))
    if ok != len(svgs):
        return 1
    print("提醒：PNG 是派生产物，改图请改 make_diagrams.py 后重跑本脚本，不要手改 PNG。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
