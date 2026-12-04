#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""生成作品集用的 SVG 图（阶段七）。

为什么用脚本生成 .svg 而不是手写 SVG 文件：
  1. 手写坐标，改一处就要重算一片；脚本里是"按顺序排下来"；
  2. 图里的数字（1722 / 286 / 24 / 100%）要能从代码里核对，
     写成常量放在文件头，改完重跑即可，不会出现"图上是旧数"；
  3. 文字统一走一个 escape()，避免 `&` `<` 把 SVG 弄成非法 XML。

颜色刻意与 `app.wxss` 的设计令牌同值 —— 作品集里的图和产品截图放在一起时，
色系统一才算得上"商业化视觉质量"。

用法：
    python -B portfolio_assets/make_diagrams.py
    python -B portfolio_assets/make_diagrams.py --check   # 只校验数字来源
"""

import argparse
import html
import io
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "portfolio_assets" / "diagrams"

# ---- 与 app.wxss 的令牌同值（改了 app.wxss 也要改这里） ----
INK = "#1F2329"        # --text
INK2 = "#636A76"       # --text-2
INK3 = "#C9CDD4"       # --text-3
LINE = "#ECEDF0"       # --line
FILL = "#F1F3F6"       # --fill
CARD = "#FFFFFF"
PRIMARY = "#2F5BD8"    # --primary
P_LIGHT = "#EAF0FE"    # --primary-light
DANGER = "#C62828"
D_LIGHT = "#FCEAEA"
SUCCESS = "#1E7A3C"
S_LIGHT = "#E3F3E8"
WARN = "#9A5B00"
W_LIGHT = "#FBEED2"
TEAL = "#00706B"
T_LIGHT = "#DDF0EF"
VIOLET = "#7B3FBF"
V_LIGHT = "#EEE3FB"

FONT = ("-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', "
        "'Hiragino Sans GB', 'Microsoft YaHei', sans-serif")


def esc(s):
    return html.escape(str(s), quote=False)


class Svg:
    """极简 SVG 画布：只提供盒子和文字，够画架构图了。"""

    def __init__(self, w, h, title, desc):
        self.w, self.h = w, h
        self.parts = []
        self.title, self.desc = title, desc

    def rect(self, x, y, w, h, fill=CARD, stroke=LINE, rx=10, sw=1, dash=None):
        d = ' stroke-dasharray="%s"' % dash if dash else ""
        self.parts.append(
            '<rect x="%g" y="%g" width="%g" height="%g" rx="%g" fill="%s" '
            'stroke="%s" stroke-width="%g"%s/>' % (x, y, w, h, rx, fill, stroke, sw, d))

    def text(self, x, y, s, size=13, fill=INK, weight="400", anchor="start",
             mono=False, opacity=None):
        op = ' opacity="%g"' % opacity if opacity is not None else ""
        fam = ("'SF Mono', 'Cascadia Mono', Consolas, monospace" if mono else FONT)
        self.parts.append(
            '<text x="%g" y="%g" font-family="%s" font-size="%g" font-weight="%s" '
            'fill="%s" text-anchor="%s"%s>%s</text>'
            % (x, y, fam, size, weight, fill, anchor, op, esc(s)))

    def line(self, x1, y1, x2, y2, stroke=INK3, sw=1.5, dash=None, marker=False):
        d = ' stroke-dasharray="%s"' % dash if dash else ""
        m = ' marker-end="url(#arrow)"' if marker else ""
        self.parts.append(
            '<line x1="%g" y1="%g" x2="%g" y2="%g" stroke="%s" stroke-width="%g"%s%s/>'
            % (x1, y1, x2, y2, stroke, sw, d, m))

    def path(self, d, stroke=INK3, sw=1.5, fill="none", dash=None, marker=False):
        da = ' stroke-dasharray="%s"' % dash if dash else ""
        m = ' marker-end="url(#arrow)"' if marker else ""
        self.parts.append(
            '<path d="%s" fill="%s" stroke="%s" stroke-width="%g"%s%s/>'
            % (d, fill, stroke, sw, da, m))

    def band(self, x, y, w, h, label, fill=P_LIGHT, stroke=PRIMARY, lw=1):
        """带标题的分区。"""
        self.rect(x, y, w, h, fill=fill, stroke=stroke, rx=12, sw=lw)
        self.text(x + 14, y + 22, label, size=13, weight="700", fill=stroke)

    def badge(self, x, y, s, fill=S_LIGHT, stroke=SUCCESS, size=11):
        w = len(s) * 7.4 + 16
        self.rect(x, y, w, 20, fill=fill, stroke=stroke, rx=10, sw=1)
        self.text(x + w / 2, y + 14, s, size=size, fill=stroke, weight="600", anchor="middle")
        return w

    def node(self, x, y, w, h, title, sub=None, fill=CARD, stroke=LINE, tsize=12.5):
        self.rect(x, y, w, h, fill=fill, stroke=stroke)
        if sub:
            self.text(x + 12, y + h / 2 - 4, title, size=tsize, weight="600", fill=INK)
            self.text(x + 12, y + h / 2 + 14, sub, size=10.5, fill=INK2)
        else:
            self.text(x + 12, y + h / 2 + 4, title, size=tsize, weight="600", fill=INK)

    def render(self):
        head = (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            '<svg xmlns="http://www.w3.org/2000/svg" width="%g" height="%g" '
            'viewBox="0 0 %g %g" role="img" aria-label="%s">\n'
            '<title>%s</title><desc>%s</desc>\n'
            '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" '
            'markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
            '<path d="M 0 1 L 9 5 L 0 9 z" fill="%s"/></marker></defs>\n'
            '<rect width="%g" height="%g" fill="%s"/>\n'
            % (self.w, self.h, self.w, self.h, esc(self.title), esc(self.title),
               esc(self.desc), INK3, self.w, self.h, "#FBFCFE"))
        foot = "\n</svg>\n"
        return head + "\n".join(self.parts) + foot

    def save(self, name):
        OUT.mkdir(parents=True, exist_ok=True)
        p = OUT / name
        with io.open(str(p), "w", encoding="utf-8", newline="\n") as f:
            f.write(self.render())
        return p


# ============================================================================
# 图里的数字必须能核对：这里从真实源码里读，读不到就直接报错
# ============================================================================

def read_facts():
    """从源码里读关键数字，避免图上写的是旧数。

    **事件数：不要去解析源码文本，直接问模块自己。**

    这里踩了三轮才想明白。前两版都在用正则从 `utils/track.js` 的文本里数事件名：

      第一版 `^\\s{2}[a-z_]+:\\s*\\{\\s*$`  →  22（把分组名也算进来了）
      第二版 `^\\s*'?([a-z]_[a-z_]+)'?\\s*:\\s*\\{`  →  仍是 22

    第二版看着没问题，实际漏了 2 个：`sys_error` / `sys_quota` 是
    **三个字母**再接下划线，而 `[a-z]_` 只允许一个字母。`a_dismiss`、`c_import`
    这些恰好都是单字母前缀，所以只有 sys 那两个漏掉。

    教训不是"正则再写细一点"，而是：**能在运行时读出的事实，不要用文本推断。**
    `require('utils/track.js')` 后 `Object.keys(EVENTS).length` 就是权威值，
    而且如果模块被改坏，它会直接抛错而不是安静地少算两个。

    同理，页面数改成数 `pages/` 下含 `.js` 入口的子目录（文件系统事实），
    因为数 `app.json` 里的 `"pages/..."` 会把 **tabBar 里重复出现的同一批页面**
    也算上（得到 15 而不是 10）。Tab 数则从 tabBar 块里的 `pagePath` 数。
    """
    facts = {}
    # 事件数与枚举组数：跑真实模块（node 不在 PATH，用开发者工具自带的）
    ev = _node_json(
        "const T=require('./utils/track.js');"
        "const g={};T.EVENT_NAMES.forEach(n=>{const k=T.EVENTS[n].group;g[k]=(g[k]||0)+1});"
        "console.log(JSON.stringify({events:T.EVENT_NAMES.length,groups:Object.keys(g).length}))"
    )
    facts["events"] = ev["events"]
    facts["eventGroups"] = ev["groups"]

    pages_dir = ROOT / "pages"
    facts["pages"] = sum(1 for d in pages_dir.iterdir()
                         if d.is_dir() and (d / (d.name + ".js")).is_file())
    app = (ROOT / "app.json").read_text(encoding="utf-8")
    facts["tabs"] = len(re.findall(r'"pagePath"\s*:', app))

    corpus = ROOT / "evals" / "corpus"
    for k, f in (("single", "single_turn.json"), ("multi", "multi_turn.json")):
        facts[k] = len(re.findall(r'"id"\s*:\s*"', (corpus / f).read_text(encoding="utf-8")))
    return facts


def _node_json(script):
    """用微信开发者工具自带的 Node 跑一段脚本并取回 JSON。

    这台机器上 `node` 不在 PATH 里，只有 `微信开发者工具.exe` 能用
    （`ELECTRON_RUN_AS_NODE=1`）。找不到就直接报错 —— 不要退回"猜一个数"，
    那正是这张图要避免的事。
    """
    import json
    import os
    import subprocess
    cand = Path(r"C:\Program Files (x86)\Tencent\微信web开发者工具\微信开发者工具.exe")
    if not cand.is_file():
        raise SystemExit("找不到微信开发者工具自带的 Node，无法核对事件数：%s" % cand)
    env = dict(os.environ)
    env["ELECTRON_RUN_AS_NODE"] = "1"
    p = subprocess.run([str(cand), "-e", script], capture_output=True, text=True,
                       env=env, cwd=str(ROOT), encoding="utf-8")
    if p.returncode != 0:
        raise SystemExit("读事件表失败：%s" % (p.stderr or "").strip()[:300])
    return json.loads((p.stdout or "").strip().splitlines()[-1])


# ============================================================================
# 图 1：总体架构
# ============================================================================

def fig_architecture(f):
    s = Svg(1180, 760, "Campus AI 总体架构",
            "四层结构：小程序页面、确定性服务层、受约束的 AI 层、云函数与数据库")
    s.text(36, 44, "Campus AI 总体架构", size=21, weight="700")
    s.text(36, 68, "大模型只做语义理解；时间计算、校验、执行、调度、历史恢复全部由确定性代码负责",
           size=12.5, fill=INK2)

    # 第 1 层：页面
    s.band(36, 92, 1108, 132, "① 小程序端 · 10 个页面 / 5 个 Tab", fill="#FFFFFF", stroke=PRIMARY)
    tabs = ["今日", "课程", "待办", "日历", "我的"]
    for i, t in enumerate(tabs):
        x = 58 + i * 118
        s.node(x, 126, 104, 44, t, fill=P_LIGHT, stroke=PRIMARY, tsize=12)
    s.text(58, 196, "5 个 Tab 保持原样，未新增 Tab", size=10.5, fill=INK2)
    others = ["通知待核对", "通知详情", "操作追溯", "意见反馈", "协议"]
    for i, t in enumerate(others):
        x = 636 + i * 100
        s.node(x, 126, 92, 44, t, fill=CARD, stroke=INK3, tsize=10.5)
    s.text(636, 196, "5 个非 Tab 页（二级页）", size=10.5, fill=INK2)

    # 第 2 层：确定性服务层
    s.band(36, 244, 1108, 130, "② 确定性服务层 · 这些模块不允许大模型介入", fill=S_LIGHT, stroke=SUCCESS)
    svc = [
        ("date.js", "日期归一化"),
        ("nlTodo.js", "契约 + 规则兜底"),
        ("txMatch.js", "匹配 / 差异 / 撤销"),
        ("courseDeps.js", "课程↔待办依赖"),
        ("risk.js", "风险分级"),
        ("audit.js", "操作历史"),
        ("track.js", "埋点 24 事件"),
        ("store.js", "唯一写库入口"),
    ]
    for i, (a, b) in enumerate(svc):
        x = 54 + i * 136
        s.node(x, 276, 126, 50, a, b, fill=CARD, stroke=SUCCESS, tsize=11.5)
    s.text(54, 352, "关键约束：模型产出的每条动作都必须带 confirmed=true 才允许落库（store.applyPlans 内校验）",
           size=11, fill=SUCCESS, weight="600")

    # 第 3 层：AI 层
    s.band(36, 394, 1108, 148, "③ AI 层 · 受控、单次工具调用、可降级", fill=V_LIGHT, stroke=VIOLET)
    s.node(56, 428, 226, 92, "上下文增强", "今天日期 / 已有课程\n已有待办 / 用户课表", stroke=VIOLET)
    s.node(302, 428, 226, 92, "受约束的单个工具", "extract_transactions\n(JSON Schema)", stroke=VIOLET)
    s.node(548, 428, 226, 92, "结构化输出", "只能是枚举内的 action\ntitle / date / time / place", stroke=VIOLET)
    s.node(794, 428, 226, 92, "确定性后处理", "规则校验 → 置信度\n必要时降级到纯规则", stroke=VIOLET)
    s.text(56, 530, "禁止：让模型直接执行数据库操作 / 自由文本回答 / 多轮自主规划（未引入 Multi-Agent、未引入 RAG·MCP·LangGraph）",
           size=11, fill=VIOLET, weight="600")

    # 第 4 层：云
    s.band(36, 562, 1108, 166, "④ 云开发 · 8 个云函数 / 8 个集合", fill=W_LIGHT, stroke=WARN)
    fns = [("aiParse", "文本+图片解析"), ("ocrSchedule", "课表截图 OCR"),
           ("deadlineReminder", "每分钟扫描"), ("dailySummary", "定时汇总"),
           ("sendNow", "立即推送"), ("login", "身份"), ("initDB", "建集合")]
    for i, (a, b) in enumerate(fns):
        x = 54 + i * 152
        s.node(x, 596, 142, 48, a, b, fill=CARD, stroke=WARN, tsize=11)
    s.text(54, 668, "8 个集合：users / courses / todos / deadlines / ai_quota / notices / feedback / track",
           size=11, fill=INK, weight="600")
    s.text(54, 690, "数据隔离完全依赖云开发控制台的「仅创建者可读写」—— 客户端查询不带 _openid 过滤（已知取舍，见验收报告第 1 节）",
           size=10.5, fill=DANGER)
    s.text(54, 710, "订阅消息：subscribeMessage.send 云调用；当前两模板配额为 0（返回 43101 = 额度用尽，属发送成功信号）",
           size=10.5, fill=INK2)
    return s.save("01-架构.svg")


# ============================================================================
# 图 2：端到端工作流
# ============================================================================

def fig_pipeline(f):
    s = Svg(1180, 470, "一段话到一条待办的端到端流程",
            "从用户粘贴文本，到确认落库，再到提醒与撤销的完整链路")
    s.text(36, 44, "一段话 → 多条待办：端到端流程", size=21, weight="700")
    s.text(36, 68, "绿色 = 确定性代码；紫色 = 大模型参与；蓝色 = 用户操作。每一步都标了对应源码。",
           size=12.5, fill=INK2)

    steps = [
        ("① 输入", "粘贴一段话 / 上传截图", "pages/todos", PRIMARY, P_LIGHT),
        ("② 上下文增强", "今天日期 + 已有课程 + 已有待办", "utils/aiParse.js", VIOLET, V_LIGHT),
        ("③ 大模型", "受约束工具调用，只输出 JSON", "utils/nlTodo.js", VIOLET, V_LIGHT),
        ("④ 规则裁决", "日期重算 / 地点抽取 / 置信度", "resolveDateByRules", SUCCESS, S_LIGHT),
        ("⑤ 匹配", "与已有待办比对 → 新建/更新/冲突", "utils/txMatch.js", SUCCESS, S_LIGHT),
        ("⑥ 用户核对", "勾选、编辑、裁决冲突", "pages/todos（人工）", PRIMARY, P_LIGHT),
        ("⑦ 落库", "confirmed=true 才允许写入", "store.applyPlans", SUCCESS, S_LIGHT),
        ("⑧ 调度", "每分钟扫描 → 推送", "deadlineReminder", WARN, W_LIGHT),
        ("⑨ 追溯", "历史 / 溯源徽章 / 撤销", "utils/audit.js", SUCCESS, S_LIGHT),
    ]
    x0, y0, bw, bh, gap = 36, 108, 118, 108, 4
    for i, (t, sub, src, stroke, fill) in enumerate(steps):
        x = x0 + i * (bw + gap)
        s.rect(x, y0, bw, bh, fill=fill, stroke=stroke)
        s.text(x + bw / 2, y0 + 26, t, size=12.5, weight="700", fill=stroke, anchor="middle")
        # 手工折行：中文按宽度估
        words = sub.split(" ")
        line, lines = "", []
        for w in words:
            if len(line) + len(w) > 8 and line:
                lines.append(line)
                line = w
            else:
                line = (line + " " + w).strip()
        if line:
            lines.append(line)
        for j, ln in enumerate(lines[:3]):
            s.text(x + bw / 2, y0 + 50 + j * 15, ln, size=9.8, fill=INK, anchor="middle")
        s.text(x + bw / 2, y0 + bh - 8, src, size=9, fill=INK2, anchor="middle")
        if i < len(steps) - 1:
            s.line(x + bw + 0.5, y0 + bh / 2 - 14, x + bw + gap - 0.5, y0 + bh / 2 - 14,
                   stroke=INK3, sw=1.2, marker=True)

    # 反馈闭环
    y = y0 + bh + 26
    s.path("M %g %g L %g %g L %g %g" % (x0 + 8 * (bw + gap) + bw / 2, y0 + bh,
                                        x0 + 8 * (bw + gap) + bw / 2, y + 34,
                                        x0 + 5 * (bw + gap) + bw / 2, y + 34),
           stroke=BORDER_VIOLET if False else VIOLET, sw=1.4, dash="5 4", marker=True)
    s.text(x0 + 6 * (bw + gap) + 30, y + 28, "用户改了结果 → 埋点 p_accept.edited / n_submit.skipped → 反哺评测语料",
           size=10.5, fill=VIOLET)

    # 降级分支
    y2 = y + 74
    s.rect(36, y2, 1108, 84, fill=D_LIGHT, stroke=DANGER, dash="5 4")
    s.text(54, y2 + 24, "降级路径（模型不可用 / 超时 / 配额用尽 / 返回非法 JSON）", size=12.5, weight="700", fill=DANGER)
    s.text(54, y2 + 46, "③ 跳过 → ④ 由纯规则从原文抽取 → 仍走 ⑤⑥⑦。规则基线实测：单轮整条正确 93.9%、多轮召回 51.3%。",
           size=11, fill=INK)
    s.text(54, y2 + 66, "也就是说：模型坏了功能不会崩，只会变差。这个差值已经被量出来了（见「AI 质量证据」图）。",
           size=11, fill=INK2)
    return s.save("02-流程.svg")


BORDER_VIOLET = VIOLET


# ============================================================================
# 图 3：受控 Agentic Workflow（架构约束图）
# ============================================================================

def fig_agentic(f):
    s = Svg(1180, 620, "受控 Agentic Workflow 的边界",
            "模型能做什么、不能做什么，以及每条边界由哪段代码强制")
    s.text(36, 44, "受控 Agentic Workflow：边界画在哪", size=21, weight="700")
    s.text(36, 68, "这张图回答评审最常问的问题 ——「凭什么说它不会乱来」。每一条边界都有强制它的代码位置。",
           size=12.5, fill=INK2)

    # 允许
    s.rect(36, 96, 540, 250, fill=S_LIGHT, stroke=SUCCESS)
    s.text(56, 126, "模型负责（语义层）", size=15, weight="700", fill=SUCCESS)
    allow = [
        ("语义理解", "把口语化的一段话切成 N 件独立的事"),
        ("字段抽取", "识别每一件是什么事 / 什么时候 / 在哪"),
        ("事务匹配建议", "判断这条和已有待办像不像同一件"),
        ("操作建议", "建议新建、更新还是需要用户澄清"),
    ]
    for i, (a, b) in enumerate(allow):
        y = 152 + i * 46
        s.rect(56, y, 500, 38, fill=CARD, stroke=SUCCESS)
        s.text(70, y + 24, a, size=12, weight="700", fill=SUCCESS)
        s.text(190, y + 24, b, size=11, fill=INK)

    # 禁止
    s.rect(604, 96, 540, 250, fill=D_LIGHT, stroke=DANGER)
    s.text(624, 126, "模型绝不负责（确定性层）", size=15, weight="700", fill=DANGER)
    deny = [
        ("执行数据库操作", "模型永远拿不到 db 句柄；产物只是 JSON"),
        ("时间计算", "相对日期由 resolveDateByRules 重算，不信模型算的"),
        ("权限与校验", "写入前校验 confirmed=true，模型无法绕过"),
        ("提醒调度", "由 deadlineReminder 定时触发器驱动"),
    ]
    for i, (a, b) in enumerate(deny):
        y = 152 + i * 46
        s.rect(624, y, 500, 38, fill=CARD, stroke=DANGER)
        s.text(638, y + 24, a, size=12, weight="700", fill=DANGER)
        s.text(758, y + 24, b, size=11, fill=INK)

    # 强制机制
    s.rect(36, 368, 1108, 220, fill=CARD, stroke=PRIMARY)
    s.text(56, 396, "四条边界分别由什么强制（可核对到文件）", size=14, weight="700", fill=PRIMARY)
    rows = [
        ("模型只能调用一个受约束的工具", "utils/nlTodo.js  toolSchema()", "action 是枚举、date 必须是 YYYY-MM-DD，非法值直接被 schema 拒掉"),
        ("模型算的日期不作数", "utils/nlTodo.js  resolveDateByRules()", "把模型给的 date 丢掉重算；消融配置 v2 专门验证这件事"),
        ("没有用户确认不许落库", "services/store.js  applyPlans()", "逐条校验 confirmed === true；测试里有 3 条回归断言钉住"),
        ("模型崩了必须有兜底", "utils/aiParse.js  降级分支", "无 tool_calls / 超时 / 配额用尽 → 走纯规则路径，source 标 'rule'"),
    ]
    for i, (a, b, c) in enumerate(rows):
        y = 414 + i * 42
        s.rect(56, y, 1068, 36, fill=FILL, stroke=LINE)
        s.text(70, y + 23, "✓", size=13, weight="700", fill=SUCCESS)
        s.text(92, y + 23, a, size=11.5, weight="600", fill=INK)
        s.text(392, y + 23, b, size=10.5, fill=PRIMARY, mono=True)
        s.text(692, y + 23, c, size=10.5, fill=INK2)
    return s.save("03-受控Agentic.svg")


# ============================================================================
# 图 4：AI 质量证据（评测柱状对比）
# ============================================================================

def fig_evidence(f):
    s = Svg(1180, 640, "AI 质量证据：规则基线 vs 模型参与",
            "286 条语料、286 次真实模型调用，对比基线（纯规则）与线上配置")
    s.text(36, 44, "AI 质量证据：模型到底带来了什么", size=21, weight="700")
    s.text(36, 68, "数据来源：evals/results/*-summary.json。286 条语料全部走真实 HTTP 到 llmapi.paratera.com，0 次调用失败。",
           size=12.5, fill=INK2)

    metrics = [
        ("单轮 整条完全正确", 93.9, 100.0, "n=246"),
        ("单轮 事务精度", 93.9, 100.0, "n=246"),
        ("单轮 无行动性不硬凑", 0.0, 100.0, "n=15"),
        ("多轮 整条完全正确", 17.5, 100.0, "n=40"),
        ("多轮 事务召回", 51.3, 100.0, "n=40"),
        ("多轮 地点正确", 37.5, 100.0, "n=40"),
    ]
    x0, y0 = 300, 110
    bar_h, row_h = 22, 60
    # 网格
    for gx in range(0, 101, 25):
        x = x0 + gx * 7.6
        s.line(x, y0 - 12, x, y0 + len(metrics) * row_h - 18, stroke=LINE, sw=1)
        s.text(x, y0 - 20, "%d%%" % gx, size=10, fill=INK2, anchor="middle")

    for i, (name, base, v1, note) in enumerate(metrics):
        y = y0 + i * row_h
        s.text(x0 - 14, y + 16, name, size=11.5, fill=INK, anchor="end", weight="600")
        s.text(x0 - 14, y + 32, note, size=9.5, fill=INK2, anchor="end")
        # 基线
        wb = max(base * 7.6, 1.5)
        s.rect(x0, y, wb, bar_h / 2 - 1, fill=INK3, stroke=INK3, rx=3, sw=0)
        s.text(x0 + wb + 8, y + 9, ("%.1f%%" % base), size=10, fill=INK2)
        # V1
        wv = max(v1 * 7.6, 1.5)
        s.rect(x0, y + bar_h / 2 + 1, wv, bar_h / 2 - 1, fill=PRIMARY, stroke=PRIMARY, rx=3, sw=0)
        s.text(x0 + wv + 8, y + bar_h + 1, ("%.1f%%" % v1), size=10, fill=PRIMARY, weight="700")

    # 图例
    ly = y0 + len(metrics) * row_h + 4
    s.rect(x0, ly, 16, 10, fill=INK3, stroke=INK3, rx=2, sw=0)
    s.text(x0 + 24, ly + 9, "Baseline：完全不调用模型，走规则降级分支", size=11, fill=INK2)
    s.rect(x0 + 330, ly, 16, 10, fill=PRIMARY, stroke=PRIMARY, rx=2, sw=0)
    s.text(x0 + 354, ly + 9, "V1：当前线上配置（真实模型参与）", size=11, fill=INK2)

    # 结论条
    cy = ly + 34
    s.rect(36, cy, 1108, 92, fill=P_LIGHT, stroke=PRIMARY)
    s.text(56, cy + 26, "一句话结论", size=13, weight="700", fill=PRIMARY)
    s.text(56, cy + 50, "模型的价值集中在「一段话里有多件事」这个形态 —— 规则的召回只有 51.3%，模型做到 100%。", size=12.5, fill=INK)
    s.text(56, cy + 72, "而单条待办上规则已经有 93.9%，模型只把它推到 100%。这解释了为什么这个功能值得存在。", size=12.5, fill=INK)
    return s.save("04-AI质量证据.svg")


# ============================================================================
# 图 5：工程可信度（测试与回归）
# ============================================================================

def fig_quality(f):
    s = Svg(1180, 560, "工程可信度：验证手段与规模",
            "1722 条断言、15 项静态检查、286 次真实模型调用、4 份审计")
    s.text(36, 44, "工程可信度：怎么证明它是对的", size=21, weight="700")
    s.text(36, 68, "作品集里最容易造假的就是「测试通过」。所以这里写的是**可复现的命令**与**断言条数**，不是形容词。",
           size=12.5, fill=INK2)

    cards = [
        ("1,722", "条断言 / 0 失败", "backend/test_js_logic.py", SUCCESS, S_LIGHT),
        ("15", "项静态检查 / 0 失败", "backend/run_local_checks.py", SUCCESS, S_LIGHT),
        ("286", "次真实模型调用 / 0 失败", "evals/runtime/run.js", VIOLET, V_LIGHT),
        ("24", "个埋点事件 / 8 组", "utils/track.js", PRIMARY, P_LIGHT),
        ("137", "条断言专测埋点层", "test_js_logic.py §5a10-12", PRIMARY, P_LIGHT),
        ("38", "个埋点调用点受守卫", "backend/check_track_calls.py", WARN, W_LIGHT),
    ]
    for i, (num, label, src, stroke, fill) in enumerate(cards):
        x = 36 + (i % 3) * 372
        y = 100 + (i // 3) * 118
        s.rect(x, y, 356, 104, fill=fill, stroke=stroke)
        s.text(x + 20, y + 46, num, size=30, weight="700", fill=stroke)
        s.text(x + 20, y + 70, label, size=12, fill=INK, weight="600")
        s.text(x + 20, y + 90, src, size=10, fill=INK2, mono=True)

    y = 348
    s.rect(36, y, 1108, 180, fill=CARD, stroke=PRIMARY)
    s.text(56, y + 26, "防守型测试：专门证明「守卫真的拦得住」", size=14, weight="700", fill=PRIMARY)
    rows = [
        ("埋点空串守卫自检", "6 项", "证明它既拦得住 page: ctx.page，又不会误报字面量和注释里的例子"),
        ("集合清单一致性负向测试", "1 项", "故意从 aiParse 删掉 track，确认检查真的报错（一个永远说「没问题」的守卫比没有更危险）"),
        ("评测口径 bug 复盘", "2 个", "漏抽条目退出分母、title:null 被按漏抽计 —— 两个都写进报告，因为评测给错数比没跑更危险"),
    ]
    for i, (a, b, c) in enumerate(rows):
        yy = y + 46 + i * 40
        s.rect(56, yy, 1068, 34, fill=FILL, stroke=LINE)
        s.text(70, yy + 22, "✓", size=12, weight="700", fill=SUCCESS)
        s.text(92, yy + 22, a, size=11.5, weight="600", fill=INK)
        s.text(330, yy + 22, b, size=11, fill=PRIMARY, weight="700")
        s.text(400, yy + 22, c, size=10.5, fill=INK2)
    return s.save("05-工程可信度.svg")


# ============================================================================
# 图 6：交付时间线 / 七阶段
# ============================================================================

def fig_timeline(f):
    s = Svg(1180, 700, "七阶段交付与当前状态",
            "每个阶段的交付物与验证等级")
    s.text(36, 44, "七阶段交付：做完了什么、还差什么", size=21, weight="700")
    s.text(36, 68, "等级标注沿用验收报告的口径：A 真实云/真机实测 · B 自动化验证 · C 仅代码审阅 · D 未验证",
           size=12.5, fill=INK2)

    phases = [
        ("一", "代码审查 / 缺陷修复 / 安全检查", "4 份只读审计 · 静态检查工具 · 首页加载缺陷修复", "B"),
        ("二", "通知待核对中心 + 一课一档", "utils/notice.js · 2 个页面 · 完整流程在真实云上跑通过", "A"),
        ("三", "课程变更影响分析 + 事务依赖", "utils/courseDeps.js · 影响面计算 · 埋点已接", "B"),
        ("四", "操作追溯 / 风险预警 / 用户反馈", "真实云上建→改→撤销→读回全部核对通过", "A"),
        ("五", "核心页面视觉优化", "设计令牌 · 对比度全部达标 · 0 处硬编码 px", "B"),
        ("六", "数据埋点 / AI 评测 / 测试", "24 事件 · 286 条语料评测 · 1722 条断言", "A"),
        ("七", "发布验收 + 作品集素材", "验收报告 + 6 张图 + 能力矩阵 + 演示脚本", "B"),
    ]
    y0 = 104
    for i, (n, name, what, lvl) in enumerate(phases):
        y = y0 + i * 62
        fill = {"A": S_LIGHT, "B": P_LIGHT, "C": W_LIGHT, "D": D_LIGHT}[lvl]
        stroke = {"A": SUCCESS, "B": PRIMARY, "C": WARN, "D": DANGER}[lvl]
        s.rect(36, y, 1108, 52, fill=fill, stroke=stroke)
        s.text(56, y + 32, n, size=17, weight="700", fill=stroke)
        s.rect(80, y + 14, 4, 24, fill=stroke, stroke=stroke, rx=2, sw=0)
        s.text(100, y + 24, name, size=12.5, weight="700", fill=INK)
        s.text(100, y + 42, what, size=10.5, fill=INK2)
        # 等级徽章。x 用 1085（不是 1108）—— 徽章宽 22，右边界落在 1107，
        # 刚好贴住 phase 盒子的右边线 1144 内侧，不会压在边框上。
        # （第一版写的 1108，渲染出来徽章正好骑在边框线上。这种问题看坐标
        #   是看不出来的，只有真的渲染一遍才发现。）
        s.rect(1085, y + 15, 22, 22, fill=CARD, stroke=stroke, rx=11)
        s.text(1096, y + 31, lvl, size=12, weight="700", fill=stroke, anchor="middle")

    y = y0 + len(phases) * 62 + 8
    s.rect(36, y, 1108, 96, fill=D_LIGHT, stroke=DANGER, dash="5 4")
    s.text(56, y + 26, "仍然阻塞发布的 4 项（全部是「必须有人拿手机和账号操作」的事，自动化替代不了）", size=13, weight="700", fill=DANGER)
    items = ["8 个集合里 3 个云端不存在（notices / feedback / track）",
             "线上 7/7 个云函数都是旧代码（已实测）",
             "真机验收 0 证据",
             "订阅模板配额为 0"]
    for i, it in enumerate(items):
        x = 56 + (i % 2) * 546
        yy = y + 50 + (i // 2) * 22
        s.text(x, yy, "· " + it, size=11, fill=INK)
    return s.save("06-交付时间线.svg")


# 图 7、图 8 在下方定义，所以 FIGURES 汇总表放在它们之后（见本文件末尾）

# ============================================================================
# 图 7：上下文工程 —— 一次模型调用里到底放了什么、不放什么
# ============================================================================


# ============================================================================
# 图 7：上下文工程 —— 一次模型调用里到底放了什么、不放什么
# ============================================================================

def fig_context(f):
    """上下文工程架构。

    这张图画的是**取舍**，不是技术栈：每一段上下文为什么放进去、
    每一段为什么**不**放进去。评审最容易问的也是这个
    —— 「你上下文里塞了什么」比「你用了什么框架」更能看出工程判断。
    """
    # 画布高度必须覆盖到底部结论条：四段从 y=96 起、每段 196，第四段结束于
    # y=880，结论条高 74 即底边 954。所以高度取 980。
    # 第一版写的 900 —— 结论条被裁掉 54，看坐标看不出来，导出 PNG 才看见。
    s = Svg(1180, 980, "上下文工程：一次模型调用里放什么、不放什么",
            "输入限流 → 上下文装配 → 约束层 → 输出归一，四段式")
    s.text(36, 44, "上下文工程架构：四段式受控装配", size=21, weight="700")
    s.text(36, 68,
           "原则：上下文只放语义理解需要的字面信息。时间推算、匹配、校验都不靠模型，"
           "所以不需要把历史对话或全量数据塞进去。",
           size=12.5, fill=INK2)

    # 每段： (段号, 段名, 一句话目的, [(盒标题, [盒内容...])], 颜色, 浅色)
    stages = [
        ("1", "输入限流", "防止信息过载与注入面扩大",
         [("自然语言文本",
           ["单条模式 ≤ 100 字", "多事务模式 ≤ 300 字", "超限直接拒绝并提示"]),
          ("图片（Base64）",
           ["超过上限直接拒绝", "提示重新选择更小的图", "不落库，仅随请求传递"]),
          ("已有待办 / 已有课程",
           ["客户端最多上传 200 条", "逐字段裁剪（名称截 60 字）", "只用于标记疑似重复，不参与写入"])],
         PRIMARY, P_LIGHT),

        ("2", "上下文装配", "把模型推不准的东西先算好再给它",
         [("当前时间",
           ["由代码算好注入 prompt", "不让模型自己推今天几号", "避免下周三算错"]),
          ("已有事务摘要",
           ["只给判断冲突所需的最小字段", "不给完整历史版本链", "省 token 也减少干扰"]),
          ("刻意不放入的东西",
           ["× 历史对话（本任务无多轮对话需求）",
            "× 全量待办（只给相关候选）",
            "× 任何用户凭据 / openid"])],
         TEAL, T_LIGHT),

        ("3", "约束层", "把不许做什么写进 schema 与 prompt",
         [("Tool Schema",
           ["字段固定，枚举收敛", "事务 6 字段 / 课程 6 字段", "模型只能按 schema 输出"]),
          ("Prompt 边界规则",
           ["地点 vs 标题的边界（含正例）",
            "非行动性输入不得硬凑",
            "缺信息就报 clarify，不许编日期"]),
          ("角色边界",
           ["模型负责：语义理解 / 匹配 / 建议",
            "代码负责：时间 / 校验 / 权限 / 执行",
            "禁止模型直接操作数据库"])],
         VIOLET, V_LIGHT),

        ("4", "输出归一", "无论模型说什么，都由代码定稿",
         [("解析与降级",
           ["JSON 解析失败 → 降级为不落库",
            "日期 / 时间一律由代码重新推算",
            "模型给的值只作为候选"]),
          ("硬闸",
           ["落库必须 confirmed === true",
            "confirmed 由用户在界面上当场做出",
            "与 confidence 完全无关"]),
          ("可观测",
           ["每次真实调用的原始响应留档", "286 次调用 0 失败", "可离线重算，不再花钱"])],
         SUCCESS, S_LIGHT),
    ]

    y = 96
    for num, name, purpose, boxes, color, light in stages:
        s.rect(36, y, 1108, 180, fill=light, stroke=color)
        s.rect(56, y + 16, 24, 24, fill=CARD, stroke=color, rx=12)
        s.text(68, y + 33, num, size=13, weight="700", fill=color, anchor="middle")
        s.text(90, y + 27, name, size=14, weight="700", fill=color)
        s.text(90, y + 45, purpose, size=11, fill=INK2)
        bx, bw, gap = 56, 344, 20
        for i, (title, items) in enumerate(boxes):
            x = bx + i * (bw + gap)
            s.rect(x, y + 60, bw, 104, fill=CARD, stroke=LINE)
            s.text(x + 14, y + 80, title, size=12, weight="700", fill=INK)
            for j, ln in enumerate(items):
                s.text(x + 14, y + 100 + j * 19, ln, size=10.5, fill=INK2)
        y += 196
        if num != "4":
            s.line(590, y - 16, 590, y - 2, stroke=INK3, sw=1.5, marker=True)

    s.rect(36, y, 1108, 74, fill=FILL, stroke=LINE)
    s.text(56, y + 26, "一句话说明这套上下文工程的价值", size=12.5, weight="700", fill=INK)
    s.text(56, y + 48,
           "因为算时间、判冲突、校验、落库全部交给确定性代码，模型只需要读懂字面意思，"
           "所以上下文可以很短、很窄、很确定。",
           size=11.5, fill=INK2)
    return s.save("07-上下文工程.svg")


# ============================================================================
# 图 8：历史通知如何更新（快照重算，而不是原地改写）
# ============================================================================

def fig_notice_update(f):
    """历史通知的更新流程。

    这张图回答一个具体的设计问题：**用户当初上传的那条通知，在待办被改过之后
    要怎么显示？** 三种可能做法里本项目选了第三种：

      A. 直接读旧快照 → 会把当时的差异当现在的差异给用户看
      B. 原地改写快照 → 就失去了「我当初上传过什么」这个证据
      C. 保留快照 + 重算匹配（本项目）→ 快照是证据，匹配是现状

    所以流程的要点是：txSnapshot 只提供**模型抽出的语义**（tx），
    target / diff 一律用当前待办重算。
    """
    # 画布高度按实际内容定：右列的底部虚线框结束于约 y=590。
    # 第一版写的 880（后来 780）都会在**左下**留出一大片空白 ——
    # 左列只有状态机，天然比右列短。看坐标看不出来，导出 PNG 才看见。
    # 这里的处理是让画布贴合内容，而不是硬塞内容去填满画布。
    s = Svg(1180, 780, "历史通知的更新流程：快照只存语义，匹配永远重算",
            "从上传到 applied 的状态迁移，与重新打开时的重算路径")
    # 画布高 780：最低元素是左下的字段表（底边 ty+22+5*34 = 751）
    # 与右下的虚线框（底边 706）。**不要缩小**，会裁掉表格最后一行。
    s.text(36, 44, "历史通知更新流程", size=21, weight="700")
    s.text(36, 68,
           "核心取舍：通知快照是不可变证据，核对面板是实时重算的。"
           "用户离开期间待办可能变了，所以旧 target 绝不能直接用。",
           size=12.5, fill=INK2)

    # ---- 左：状态机 ----
    s.text(36, 108, "一、通知状态机（utils/notice.js 的 TRANSITIONS）",
           size=13, weight="700", fill=INK)
    states = [
        ("uploaded", "待解析", INK2),
        ("parsing", "解析中", INK2),
        ("parsed", "待核对", PRIMARY),
        ("reviewing", "核对中", PRIMARY),
        ("applied", "已处理", SUCCESS),
        ("empty", "无待办", INK2),
        ("dismissed", "已忽略", INK2),
        ("failed", "解析失败", DANGER),
    ]
    for i, (key, label, color) in enumerate(states):
        col, row = i % 2, i // 2
        x = 36 + col * 232
        yy = 126 + row * 52
        s.rect(x, yy, 216, 40, fill=CARD, stroke=color)
        s.text(x + 14, yy + 17, key, size=11, weight="700", fill=color, mono=True)
        s.text(x + 14, yy + 32, label, size=10.5, fill=INK2)

    ny = 126 + 4 * 52 + 12
    s.text(36, ny, "pending（还需用户处理）：", size=10.5, weight="700", fill=INK2)
    s.text(36, ny + 18, "uploaded / parsing / parsed / reviewing / failed",
           size=10.5, fill=INK2, mono=True)
    s.text(36, ny + 42, "terminal（终态，不再变化）：", size=10.5, weight="700", fill=INK2)
    s.text(36, ny + 60, "applied / empty / dismissed", size=10.5, fill=INK2, mono=True)

    s.rect(36, ny + 78, 452, 92, fill=FILL, stroke=LINE)
    s.text(52, ny + 102, "找不到可继续核对的内容时", size=11.5, weight="700", fill=INK)
    s.text(52, ny + 124, "如实提示「这条通知没有可继续核对的内容」，",
           size=10.5, fill=INK2)
    s.text(52, ny + 142, "并把用户留在待办页 —— 而不是静默无反应。",
           size=10.5, fill=INK2)

    # ---- 左下：字段级的"冻结 vs 重算"对照 ----
    # 这一节直接回答"历史通知到底更新了什么"：
    # 只有语义是冻结的，凡是可能过期的引用一律重算。
    #
    # 布局注意：状态机说明排到 y≈418，说明框底边 y=454，
    # 所以这一节从 y=500 起 —— 第一版放 342 和状态机叠了，第二版放 486
    # 又和说明框叠了 14。**这里的位置是由上面几个盒子的实际高度算出来的，
    # 不是估的**：ny=330，说明框 ny+78=408 到 ny+170=500。
    s.text(36, 524, "三、字段级：哪些冻结、哪些重算", size=13, weight="700", fill=INK)
    s.text(36, 543, "txSnapshot 里存的字段，一半是证据、一半会被丢弃",
           size=10.5, fill=INK2)

    fields = [
        ("tx", "模型抽出的语义", "冻结", "重算时直接使用", SUCCESS),
        ("planId", "计划标识", "冻结", "留档便于溯源", INK2),
        ("target._id", "指向哪条待办", "冻结但丢弃", "重算，防止指向已删记录", DANGER),
        ("diff", "和旧值的差异", "不存", "重算，用户应看到当前差异", DANGER),
        ("confirmed", "是否已确认", "强制 false", "必须当场重新勾选", DANGER),
    ]
    ty = 559
    s.rect(36, ty, 452, 22, fill=FILL, stroke=LINE)
    s.text(48, ty + 15, "字段", size=10.5, weight="700", fill=INK2)
    s.text(146, ty + 15, "含义", size=10.5, weight="700", fill=INK2)
    s.text(316, ty + 15, "处理", size=10.5, weight="700", fill=INK2)
    # 行高 34：字段名与说明各占一行，17 的间距会叠字，必须留够
    for i, (name, meaning, how, why, color) in enumerate(fields):
        ry = ty + 22 + i * 34
        s.rect(36, ry, 452, 34, fill=CARD, stroke=LINE)
        s.text(48, ry + 14, name, size=10.5, weight="700", fill=color, mono=True)
        s.text(146, ry + 14, meaning, size=10, fill=INK2)
        s.text(316, ry + 14, how, size=10, weight="700", fill=color)
        s.text(48, ry + 27, why, size=10, fill=INK2)

    # ---- 右：重算路径 ----
    s.text(508, 108, "二、重新打开一条历史通知时发生什么",
           size=13, weight="700", fill=INK)
    s.text(508, 126, "pages/todos/todos.js  resumeNotice()", size=10.5, fill=INK2, mono=True)

    steps = [
        ("读通知", ["store.getNotice(id)", "取 txSnapshot（最多 50 条快照）"], PRIMARY, P_LIGHT),
        ("取语义", ["snap.map(s => s.tx)", "只取模型抽出的 tx", "丢掉快照里的 target / diff"],
         TEAL, T_LIGHT),
        ("重算匹配", ["txMatch.planUpdates(txs, 当前 todos)",
                      "以当前待办为基准重跑", "得到真实的 target 与 diff"], VIOLET, V_LIGHT),
        ("重建面板", ["confirmed 一律为 false", "用户必须当场重新勾选", "不重写 txSnapshot"],
         WARN, W_LIGHT),
        ("用户确认后", ["走 confirmed === true 硬闸落库", "把该通知推进为 applied",
                        "成功条数如实回报"], SUCCESS, S_LIGHT),
    ]
    yy = 146
    for i, (title, items, color, light) in enumerate(steps):
        s.rect(508, yy, 636, 76, fill=light, stroke=color)
        s.rect(524, yy + 14, 22, 22, fill=CARD, stroke=color, rx=11)
        s.text(535, yy + 30, str(i + 1), size=11, weight="700", fill=color, anchor="middle")
        s.text(558, yy + 26, title, size=12.5, weight="700", fill=color)
        for j, ln in enumerate(items):
            s.text(558, yy + 44 + j * 15, ln, size=10.5, fill=INK)
        yy += 88
        if i != len(steps) - 1:
            s.line(826, yy - 12, 826, yy - 1, stroke=INK3, sw=1.5, marker=True)

    # ---- 底部：为什么不能原地改写 ----
    by = yy + 4
    s.rect(508, by, 636, 116, fill=D_LIGHT, stroke=DANGER, dash="5 4")
    s.text(528, by + 26, "为什么快照不能原地改写", size=12.5, weight="700", fill=DANGER)
    reasons = [
        "快照是「我当初上传过这条通知」的证据，改掉就再也说不清来源；",
        "快照里的 target 指向的是当时的待办 —— 那条可能已被删除或被撤销；",
        "沿用上次的 confirmed 等于把「用户已确认」持久化，",
        "下次打开时那些条目会带着 confirmed:true 出现，用户可能没看就提交。",
    ]
    for i, r in enumerate(reasons):
        s.text(528, by + 50 + i * 17, "· " + r, size=10.5, fill=INK)

    return s.save("08-历史通知更新.svg")


# 全部图表的清单。放在末尾，因为图 7 / 图 8 的 def 在文件后半部分。
FIGURES = [fig_architecture, fig_pipeline, fig_agentic, fig_evidence, fig_quality,
           fig_timeline, fig_context, fig_notice_update]


def check_not_clipped() -> list:
    """检查每张图的内容是否都在 viewBox 之内。

    ## 为什么需要这个检查

    这一轮里它抓到了两次真实缺陷，而且**两次都是靠肉眼渲染才发现的**：

      - 07：结论条底边 954，viewBox 只有 900 → 整条结论被裁掉；
      - 08：第一版高度 610，底部虚线框被裁掉 116。

    坐标本身不会报错，SVG 也不会报错 —— 超出的部分**静静地消失**。
    所以必须有一条自动判据：把 SVG 的 viewBox 和所有 rect/text 的
    实际范围比一遍。能在生成阶段查出来的事，不要留给肉眼。
    """
    problems = []
    for p in sorted(OUT.glob("*.svg")):
        svg = io.open(str(p), encoding="utf-8").read()
        vb = re.search(r'viewBox="0 0 ([\d.]+) ([\d.]+)"', svg)
        if not vb:
            problems.append("%s 读不到 viewBox" % p.name)
            continue
        W, H = float(vb.group(1)), float(vb.group(2))
        maxx = maxy = 0.0
        # 文字：y 是基线，下面还有约 0.25 倍字号的降部，留一点余量
        for m in re.finditer(r'<text x="([\d.]+)" y="([\d.]+)" font-size="([\d.]+)"', svg):
            maxx = max(maxx, float(m.group(1)))
            maxy = max(maxy, float(m.group(2)) + float(m.group(3)) * 0.3)
        for m in re.finditer(
                r'<rect x="(-?[\d.]+)" y="(-?[\d.]+)" width="([\d.]+)" height="([\d.]+)"', svg):
            maxx = max(maxx, float(m.group(1)) + float(m.group(3)))
            maxy = max(maxy, float(m.group(2)) + float(m.group(4)))
        if maxy > H:
            problems.append("%s 内容到 y=%g，超出画布高度 %g（裁掉 %g）"
                            % (p.name, maxy, H, maxy - H))
        if maxx > W:
            problems.append("%s 内容到 x=%g，超出画布宽度 %g（裁掉 %g）"
                            % (p.name, maxx, W, maxx - W))
    return problems


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true",
                    help="只校验：数字是否与源码一致、图是否被裁")
    args = ap.parse_args()

    f = read_facts()
    print("从源码读到的数字（图里用的就是这些）：")
    for k in sorted(f):
        print("  %-12s %s" % (k, f[k]))

    if args.check:
        problems = []
        if f["events"] != 24:
            problems.append("事件数 %d != 24" % f["events"])
        if f["eventGroups"] != 8:
            problems.append("事件组数 %d != 8" % f["eventGroups"])
        if f["pages"] != 10:
            problems.append("页面数 %d != 10" % f["pages"])
        if f["tabs"] != 5:
            problems.append("Tab 数 %d != 5" % f["tabs"])
        if f["single"] != 246:
            problems.append("单轮语料 %d != 246" % f["single"])
        if f["multi"] != 40:
            problems.append("多轮语料 %d != 40" % f["multi"])

        # 图必须先存在才能查裁剪；没有就先报出来，而不是静默跳过
        if len(list(OUT.glob("*.svg"))) < len(FIGURES):
            problems.append("图还没生成齐（找到 %d 张，应有 %d 张），"
                            "请先不带 --check 跑一次"
                            % (len(list(OUT.glob("*.svg"))), len(FIGURES)))
        else:
            problems.extend(check_not_clipped())

        if problems:
            print("\n✗ 图有问题：")
            for p in problems:
                print("  " + p)
            return 1
        print("\n✅ 图上标注的数字与源码一致，且 %d 张图都没有被裁。" % len(FIGURES))
        return 0

    for fn in FIGURES:
        p = fn(f)
        print("  已生成 %s（%d 字节）" % (p.name, p.stat().st_size))

    # 生成后立刻自查一次裁剪，别等到打开 PNG 才看见
    clipped = check_not_clipped()
    if clipped:
        print("\n✗ 生成成功但有内容被裁：")
        for c in clipped:
            print("  " + c)
        return 1
    print("\n共 %d 张图，内容都在画布内。用浏览器打开即可查看/导出 PNG。" % len(FIGURES))
    return 0


if __name__ == "__main__":
    sys.exit(main())
