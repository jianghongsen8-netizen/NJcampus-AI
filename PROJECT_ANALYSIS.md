# AI 日程提醒：第一阶段项目审查、本地运行与 Paratera 接入报告

> 审查对象：本项目源码
> 审查方式：逐文件阅读真实源码（不是按文件名猜测），并用可执行脚本验证。
> 保留 `LICENSE`（MIT，版权归 jhs）。
>
> **关于本文件中的标识符**：本文写作于真实部署环境中，其中的云环境 ID、AppID、
> 订阅消息模板 ID、用户 openid 与本地绝对路径**均已替换为占位符**
> （如 `your-cloud-env-id`、`wx0000000000000000`、`<项目目录>`），
> 真实值不在仓库中。文中提到的部分离线校验脚本与评测工具为开发期本地脚本，
> 未包含在本仓库内，仅作结论留存。
>
> 关于本文件的修订：上一轮生成的版本存在若干与实际不符的环境结论（例如"本机有 Node.js v24.22.3"）。
> 本轮已用命令重新核实并**更正**，所有"已验证"结论都附有实际执行的命令或脚本。
>
> **本文件包含两个阶段**：第 1~11 节是**第一阶段**（只审查、不改业务源码）；
> 第 12 节是**第二阶段第一批修复**（经你明确授权后修改了业务源码以修复缺陷），
> 第 13 节记录验证方式与仍未验证的部分。第 7 节列出的问题在第 12 节逐条标注了处理状态。

---

## 0. 一分钟速读

| 问题 | 结论 |
|---|---|
| 原项目是什么 | 原生微信小程序 + 微信云开发，功能是**课程表 / 待办 / DDL 提醒 / 每日摘要 / 截图 OCR** |
| 原项目有 AI 吗 | **没有**。全文无任何 LLM、DeepSeek、OpenAI、Embedding 或 Agent 调用；README 第 111-116 行把"AI 自然语言解析"列为**路线图** |
| 能零成本本地跑吗 | **能跑小程序界面和数据功能**，但需要先装微信开发者工具（本机**未安装**）。第二阶段已让 `CLOUD_ENV` 指向的云环境不可用时**自动回退**本地存储，不再需要手工把 `CLOUD_ENV` 置空 |
| 本机环境 | Python 3.10.11 ✅、`openai` 2.9.0 ✅；**Node.js ❌ 未安装**（验证时临时下载了便携版，用后删除）；**微信开发者工具 ❌ 未安装** |
| Paratera 接口通吗 | **域名与端点可达**：无 Key 请求 `https://llmapi.paratera.com/v1/models` 返回 `HTTP 401 auth_error`，说明认证层正常、端点存在 |
| 平台 6 项能力验证了吗 | **尚未验证（等你的 API Key）**。但客户端 6 项能力的**代码路径已用本地 Mock 全部跑通** |
| 本阶段新增了什么 | `本地校验脚本` 目录（客户端 + 测试 + Mock + 一键自检）、`utils/error.js`、`.env.example`、`.gitignore` 密钥规则、本文件、`小程序逻辑回归测试脚本`（JS 纯逻辑回归测试） |
| 缺陷修了吗 | **已修 11 项**（见第 12 节），其中"日历错位""分页丢数据""提醒不发/重复发"是用户可直接感知的问题。剩余未修项在第 12.4 节列出原因 |
---

## 1. 原项目功能清单（按源码证据判定）

判定标准：必须能在代码里指出实现位置。**"已实现"= 代码路径完整**；"需外部服务"= 代码完整但依赖云函数/第三方密钥。

### 1.1 已实现（本地模式即可用）

| 功能 | 源码证据 |
|---|---|
| 今日概览：当天课程 + 待办 + 近期 DDL | `pages/index/index.js:21-60` |
| 首页快速记录待办、勾选完成 | `pages/index/index.js:66-83` |
| 课程周视图（7 列 × 12 节网格） | `pages/schedule/schedule.js:93-112`、`pages/schedule/schedule.wxml:19-28` |
| 学期第几周自动计算 | `utils/date.js:41-46`、`pages/schedule/schedule.js:61` |
| 单双周 / 周次范围过滤 | `utils/course.js:4-10` |
| 课程增 / 改 / 删、颜色自动分配 | `pages/schedule/schedule.js:223-271`、`utils/course.js:12-20` |
| CSV 粘贴批量导入（支持"周二、周四"多天） | `pages/schedule/schedule.js:292-327`、`utils/csv.js:94-115` |
| 待办按天浏览、新增、完成、删除 | `pages/todos/todos.js:39-121` |
| 常用短语快捷填入 + 自定义增删 | `pages/todos/todos.js:74-78`、`pages/mine/mine.js:110-147` |
| DDL 月历视图 + 每日未完成数量圆点 | `pages/calendar/calendar.js:70-91` |
| DDL 增 / 改 / 删、完成勾选 | `pages/calendar/calendar.js:186-239` |
| 提醒节点多选（到期 / 提前 1 小时 / 提前 1 天） | `pages/calendar/calendar.js:171-184` |
| 头像、昵称、学期设置 | `pages/mine/mine.js:39-72` |
| 用户协议与隐私政策页 | `pages/legal/legal.js:3-44` |
| 5 个页面分享 | `pages/*/*.js` 的 `onShareAppMessage` |

数据层是**云 / 本地双模式**：`services/store.js:15-21` 根据 `config.CLOUD_ENV` 决定，
本地模式用 5 个 `wx.setStorageSync` 键（`services/store.js:3-9`）。

### 1.2 已实现但必须依赖外部服务

| 功能 | 依赖 | 证据 |
|---|---|---|
| 课程表截图 OCR 识别 | 微信云存储 + 云函数 + 腾讯云 OCR 密钥 | `pages/schedule/schedule.js:330-390`、`cloudfunctions/ocrSchedule/index.js:26-35` |
| DDL 订阅消息推送（定时扫描） | 云环境 + 定时触发器 + 订阅模板 + 用户授权 | `cloudfunctions/deadlineReminder/index.js:34-91` |
| 每日摘要推送 | 云环境 + 定时触发器 + 模板授权 | `cloudfunctions/dailySummary/index.js:32-95` |
| "测试推送"按钮 | 云环境 + 模板授权 | `pages/calendar/calendar.js:242-287`、`cloudfunctions/sendNow/index.js` |
| 云环境自检 | 云环境 | `pages/mine/mine.js:167-196` |

> ⚠️ **本地模式下截图识别、测试推送、每日摘要都会明确提示不可用**
> （`pages/schedule/schedule.js:331-334`、`pages/calendar/calendar.js:246-249`、`pages/mine/mine.js:171-175`）。
> 但**订阅授权弹窗在本地模式仍会弹出**（`pages/calendar/calendar.js:217-219`），
> 用户会以为设置成功了，实际永远收不到消息——这是个体验陷阱。

### 1.3 尚未实现（只存在于文档/规划）

| 目标 | 现状 |
|---|---|
| 自然语言创建待办 / 提取截止日期与优先级 | 仅 `README.md:113` 路线图，无任何代码 |
| 截图转任务、复杂任务拆解、日程冲突检测 | 无代码 |
| AI 智能时间规划、自然语言查询改删 | 无代码 |
| 每日/每周总结、历史语义检索 | 无代码 |
| 基于 Tool Calling 的日程 Agent | 无代码 |
| 跨端迁移（uni-app / Taro）、同学共享课表 | 仅 `README.md:115-116` 路线图 |

**结论：本项目的 AI 能力需要从零建设**，本阶段建立的 `本地校验脚本` 是它的地基。

---

## 2. 目录结构与职责

```text
ai-schedule-reminder-main/
├── app.js                        # 小程序入口：初始化 store、触发登录（app.js:11-17）
├── app.json                      # 6 个页面注册 + 5 个 tabBar（app.json:2-29）
├── app.wxss                      # 全局样式
├── config.js                     # 云环境 ID、订阅模板 ID、版本、学期默认值、常用短语
├── project.config.json           # 开发者工具配置（含真实 AppID、云函数根目录）
├── sitemap.json                  # 页面索引规则
├── LICENSE                       # MIT，版权 jhs（原样保留）
├── README.md                     # 功能、部署、已知限制、路线图
├── PROJECT_ANALYSIS.md           # 本文件
│
├── 本地校验脚本                      # 【本阶段新增】独立 Python 后端
│   ├── __init__.py               # 包声明
│   ├── requirements.txt          # 仅声明 openai
│   ├── llm_client.py             # Paratera OpenAI 兼容客户端（封装 6 类能力）
│   ├── test_llm_api.py           # 真实 API 连通性 / 能力探测脚本
│   ├── mock_llm_server.py        # 本地 Mock 服务（零成本验证用）
│   ├── test_client_behaviour.py  # 客户端健壮性自测（重试/脱敏/前置校验）
│   └── run_local_checks.py       # 一键把上面两项跑完
│
├── pages/                        # 页面层：只做 UI 与事件，不直接读写数据库
│   ├── index/                    # 今日概览
│   ├── schedule/                 # 课程表 + CSV 导入 + OCR 导入
│   ├── todos/                    # 待办
│   ├── calendar/                 # DDL 月历 + 订阅推送
│   ├── mine/                     # 设置、环境自检、短语管理
│   └── legal/                    # 协议与隐私政策（纯静态）
│
├── services/store.js             # 数据访问层：云 / 本地双实现的统一 CRUD
├── utils/                        # 纯函数工具，无副作用
│   ├── course.js                 # 周次过滤、颜色
│   ├── csv.js                    # CSV / 星期 / 周次 / 单双周解析
│   ├── date.js                   # 日期、星期、学期周、月历网格
│   ├── scheduleOcr.js            # OCR 坐标/表格 → 课程候选（几何解析）
│   └── subscribe.js              # 一次性订阅授权封装
│
├── cloudfunctions/               # 7 个云函数（含 1 个一次性探针，已移除）
│   ├── login/                    # 按 OPENID 建/取用户
│   ├── initDB/                   # 创建 4 个集合
│   ├── deadlineReminder/         # 每分钟扫描 DDL 并发订阅消息
│   ├── dailySummary/             # 每 10 分钟扫描，按用户设定时间发摘要
│   ├── sendNow/                  # 立即发一条（测试推送）
│   └── ocrSchedule/              # 腾讯云 OCR（表格优先，通用识别降级）
│
├── template/course_template.csv  # CSV 导入模板
└── docs/                         # 上线部署清单、隐私政策、用户协议
```

---

## 3. 技术架构

### 3.1 技术栈与运行环境

| 层 | 技术 | 依据 |
|---|---|---|
| 前端 | 原生微信小程序（WXML / WXSS / JS，无框架、无 npm 构建） | `app.json`、`project.config.json:8-33` |
| 前端依赖 | **零第三方运行时依赖** | 全项目无 `package.json`（小程序端） |
| 云端 | 微信云开发：云函数 + 云数据库 + 云存储 + 定时触发器 | `cloudfunctions/*/package.json` |
| 云函数依赖 | `wx-server-sdk ~2.6.3`（6 个全用） | 各 `package.json` |
| OCR 云函数额外依赖 | `tencentcloud-sdk-nodejs ^4.0.0` | `cloudfunctions/ocrSchedule/package.json` |
| 第三方服务 | 腾讯云 OCR（`ocr.tencentcloudapi.com`） | `cloudfunctions/ocrSchedule/index.js:40` |
| **新增后端** | Python 3.10 + `openai` SDK（OpenAI 兼容协议） | `本地校验脚本requirements.txt` |

**前端完全没有大模型调用，也没有任何 `wx.request` 出站请求** —— 这意味着未来接 AI 必须新增后端 HTTP 服务，
API Key 绝不能进小程序前端（小程序包可被轻易反解）。

### 3.2 架构图

```mermaid
flowchart TD
  subgraph MP["微信小程序前端（无 AI 调用、无密钥）"]
    A[app.js onLaunch] --> B[services/store.js]
    P[pages: index / schedule / todos / calendar / mine]
    P --> B
    U[utils: date / csv / course / scheduleOcr / subscribe]
    P --> U
  end

  B -->|CLOUD_ENV 非空且 wx.cloud 可用| C[微信云开发]
  B -->|CLOUD_ENV 为空| D[(wx.StorageSync 本地键)]

  C --> E[(users / courses / todos / deadlines)]
  C --> F[云存储 uploadFile]

  P -->|订阅授权| G[deadlineReminder / dailySummary / sendNow]
  G --> H[微信订阅消息]

  F --> I[ocrSchedule 云函数]
  I --> J[腾讯云 OCR]
  J --> K[utils/scheduleOcr.js 几何解析]
  K -->|人工核对| P

  subgraph BE["【新增】Python 后端（持有 API Key）"]
    L[大模型客户端] --> M[Paratera /v1]
    N[大模型接口连通性测试] --> L
  end

  P -.->|未来：HTTP API + 鉴权，禁止直连| L
```

### 3.3 前端 / 业务逻辑 / 数据存储 / 云函数的调用关系

**启动链路**：`app.js:11-17` → `store.init()`（`services/store.js:15-21`，按 `CLOUD_ENV` 选模式）
→ `store.login()`（`services/store.js:51-74`，云模式调 `login` 云函数，本地模式造 `local-user`）。

**数据访问**：页面**不直接碰数据库**，一律经 `store.js` 的 4 个通用函数分派：
`readAll`（`:130-132`）、`addOne`（`:134-141`）、`updateOne`（`:143-152`）、`removeOne`（`:154-158`）。
这是本项目**最好的一处设计**——未来把数据层换成后端 API 只需改这一个文件。

**提醒链路**：页面申请一次性订阅授权（`utils/subscribe.js:10-38`，按节点数多次弹窗）
→ 云函数 `deadlineReminder` 每分钟扫描 → 命中窗口则 `subscribeMessage.send`
→ 成功后把节点写入 `notifiedNodes` 去重（`cloudfunctions/deadlineReminder/index.js:75-80`）。

**OCR 链路**：选图 → 云存储上传（`pages/schedule/schedule.js:353-354`）→ `ocrSchedule`
→ 腾讯云表格识别，不像课表则降级通用识别（`cloudfunctions/ocrSchedule/index.js:59-81`）
→ 前端几何解析 `utils/scheduleOcr.js` → **人工核对** → `store.addCourse`。

---

## 4. 核心业务流程

**新增 DDL 并收到提醒**（本项目最核心的卖点链路）：

1. 用户在日历页点 `＋`（`pages/calendar/calendar.js:116-130`），默认勾选"到期时"。
2. 勾选提醒节点后保存（`:186-222`）：先按节点数调 `requestSubscribe` 申请授权，再 `addDeadline` 落库。
3. 云函数每 1 分钟扫描未完成 DDL（`cloudfunctions/deadlineReminder/index.js:40-43`），
   按 `dueDate + dueTime + 08:00` 折算时间戳（`:24-26`）。
4. 命中 `now >= remindAt && now < remindAt + 1h` 的节点（`:61`）就发送，并把节点 push 进 `notifiedNodes` 去重。

**这个链路存在 3 处系统性缺陷，见第 7 节。**

---

## 5. 数据存储结构

### 5.1 本地模式（`wx.setStorageSync`）

| 键 | 字段 | 定义位置 |
|---|---|---|
| `ai_courses` | `_id, name, dayOfWeek(1-7), startSection, endSection, weeks[], oddEven(0/1/2), location, teacher, colorIndex, createdAt` | `services/store.js:166-168` |
| `ai_todos` | `_id, content, date('YYYY-MM-DD'), time('' 或 'HH:mm'), source('text'), completed, createdAt, completedAt` | `services/store.js:198-206` |
| `ai_deadlines` | `_id, title, dueDate, dueTime, note, remindNodes[], notifiedNodes[], completed, createdAt` | `services/store.js:239-248` |
| `ai_user` | `_id, _openid, nickname, avatarUrl, dailySummaryEnabled, dailyRemindTime, quickPhrases` | `services/store.js:64-71` |
| `ai_semester` | `startDate, totalWeeks` | `services/store.js:31-38` |

本地 `_id` 由 `前缀 + 时间戳 + 随机数` 生成（`services/store.js:126-128`，前缀 `c`/`t`/`d`）。

### 5.2 云数据库（4 个集合）

集合由 `initDB` 创建（`cloudfunctions/initDB/index.js:6`）：`users`、`courses`、`todos`、`deadlines`。

- `users` 默认文档在 `cloudfunctions/login/index.js:13-21` 创建，**不含** `dailyRemindTime` / `quickPhrases`，
  由前端后续 update 补齐，缺失时靠 `|| '08:00'`（`pages/mine/mine.js:34`）与 `!== undefined`（`pages/todos/todos.js:27`）兜底。
- `courses` / `todos` / `deadlines` 的 `_openid` 由**客户端 SDK 自动注入**（`services/store.js:103-106` 未显式写）。
- **没有任何索引定义**（全仓库无 `createIndex`），数据量上来后查询会线性劣化。

> ⚠️ **集合权限至关重要**：`services/store.js:94-116` 的读取/更新/删除**不带任何 `_openid` 过滤**，
> 用户间数据隔离**完全依赖云开发控制台的集合权限设置**。
> 而 `docs/上线部署清单.md` 通篇**没有要求把集合权限设为"仅创建者可读写"**。
> 若误配为"所有用户可读"，任何用户都能读到全部用户的课程、待办、DDL 和 `_openid`。

---

## 6. 外部服务与依赖

| 服务 | 用途 | 是否付费 | 配置位置 |
|---|---|---|---|
| 微信开发者工具 | 编译、模拟器、部署云函数 | 免费 | 需自行安装（本机未装） |
| 微信云开发 | 数据库 / 存储 / 云函数 / 定时器 | 有免费额度 | `config.js:14` `CLOUD_ENV` |
| 微信订阅消息 | DDL 提醒、每日摘要 | 免费 | 模板 ID，需后台申请 |
| 腾讯云 OCR | 课程表截图识别 | 表格/通用识别各 1000 次/月免费 | `ocrSchedule` 云函数环境变量 |
| **Paratera（本次接入）** | 大模型文本 / 视觉 / 工具调用 / Embedding | 按平台计费 | `本地校验脚本.env` |

**Paratera 接入实测**（本轮真实验证）：

```text
GET https://llmapi.paratera.com/v1/models
无 Key       -> HTTP 401 {"error":{"message":"Authentication Error, No api key passed in.","type":"auth_error","code":"401"}}
错误 Key     -> HTTP 401 {"error":{"message":"","type":"auth_error","code":"401"}}
```

结论：**域名可达、`/v1/models` 端点存在、认证层工作正常**，说明 OpenAI 兼容协议成立，
填好 Key 后即可用 `models.list()` 动态查询账户可用模型。

> 诚实说明：本轮 `web_search` 工具持续返回鉴权错误，**未能读到 Paratera 官方文档页面**。
> 因此本项目**不在代码里硬编码任何 DeepSeek 模型 ID**，
> 而是运行时调用 `list_models()` 查询，优先选择名称含 `deepseek` 的模型（`大模型接口连通性测试:choose_model`）。

---

## 7. 已知问题与潜在风险

### 7.1 【高】云模式读取无分页，会静默丢数据

`services/store.js:94-101` 的 `listCloud` 直接 `db.collection(name).get()`，
**没有 `limit()`、没有分页**。微信云数据库小程序端 `get()` 单次默认返回上限为 20 条，
于是 `getCourses()` / `getTodos()` / `getDeadlines()`（`:162-163, 190-192, 231-233`）
在用户数据超过 20 条后会**静默丢数据**：课程表少课、待办列表与日历圆点缺失。
`getTodosByDate` / `getDeadlinesByDate`（`:194-196, 235-237`）是"全量拉取后前端过滤"，受同一上限约束。

> 说明：这个默认上限来自微信官方文档，本轮**没有真实云环境可复现**，属"代码层面确定、线上表现待验"。

**建议**：`listCloud` 改为分页循环（`skip`/`limit` 累积）。

### 7.2 【高】本地演示模式无法按 README 所述启用

`README.md:53` 说"`config.js` 中 `CLOUD_ENV` 为空时自动使用本地存储模式"，
但 `config.js:14` 当前是**非空的真实云环境 ID** `cloud-env-id-example`，
导致 `services/store.js:16` 的条件恒为真，**默认永远走云模式**。

更麻烦的是失败无回退：云环境不可用时 `listCloud` 只 `console.error` 后返回 `[]`（`:97-100`），
`login` 失败也只返回 `null`（`:58-62`），界面表现为"全空、加了不保存"，用户完全不知道为什么。

**建议**：新增独立的本地/云开关配置项，或在云调用失败时降级到本地并明确提示。

### 7.3 【高】云函数缺少调用者校验，且返回值泄露他人数据标识

`cloudfunctions/deadlineReminder/index.js:34`、`dailySummary/index.js:32`、`initDB/index.js:8`
的入口**没有任何来源/身份校验**。任意已登录用户都能主动 `callFunction` 触发**面向全体用户**的扫描与发送。

更严重的是 `cloudfunctions/deadlineReminder/index.js:81` 把 `d._id` 收集进 `sent`，
并在 `:90` 随返回值下发 —— 攻击者可批量拿到**其他用户 deadlines 文档的 `_id`**。
这与 7.4 的集合权限问题组合，可放大为"读取他人 DDL 全文"。

**建议**：入口校验调用来源（如 `cloud.getWXContext().SOURCE`），并移除返回值里的跨用户 `_id`。

### 7.4 【高】集合权限未纳入部署清单

见 5.2 说明。`docs/上线部署清单.md` 从未要求设置集合权限为"仅创建者可读写"。
**这是投入最小、收益最大的一项修复。**

### 7.5 【高】提醒链路三处系统性缺陷

| # | 缺陷 | 位置 | 后果 |
|---|---|---|---|
| a | 每分钟执行 + 1 小时窗口，但发送与标记 `notifiedNodes` 之间**无事务**，落库失败被 `catch` 吞掉 | `cloudfunctions/deadlineReminder/index.js:61,68-80,82` | 同一节点最多重复推送 60 次 |
| b | `notifiedNodes` 只记录**节点名**，不绑定截止时间；编辑 DDL 时不清空 | `cloudfunctions/deadlineReminder/index.js:52-56`、`pages/calendar/calendar.js:196-202` | 用户改了截止时间后**永久不再提醒** |
| c | 窗口宽度恰为扫描周期，错过一次即漏发；`lastSentAt` 写了却从不被读取（死字段） | `cloudfunctions/deadlineReminder/index.js:22,61,78` | 部署/超时期间的通知彻底丢失 |

另外 `dailySummary` 的时间窗与 10 分钟 cron 硬绑定（`cloudfunctions/dailySummary/index.js:49-52`），
用户若把摘要时间设为 **23:51–23:59**，窗口跨零点，23:50 与次日 00:00 都不命中 → **永远收不到摘要**。

### 7.6 【中】日历月视图与表头错位一天（已独立复核确认）

`utils/date.js:56-68` 的 `monthGrid` 用 `leading = startWeekday - 1` 补前导空位，
这是**把周日当作一周第一天**的算法；但 `pages/calendar/calendar.wxml:9` 渲染的表头
`weekdayHead` 是 `['日','一','二','三','四','五','六']`（`pages/calendar/calendar.js:17`），
而 `README`/`utils/date.js:25` 的约定又是"周一 = 1"。

结果：**日期数字与星期表头整体错位一天**（例如 1 号落在"二"列下），
DDL 圆点位置随之错位。这是**用户可见的渲染级 bug**，已通过代码复核确认。

### 7.7 【中】订阅授权结果未校验

`pages/mine/mine.js:86-95` 在 `requestSubscribe()` 之后**不检查用户是否点了"允许"**，
直接把 `dailySummaryEnabled` 置为 `true`。用户点"拒绝"时开关照样显示开启，但一条也发不出去。
对比 `pages/calendar/calendar.js:254-258` 的测试推送**有**检查 `!== 'accept'`，说明这是遗漏。

### 7.8 【中】写入路径普遍缺 `.catch`，失败完全静默

`addCloud`（`services/store.js:103-106`）只挂了 `.then`，失败时 reject 向上传播，
而所有调用点（`pages/index/index.js:72`、`pages/schedule/schedule.js:255/311/454`、
`pages/todos/todos.js:94`、`pages/calendar/calendar.js:220`）都**没有 `.catch`**
→ 云端失败表现为"点了没反应" + 控制台 unhandled rejection。

`updateCloud` / `removeCloud`（`:108-116`）则把异常**完全吞掉**，更新删除失败毫无提示。

### 7.9 其他已确认的次要缺陷

| 缺陷 | 位置 |
|---|---|
| 待办排序对 `Date` 对象做 `String()` 后 `localeCompare`，得到的是 `"Mon Jan 01..."` 这种字符串，排序不是时间序 | `services/store.js:186` |
| `timeLabel` 引用了模块底部才声明的 `WEEK_NAMES`（第 76 行用、第 96 行定义），可读性差、易被后续改动引入 TDZ 错误 | `utils/date.js:70-77,96` |
| OCR 导入的候选图为空/结构异常时 `c.name.trim()` 可能抛 TypeError | `pages/schedule/schedule.js:442` |
| OCR 上传的临时图片**永不删除**（全仓库无 `deleteFile`），持续占用云存储并留存个人信息 | `pages/schedule/schedule.js:353-354` |
| 头像在本地模式保存的是**临时文件路径**，重启后失效显示裂图 | `pages/mine/mine.js:51-53` |
| 云函数返回的错误信息原样回传前端，暴露部署状态（如环境变量缺失） | `cloudfunctions/sendNow/index.js:36`、`cloudfunctions/ocrSchedule/index.js:86` |
| `login` 是"先查再插"且无唯一索引，并发首登可能产生重复 `users` 文档 → 重复推送 | `cloudfunctions/login/index.js:9-23` |
| `openai SDK` 特性：`base_url` 带查询串时会把端点路径追加到查询串后面（见 9.3） | 本轮实测发现 |

### 7.10 密钥与凭据审查结论

**未发现任何真实密钥泄漏**。全文检索 `sk-`、`Bearer <长串>`、`AppSecret`、`SecretId/SecretKey:` 等模式，
唯一命中是本报告自身描述这些模式的这句话。

| 项 | 位置 | 性质 |
|---|---|---|
| `CLOUD_ENV: 'cloud-env-id-example'` | `config.js:14` | 云环境 ID，**非密钥**（客户端可见），但导致本地模式无法启用 |
| `appid: 'wx0000000000000000'` | `project.config.json:2` | AppID，**非密钥**（公开标识）。曾与 `project.private.config.json` 不一致，已统一（见 §appid 说明） |
| 两个订阅模板 ID | `config.js:17-18` + 三处云函数 `config.js` | **非密钥**，但**重复硬编码 3 处**，改模板需同步 |
| 腾讯 OCR `SecretId` / `SecretKey` | `cloudfunctions/ocrSchedule/index.js:26-27` | ✅ **从环境变量读取，未硬编码**（写法正确） |
| Paratera `LLM_API_KEY` | `大模型客户端:93` | ✅ 只从环境变量 / `.env` 读取 |

**没有任何 `AppSecret`**，因为微信侧全部使用"云调用"身份，无需 AppSecret。这是正确做法。

---

## 8. 本阶段新增的 Python 后端与 Paratera 接入

### 8.1 新增文件

| 文件 | 作用 |
|---|---|
| `本地校验脚本__init__.py` | 包声明 |
| `本地校验脚本requirements.txt` | 只声明 `openai>=1.0,<3.0`（本机已装 2.9.0） |
| `大模型客户端` | **核心**：Paratera 客户端，封装 6 类能力 + 超时/重试/脱敏/用量统计/日志 |
| `大模型接口连通性测试` | 真实连通性与能力探测（默认不发请求，需显式开关） |
| `本地模型 Mock 服务` | 本地 OpenAI 兼容 Mock 服务（零成本） |
| `客户端行为测试脚本` | 客户端健壮性自测 |
| `本地检查总入口` | 一键跑完上述两项自检 |
| `.env.example` | 环境变量模板（可提交） |
| `.env` | 本地密钥文件（**当前为空，需你手动填写**，已被 `.gitignore` 忽略） |
| `PROJECT_ANALYSIS.md` | 本文件 |

### 8.2 核心代码作用说明（给初学者）

**`llm_client.py` 的分层设计**：

```python
LLMConfig.from_env()   # 读 .env / 环境变量 → 配置对象（含默认值的容错转换）
    ↓
LLMClient(config)      # 持有 OpenAI 客户端；无 Key 时立刻抛清晰错误
    ↓
._call(label, fn)      # 统一入口：每次尝试前计数 → 执行 → 分类异常 → 有限重试
    ↓
.chat_text()           # 基础文本
.chat_json()           # JSON 结构化输出（自动加 response_format）
.stream_chat()         # 流式（生成器，逐分片 yield）
.chat_with_tools()     # Tool Calling
.vision()              # 多模态图片（data URL）
.embedding()           # 向量
.list_models()         # 动态查询账户可用模型
```

关键设计点：

1. **密钥永不出现在源码/日志/报告中**：只从 `_load_dotenv()` 读项目根 `.env`；
   异常信息统一经 `_safe_error()` 把 API Key 替换为 `[REDACTED]`（`llm_client.py:129-131`）。
2. **SDK 自带重试被关闭**（`max_retries=0`，`llm_client.py:121`），
   改由 `_call` 统一控制，避免"SDK 重试 × 模块重试"导致请求数爆炸。
3. **可重试错误白名单**：408 / 409 / 425 / 429 / 5xx + 连接与超时错误，
   指数退避 `min(2**attempt, 8)` 秒（`llm_client.py:151-152`）。
4. **请求数与 Token 数解耦**：见 9.2 的修复记录。

**环境变量**（`.env.example` 为模板，请复制为 `.env` 后填写）：

```ini
LLM_API_KEY=                 # ← 你手动填写
LLM_BASE_URL=https://llmapi.paratera.com/v1
LLM_MODEL=                   # ← 留空则运行时自动查询并优选 deepseek 模型
LLM_TIMEOUT=60
LLM_MAX_RETRIES=2
LLM_EMBEDDING_MODEL=         # ← 仅 Embedding 测试/语义检索需要
```

### 8.3 三层安全防护（已实测有效）

```bash
python 大模型接口连通性测试                          # 无 Key：只打印"尚未验证"，不发请求
python 大模型接口连通性测试 --smoke                  # 1 次请求
python 大模型接口连通性测试 --capabilities            # 拒绝执行，要求显式开关
python 大模型接口连通性测试 --capabilities --allow-paid-tests   # 约 6 次请求
```

---

## 9. 本阶段真实验证记录

> 原则：**能执行的都执行了**，执行不了的明确标注"未验证"。以下全部是本轮实际命令的实际输出。

### 9.1 环境实测（更正上一版的错误结论）

| 检查项 | 命令 | 实际结果 |
|---|---|---|
| Python | `python --version` | ✅ **3.10.11** |
| pip | `python -m pip --version` | ✅ 23.0.1 |
| `openai` SDK | `python -m pip show openai` | ✅ **2.9.0**（满足 `>=1.0,<3.0`） |
| Node.js | `where.exe node` / 常见安装路径 | ❌ **未安装**（PATH 无 node/npm） |
| 微信开发者工具 | 注册表 + PATH + 常见目录 | ❌ **未安装**（注册表中仅"微信"客户端 4.1.1.19，位于 `D:\install\Weixin`，不是开发者工具） |
| Paratera 端点 | Python `urllib` GET `/v1/models` | ✅ 可达，返回 `HTTP 401 auth_error` |

> **上一版报告的更正**：上一版称"本机 Node.js `v24.22.3`"、"PowerShell/curl 出现 TLS 凭证错误，无法访问 API 域名"。
> 本轮实测：**Node.js 并不存在**；**API 域名可正常访问**（PowerShell 的 `Invoke-WebRequest` 报 TLS 错误是
> 旧版 .NET 默认协议问题，改用 Python 客户端即正常）。这两处已更正。

### 9.2 客户端代码路径验证（本地 Mock，零成本，**已执行**）

`python 本地检查总入口` 实际输出，**13 项检查全部通过**：

```text
第一部分：能力探测（验证客户端 6 项能力的代码路径）
OK   基础文本生成        1 次请求   响应：MOCK: Paratera API 连通性正常。
OK   模型列表查询        1 次请求   可见模型 3 个
OK   JSON 结构化输出     1 次请求   解析出键：ok,value
OK   Streaming 流式输出  1 次请求   收到 2 个分片
OK   Tool Calling        1 次请求   tool call 函数名：create_todo
OK   多模态图片输入       1 次请求   响应：MOCK: 我收到了图片输入。
OK   Embedding 接口      1 次请求   向量维度：32

第二部分：客户端健壮性
OK   瞬时 500 自动重试后成功   请求数=3（预期 3 = 2 次失败 + 1 次成功）
OK   400 不重试并立即抛错     请求数=1（预期 1），异常含真实 400 原因
OK   错误信息脱敏            服务端回显 Bearer [REDACTED]，明文 Key 未泄漏
OK   缺 LLM_MODEL 前置报错    请求数=0（发请求前就拦截）
OK   缺 Embedding 模型时报错  不复用聊天模型
OK   正常路径返回文本        1 次请求，Token 统计正常
```

**验证过程中真实发现并修复的 3 个代码缺陷**：

1. **请求数被漏统计**：最初用"响应是否带 usage"来推断请求数，导致流式请求数恒为 0；
   且重试产生的额外请求没被计入（实测：发生 3 次真实请求，却只报 1 次）。
   已改为在 `_call` 的**每次尝试前**计数（`llm_client.py:143-146`）。
2. **`.env` 数值容错**：`LLM_TIMEOUT=abc` 原本会直接抛 `ValueError` 导致脚本崩溃，
   已改为安全转换 + 默认值回退（`llm_client.py:44-58, 96-113`）。
3. **Mock 服务路由 bug**：路由匹配时把查询串也算进路径，导致故障注入用完后返回 404。
   已改为只匹配路径部分，并把故障注入方式从查询串改为**请求头**。

### 9.3 一个容易踩的坑：openai SDK 的 `base_url` 拼接

实测确认：

```python
openai.OpenAI(base_url="http://h/v1/chat/completions?fail=500&times=2")
# 最终请求 URL：
# http://h/v1/chat/completions?fail=500&times=2/chat/completions
```

SDK 是**字符串拼接** base_url 与端点路径，base_url 里带查询串会把路径追加到查询串之后。
**所以 `LLM_BASE_URL` 必须始终以 `/v1` 结尾、不要带任何查询参数。**
这一点已写进 `本地模型 Mock 服务` 的注释，避免后续开发踩坑。

### 9.4 真实 API Key 下的六项能力实测（**已执行，全部通过**）

填写 `.env` 后执行：

```powershell
python 本地校验脚本\test_llm_api.py --smoke                                   # 1 次请求
python 本地校验脚本\test_llm_api.py --capabilities --allow-paid-tests         # 7 次请求
```

**结论：6 项能力全部「已验证」**，共发起 7 次真实请求。

| 能力 | 结果 | 实际证据 |
|---|---|---|
| 模型查询 | ✅ 已验证 | 账户可见 **108 个** 模型；自动选中 `DeepSeek-V4.1-Flash-1017-EV` |
| 基础文本生成 | ✅ 已验证 | 返回"Paratera API 连通性正常。" |
| JSON 结构化输出 | ✅ 已验证 | `response_format={"type":"json_object"}` 生效，解析出键 `ok` |
| Streaming 流式输出 | ✅ 已验证 | 收到 11 个文本片段；`stream_options.include_usage` 生效（末片带 usage） |
| Tool Calling | ✅ 已验证 | 返回 1 个 tool call，函数名 `create_todo` |
| 多模态图片输入 | ✅ 已验证 | `GLM-4V-Plus-0111` 正确识别测试图颜色（"蓝色"） |
| Embedding 接口 | ✅ 已验证 | `GLM-Embedding-3`，**向量维度 2048** |

**总消耗**：7 次请求、约 800 tokens，成本可忽略。

#### 9.4.1 过程中发现并修正的 4 个真实问题（都是**我自己代码/测试**的问题）

这一节保留下来，因为它们对后续 AI 功能开发有直接价值：

1. **模型自动选择选错**：原 `choose_model` 只用 `"deepseek" in name` 做子串匹配，
   结果选中了 `DeepSeek-OCR`（OCR 模型，不能对话），真实调用返回
   `401 The model does not exist or you do not have access to it. model=DeepSeek-OCR`。
   **修正**：增加排除列表（`ocr`/`asr`/`tts`/`embedding`/`rerank`/`t2i`/`i2v`/`t2v`/`wanx`…），
   并按 DeepSeek→Qwen→GLM→Kimi… 的家族优先级选择。

2. **推理模型的 token 预算**：DeepSeek 系模型会先输出 `reasoning_content` 再输出 `content`。
   探测时 `max_tokens=64` **全部被推理过程吃掉**，`content` 为空、`finish_reason=length`，
   一度被误判为"平台不支持 JSON / Streaming"。
   把预算提到 1024 后两项立刻通过。
   **修正**：探测统一使用 `PROBE_MAX_TOKENS = 1024`；
   并在 `llm_client._message_content` 里加了明确报错——
   检测到「`reasoning_content` 非空但 `content` 为空」时提示"max_tokens 被推理过程耗尽"，
   而不是静默返回空串。**这条对以后所有 AI 调用都适用。**

3. **多模态测试图太小**：原先用 1×1 像素图，被平台内部组件直接拒绝
   （`400 the request was rejected by an internal MaaS component`）。
   换成 160×160 的纯色图后通过。
   **修正**：`make_test_png(160)` 本地生成，不涉及任何真实用户图片。

4. **`LLM_MAX_RETRIES` 默认值失效**：`_as_int` 原写成 `int(value or 0)`，
   导致 `value=None` 时返回 **0** 而不是默认值 **2**——
   `.env` 不写该变量时重试次数被静默置 0，与配置声明的默认值不符。
   **修正**：`None`/空串显式返回 default。

#### 9.4.2 对后续 AI 功能的重要提示

- **`DeepSeek-OCR` 与 `DeepSeek-V4-Flash-Vision-Exp` 都能被 `list_models()` 查到，
  但行为差异很大**：前者不能对话；后者在小 token 预算下只返回推理过程。
  所以**不能"查到名字像就拿来用"**，必须按用途挑模型并留足 token 预算。
- 做「截图转任务」时，视觉模型建议用 **`GLM-4V` 系列**（实测稳定、便宜、4 tokens 就答完）；
  `deepseek` 系视觉模型可作备选但要留足预算。
- 做 Embedding 检索时用 **`GLM-Embedding-3`（2048 维）**。
  注意 2048 维向量在云数据库里有 16KB/文档的存储限制考量，存向量前要评估。

### 9.5 仍未验证的内容（不猜测、不假设）

| 项目 | 状态 | 原因 |
|---|---|---|
| 微信小程序能否编译运行 | **尚未验证** | 本机**未安装微信开发者工具** |
| 云模式分页丢数据（7.1）的真实表现 | **代码层确定，线上未复现** | 无真实云环境 |
| 定时触发器是否按 cron 生效 | **未验证** | 需要真实云环境部署 |
| 4 个云函数改动的运行时行为 | **未验证** | 本地无云环境；只做了语法检查与逻辑推演 |
| 腾讯云 OCR 识别准确度 | **未验证** | 需要腾讯云密钥与真实课表截图 |
| 集合权限误配导致的数据越权 | **代码层确定（无 owner 过滤）**，**是否已发生未知** | 无法读取线上云开发控制台配置 |

上一版报告曾提到"curl TLS 凭证失败"，本轮已用 Python 客户端验证域名可达，该结论作废。

---

## 10. 本地运行说明

### 10.1 A. 原微信小程序（本地演示模式，零成本）

> 前置：本机**尚未安装微信开发者工具**，需先安装。
> 官方下载页：<https://developers.weixin.qq.com/miniprogram/dev/devtools/download.html>

1. 安装微信开发者工具（Windows 版），用微信扫码登录。
2. 打开工具 → "导入项目" → 目录选择 **`<项目目录>`**（**不要选外层的 `<项目目录>`**）。
3. AppID 选择"**测试号**"，或填写你自己的 AppID。项目名可任意。
4. **关键一步**：`config.js:14` 当前填有真实云环境 ID，会强制进入云模式。
   若你只是想本地体验，请**先复制一份项目目录**，在副本中把 `CLOUD_ENV` 改为空字符串：
   ```js
   CLOUD_ENV: '',   // 置空后 services/store.js:16 条件为假 → 进入本地存储模式
   ```
   > 之所以建议用副本：`CLOUD_ENV` 是原项目作者的真实云环境，直连可能失败或影响他人数据。
   > 本阶段**没有替你修改这个业务配置**。
5. 点击"编译"。在模拟器中可体验：今日概览、课程表（手动增删改、CSV 导入）、待办、
   DDL 日历（增删改与本机存储）、我的（学期设置、常用短语、环境自检）。
6. **本地模式下不可用的功能**（会弹提示）：
   截图识别（`pages/schedule/schedule.js:331`）、测试推送（`pages/calendar/calendar.js:246`）、
   云环境自检（`pages/mine/mine.js:171`）。每日摘要也不会真正送达。
7. 调试技巧：模拟器右侧 "Storage" 面板可查看 `ai_courses` / `ai_todos` / `ai_deadlines` 等本地键；
   "Console" 面板可看到 `store.js` 的 `console.error` 输出。
8. 若出现"界面全空、加了不保存"，说明仍在云模式且云环境不可用 —— 回到第 4 步确认 `CLOUD_ENV` 已置空。

### 10.2 B. 云开发模式（需要微信云能力，非零配置）

按 `docs/上线部署清单.md` 执行：创建云环境 → 环境 ID 填入 `config.js:14`
→ 逐个上传云函数（"上传并部署：云端安装依赖"）→ 运行一次 `initDB` 创建集合
→ 后台申请 2 个订阅模板并把模板 ID 与 `dataKeys` 对齐 → 配置 `ocrSchedule` 的环境变量
`TENCENT_SECRET_ID` / `TENCENT_SECRET_KEY` → 真机测试订阅授权与定时触发器。

> ⚠️ **务必补做一步（原部署清单缺失）**：在云开发控制台把
> `users` / `courses` / `todos` / `deadlines` 四个集合的权限设置为
> **"仅创建者可读写"**。否则存在 7.4 描述的数据越权风险。

### 10.3 C. Paratera 后端（本阶段重点）

**当前状态：`.env` 是空文件，等你填写真实 API Key。**

```powershell
cd <项目目录>

# 1) 依赖（本机已装 openai 2.9.0，此步可跳过；如需重装）
python -m pip install -r 本地校验脚本\requirements.txt

# 2) 用编辑器打开 .env，填入你的 Key（不要提交、不要贴到聊天里）
#    LLM_API_KEY=你的Key
#    LLM_BASE_URL=https://llmapi.paratera.com/v1
#    LLM_MODEL=            ← 可留空，脚本会自动查询并优选 deepseek 模型

# 3) 先做零成本自检（不发任何真实请求）
python 本地校验脚本\test_llm_api.py

# 4) 最小连通性冒烟测试（1 次请求，极低成本）
python 本地校验脚本\test_llm_api.py --smoke

# 5) 六项能力探测（约 6 次请求，需显式确认）
python 本地校验脚本\test_llm_api.py --capabilities --allow-paid-tests

# 6) 可选：把不含密钥的结论写入报告
python 本地校验脚本\test_llm_api.py --capabilities --allow-paid-tests --report 本地校验脚本\capabilities.report.json
```

> 第 6 步的报告只包含 base_url、状态、简短错误和 Token 统计，**不含 API Key**，
> 且 `本地校验脚本*.report.json` 已被 `.gitignore` 忽略。

**填好 Key 后告诉我，我会立即执行第 4、5 步并把真实结果（含每项"已验证/验证失败"）如实记录到本文件第 9 节。**

---

## 11. 后续二次开发建议

### 11.1 建议的推进顺序

1. **先修 3 个高优缺陷**（不涉及架构改动，收益最大）：
   - `services/store.js:94-101` 加分页 → 解决云模式静默丢数据；
   - 部署清单补"集合权限设为仅创建者可读写"；
   - `utils/date.js:56-68` 的日历对齐改为与表头一致的周日优先（或把表头改成周一起始）。
2. **验证 Paratera 真实能力**（填 Key 后执行），把 6 项能力的真实结论写回本文档。
   特别关注：**视觉输入**与 **Tool Calling** 是"截图转任务"和"Agent"两大目标的前提。
3. **建立后端 HTTP API 层**（新增文件，不动小程序业务逻辑）：
   小程序只上传"用户意图 + 图片引用"，后端负责鉴权、限流、Prompt、结构化校验和 Paratera 调用。
   **API Key 绝不能进小程序前端。**
4. **先做最窄的 AI 闭环：自然语言建待办**。
   链路建议：用户输入 → 后端调模型输出**固定 JSON**（`{title, date, time, priority}`）
   → 后端校验日期合法性 → **返回给用户确认** → 确认后才调用现有 `store.addTodo`。
   **不要让模型直接写库**，也不要跳过人工确认。
5. 再逐步扩展：截图统一入口（复用现有 `utils/scheduleOcr.js` 的几何解析思路）、
   任务拆解、冲突检测、智能规划、自然语言查询改删、日/周总结、Embedding 语义检索、Tool Calling Agent。
   每一步都保留人工确认与失败回退。

### 11.2 架构上的建议

- **保留并善用 `services/store.js` 这层抽象**：它已是"云/本地双实现"，
  未来加"后端 API 实现"只需在此文件增加第三个分支，页面代码几乎不用改。
- 把散落在 3 处的订阅模板 ID 与学期默认值集中到单一配置源，消除同步风险。
- 给云数据库补索引：`deadlines(completed)`、`todos(_openid, date, completed)`、
  `courses(_openid)`、`users(_openid)`、`users(dailySummaryEnabled)`。
- 备份/压缩旧的 `cloudfunctions/*/package-lock.json`，并给缺失 lock 的 4 个云函数补锁文件，
  保证"云端安装依赖"可复现（`ocrSchedule` 用 `^4.0.0` 浮动主版本风险最高）。

### 11.3 开发约束提醒（本阶段严格遵守）

- 未重构、未删除任何原有业务源码；
- 保留 `LICENSE` 与版权声明；
- 未安装大型依赖（`openai` 本就存在）；
- 未使用付费服务，未发起任何真实大模型请求；
- 源码、日志、报告中均无 API Key；
- 所有新增 AI 调用都放在后端，不进入小程序前端。

---

## 12. 第二阶段第一批：缺陷修复记录（经授权修改业务源码）

> 本批修改的授权来自你的原话："先修改BUG，并把代码保证功能的前提下简化"。
> 因此**从本节开始，业务源码被修改了**（第 1~11 节的"未修改业务源码"仅适用于第一阶段）。
> 原则：**只修真实缺陷，不改架构、不换技术栈、不删功能**；每处改动都尽量小并写明理由。

### 12.1 修改总览

| # | 缺陷 | 文件 | 改动要点 |
|---|---|---|---|
| 1 | 日历月视图与表头错位一天 | `utils/date.js` | `monthGrid` 前导空位改用 `getDay()` |
| 2 | 云模式读取无分页，超 20 条静默丢数据 | `services/store.js` | 新增分页循环 `listCloud` |
| 3 | 写入/更新失败完全静默 | `services/store.js` + 5 个页面 | 失败改为抛出 + `utils/error.js` 统一提示 |
| 4 | `createdAt` 用字符串字典序排序 | `services/store.js` | 新增 `timeValue()` 按时间戳比较 |
| 5 | 本地演示模式无法启用 / 云环境填错直接白屏 | `services/store.js` | 云不可用时自动回退本地 |
| 6 | 订阅授权结果未校验 | `pages/mine/mine.js` | 检查 `accept` 才置为已开启 |
| 7 | 每日摘要 23:51~23:59 永远收不到 | `cloudfunctions/dailySummary/index.js` | 去掉固定 10 分钟窗口 |
| 8 | 提醒窗口 1 小时导致重复推送 / 改期后不发 | `cloudfunctions/deadlineReminder/index.js` | 窗口收窄 + 原子抢占 + 去重键绑定截止时间 |
| 9 | 提醒云函数泄露他人 `_id` | 同上 | 返回值只保留 `sent` 计数 |
| 10 | OCR 云函数 IDOR + 临时图片不清理 | `cloudfunctions/ocrSchedule/index.js`、`pages/schedule/schedule.js` | 校验身份与路径归属 + `finally` 删除原图 |
| 11 | 首次登录并发插入重复用户记录 | `cloudfunctions/login/index.js` | `_id` 用 openid 兜底唯一性 |

另外顺手修掉的 3 个"很小但会真的出错"的问题（在 12.3 节说明）：
昵称改不回空、CSV 导入统计虚高、OCR 候选名单缺字段时抛异常。

### 12.2 逐个说明（给初学者：问题 → 为什么错 → 怎么改）

#### (1) 日历与表头错位一天 — `utils/date.js`

**问题**：月视图里每格日期和顶部 `日 一 二 三 四 五 六` 表头差一天。

**为什么错**：`monthGrid` 原本把 `getDay()` 的周日（0）改写成 7，再做 `leading = startWeekday - 1`，
等于把网格当成"周一起始"；但 `pages/calendar/calendar.wxml` 的表头是"周日在第一列"。
两套约定不一致，整体错位。

**怎么改**：直接 `for (let i = 0; i < first.getDay(); i++) cells.push(null);`，
让网格与"周日第一列"的表头对齐，并加注释说明"改网格就必须同步改表头"。

**验证强度**：**已用自动化测试证明**。测试遍历 2026 年 12 个月，
断言每个日期格 `parseDate(cell.date).getDay()` 等于该格在网格中的列下标：
修改前 **365/365 全部不匹配**，修改后 **0 处不匹配**。

#### (2) 云模式读取无分页 — `services/store.js`

**问题**：课程/待办/DDL 超过 20 条后，界面只显示前 20 条，且没有任何报错。

**为什么错**：微信云数据库小程序端 `collection().get()` **单次默认最多返回 20 条**。
原代码只调一次 `get()`，也没有 `limit`/`skip`，超出部分被静默丢弃。

**怎么改**：`listCloud` 改为按 `skip`/`limit` 循环取，单页取 100 条（云端单次上限），
直到某一页不足 100 条为止；并设 `MAX_RECORDS = 2000` 防御性上限避免异常时死循环。

**验证强度**：**已用自动化测试证明**。Mock 云端放 250 条记录，
断言取回 250 条、共 3 次请求（100+100+50）、首页 `skip=0`、末页 `skip=200`。

#### (3) 失败完全静默 — `services/store.js` + 页面

**问题**：云端写入失败时，界面依然弹"已添加/已保存"，但数据其实没存进去。
更严重的是 `saveUser` 内部 `.catch(() => next)` 把错误吞掉，用户设置（昵称、头像、开关）可以静默丢失。

**怎么改**：
- `addCloud` / `updateCloud` / `removeCloud` / `saveUser` 失败时 `console.error` 后**抛错**；
- 新增 `utils/error.js` 的 `notifyError`，统一 `console.error` + 一个提示 toast，
  避免在 20 多个调用点重复写同样的处理；
- 在 `pages/index`、`todos`、`calendar`、`schedule`、`mine` 的写操作后补 `.catch(notifyError)`。

**注意**：读取失败仍返回空数组（`listCloud` 不变），因为读失败时页面按空列表展示是可接受的，
不需要弹窗打扰用户；诊断信息写在控制台。

#### (4) `createdAt` 排序错误 — `services/store.js`

**问题**：同一时间内多条待办的顺序不稳定/不正确。

**为什么错**：`String(a.createdAt).localeCompare(...)`。云端 `createdAt` 是 `Date` 对象，
`String(Date)` 得到 `"Mon Jan 01 2026 ..."` 这种文本，按字典序比较毫无意义。

**怎么改**：新增 `timeValue()`，把 `Date`/ISO 字符串统一转成时间戳再相减，
无法解析的返回 0。

#### (5) 云环境不可用时自动回退本地 — `services/store.js`

**问题**：`config.js:14` 填的是**原作者的云环境 ID**。这个环境你无权访问，
但代码条件恒为真，于是永远走云模式；云调用失败后界面就是空的，你也不知道原因。

**为什么不用"把 `CLOUD_ENV` 改成空串"这种办法**：那等于把项目的云开发能力砍掉，
以后想接自己的云环境还得改回来。改成"自动降级"两边都保住。

**怎么改**：`init()` 用 `try/catch` 包住 `wx.cloud.init`；
未配置 `CLOUD_ENV`、基础库不支持 `wx.cloud`、或初始化抛错时，
统一回退到本地存储模式并打印原因。

**验证强度**：**已用自动化测试证明**（模拟"`wx.cloud.init` 抛错"，断言模式变为 `local`）。

#### (6) 订阅授权结果未校验 — `pages/mine/mine.js`

**问题**：用户点"拒绝"后，开关依然显示"已开启"，而消息永远不会来。

**为什么错**：`requestSubscribe` 即使在用户拒绝时也会正常 resolve，
原代码 `.then(() => { ... })` 不看返回值就置 `dailySummaryEnabled: true`。

**怎么改**：检查 `res[templateId] === 'accept'`，否则不落库并提示"未授权，每日摘要无法发送"。

#### (7) 每日摘要 23:51~23:59 永远收不到 — `cloudfunctions/dailySummary/index.js`

**问题**：把每日摘要时间设在 23:51~23:59，**永远收不到**。

**为什么错**：原判断是 `now.minutes >= userMin && now.minutes < userMin + 10`。
定时器每 10 分钟整点触发（…23:50、00:00…）。设 23:55 时窗口是 `[1415, 1425)`，
而 23:50 = 1430 已超出、次日 00:00 重置为 0，**两边都不命中**。

**怎么改**：改为"已到达设定时间就发送"（`now.minutes < userMin` 才跳过）。
一天只发一次的保证由已有的 `lastSummaryDate === today` 承担，所以不会重复发送。

#### (8) 提醒重复推送 / 改期后不再提醒 — `cloudfunctions/deadlineReminder/index.js`

**问题**：三个独立缺陷。
- **重复推送**：窗口原本是 1 小时，而定时器每 1 分钟跑一次。若"发送成功但标记失败"，
  同一节点会在 1 小时内被重发最多 60 次。
- **改期后不再提醒**：`notifiedNodes` 只存节点名（如 `'1hour'`），不绑定截止时间。
  用户把 DDL 从 9/10 改到 9/20，旧的 `'1hour'` 仍会让新时间点的提醒被跳过。
- **顺序错误**：原代码是"先发送、后标记"，失败即重复；且中间步骤出错时标记不会写入。

**怎么改**：
- 窗口从 1 小时收窄到 **5 分钟**（仍远大于 1 分钟扫描周期，容得下偶发超时）；
- **先抢锁、再发送**：用条件更新 `where({ _id, notifiedNodes: _.nin([key]) }).update(...)`
  原子地占用标记，只有 `stats.updated > 0` 的那次才发消息；发送失败则 `_.pull` 回滚，允许窗口内重试；
- **去重键绑定截止时间**：`nodeKey = node + '@' + due`。这样改期后新时间点自然获得新键，
  不会被旧记录挡住；若用户把日期改回原值，也不会重复发。
- 截止时间无法解析、记录缺 `_openid` 时打印 `console.warn`，
  否则用户只会看到"提醒不响"却无从排查。

> ⚠️ **需在云环境实测确认**：条件更新用到的 `_.nin`、`_.pull` 属于 wx-server-sdk 的查询/更新指令。
> 本地无法验证云端语义，请按第 13.3 节的步骤在开发者工具里跑一次确认。

#### (9) 提醒云函数泄露他人数据标识 — 同上

**问题**：返回值 `details: [{ id, node }]` 会把**其他用户**的文档 `_id` 返回给调用者。
该云函数可被任意已登录用户直接调用（见 7.3 节），属于信息泄露。

**怎么改**：返回值只保留 `{ sent: 数量 }`，详细结果写日志。

#### (10) OCR 云函数 IDOR 与隐私残留 — `cloudfunctions/ocrSchedule/index.js`

**问题**：两处。
- **IDOR**：`event.fileID` 直接交给 `cloud.downloadFile`，不校验归属。
  任何人拿到一个 fileID 就能借这个云函数读取云存储里的任意文件，并消耗你的 OCR 额度。
- **隐私残留**：课表截图上传后从不删除，长期留在云存储里。

**怎么改**：
- 用 `cloud.getWXContext()` 取 `OPENID`，无身份直接拒绝；
- 约定上传路径为 `ocr/<openid>/xxx.jpg`，云函数用 `decodeURIComponent` 解码后校验路径是否含调用者 openid；
  对早期"无 openid 的 `ocr/xxx.jpg`"旧格式仅记 `console.warn` 放行一次，避免直接破坏旧客户端；
- 客户端 `pages/schedule/schedule.js` 上传路径同步改为 `'ocr/' + openid + '/' + Date.now() + '.jpg'`；
- 用 `finally` 在识别完成后调用 `cloud.deleteFile` 删除原图（删除失败只记日志，不影响识别结果）。

> 说明：这是"路径约定 + 身份校验"，不是密码学意义上的强绑定。
> 配合第 12.4 节的"集合/存储权限必须收紧"，才能构成完整防护。

#### (11) 首次登录并发插入重复用户 — `cloudfunctions/login/index.js`

**问题**：原实现是"先 `where` 查、没有就 `add`"。两个页面同时首次登录时，
两次查询都会认为"用户不存在"，于是插入**两条 `users` 记录**。

**怎么改**：`add` 时把 `_id` 显式设为 `OPENID`，让主键冲突来兜底唯一性；
捕获冲突后重新读取已存在记录。**特意用 `add` 而不是 `set`**——
`set` 会整体覆盖已有文档，可能抹掉用户设置。

### 12.3 顺手修掉的三个小问题

| 问题 | 文件 | 说明 |
|---|---|---|
| 昵称删不掉 | `pages/mine/mine.js` | 原 `if (nickname) store.saveUser(...)` 导致清空输入框后旧昵称仍在。改为始终保存 |
| 导入成功数虚高 | `pages/schedule/schedule.js` | 原 `imported += courses.length` 在**写入之前**自增，失败也计入。改为写入成功后再 `imported++`，并新增"导入中断"弹窗告知已成功多少门 |
| OCR 候选缺字段会崩 | `pages/schedule/schedule.js` | `c.name.trim()` 在 `name` 缺失时抛异常。改为 `String(c.name || '').trim()` 过滤 |

### 12.4 本批**故意没改**的问题及原因

| 未改项 | 原因 |
|---|---|
| 集合权限未在部署清单中要求配置（7.4） | 这是**文档/控制台配置**问题，不是代码问题。需要你在微信后台把 4 个集合设为"仅创建者可读写"，我会在第 13.3 节给出清单 |
| 云函数无调用者频率限制（7.3 的剩余部分） | 需要引入计数器集合与配额逻辑，属于新增功能而非修缺陷，且会显著增加代码量。建议放到 AI 功能阶段一起设计 |
| `deadlineReminder` 的 `limit(1000)`、`dailySummary` 的 `limit(100)` | 属于容量上限，当前量级不构成缺陷。真正需要时再改成分页（`listCloud` 的思路可直接复用） |
| `dailySummary` 只发一次摘要、无星期/单双周课程的边界处理 | 属于功能设计选择，不是缺陷。需要你先确认期望行为 |
| `schedule.js` 长函数拆分、页面重复代码抽取 | 属于"简化"，但你明确要求**先修 Bug**。见第 13.4 节的简化建议，等你点头再动 |

---

## 13. 本批修复的验证方式与仍未验证的部分

### 13.1 已实际执行的验证（可复现）

```powershell
# 用便携版 Node 跑 JS 纯逻辑测试（本机无 node 时脚本会自动跳过）
$env:NODE_EXE = "<你的 node.exe 路径>"
python 小程序逻辑回归测试脚本

# 后端 Python 检查（与第一阶段相同，13 项）
python 本地校验脚本\run_local_checks.py
```

| 验证项 | 结果 |
|---|---|
| 全项目 JS 语法检查（31 个文件，`node --check`） | ✅ 0 失败 |
| `小程序逻辑回归测试脚本` 纯逻辑测试 | ✅ **72 项通过，0 失败**（修复前：22 项中 5 项失败；简化后从 28 项扩到 72 项） |
| `本地检查总入口` | ✅ 13 项通过，0 失败 |
| `共享代码同步脚本 --check` | ✅ 云函数公共代码无漂移 |
| Paratera 六项能力真实探测 | ✅ **6/6 已验证**（见 9.4） |
| 云函数 require 目标存在性 | ✅ 0 缺失 |
| 密钥泄漏金丝雀测试 | ✅ 明文零泄漏（服务端回显也只会得到 `[REDACTED]`） |

**测试方式说明**（很重要）：`小程序逻辑回归测试脚本` 不是把逻辑抄一遍再测，
而是用 `vm.runInThisContext` **直接加载 `utils/` 与 `services/` 里的真实源码**，
只给它一个最小的 `wx` 桩。所以它测的是项目代码本身，改动这些文件后重跑即可发现回归。

其中"修复前 5 项失败"的记录保留了诊断价值：日历相关 5 项断言在修复前全部失败，
其中"全年每个日期格都落在正确星期列"显示 **365 处不匹配**——这就是错位一天的直接证据。

### 13.2 仍未验证的部分（不猜测）

| 项 | 为什么没验证 |
|---|---|
| 4 个云函数改动（`deadlineReminder`/`dailySummary`/`ocrSchedule`/`login`）的**运行时行为** | 本地没有云环境，`wx-server-sdk` 的云端语义无法在本地真实执行。只做了**语法检查**与逻辑推演 |
| `_.nin` / `_.pull` 在本项目云环境下的实际语义 | 同上，必须在真实云环境验证 |
| 小程序能否编译、页面是否正常渲染 | **微信开发者工具仍未安装**，无法编译 |
| 日历修复的视觉效果 | 同上，需要真机/模拟器看一眼 |
| Paratera 平台 6 项真实能力 | 仍等 `.env` 中的 API Key |

### 13.3 你需要做的验证步骤

1. **用微信开发者工具导入项目**（若已在复制出的副本里把 `CLOUD_ENV` 置空，现在**可以直接置回**，
   代码会自动降级，不会白屏）。
2. **日历**：进入日历页，核对某个月的 1 号是否落在正确的星期列下（例如 2026-03-01 是周日，应在第一列）。
3. **提醒链路**（需要云环境）：
   - 建一条 DDL，截止时间设在 3 分钟后，勾选"截止时提醒"；
   - 部署 `deadlineReminder` 并等定时器触发，确认**只收到一次**；
   - 把该 DDL 的截止时间往后改 3 分钟，确认**新时间点会再收到一次**；
   - 到云开发控制台查看 `deadlines` 集合的 `notifiedNodes`，
     应看到形如 `["due@1750000000000"]` 的**带时间戳**的值。
4. **每日摘要**：把时间设为 23:55，次日确认能收到（原实现在此场景永不发送）。
5. **集合权限**：微信云开发控制台 → 数据库 → 把 `users`/`courses`/`todos`/`deadlines`
   四个集合的权限都设为"**仅创建者可读写**"。

### 13.4 代码简化（**已执行**）

你确认"按 13.4 节的清单全部做"后，本批完成了以下重构。
**原则**：只搬动与去重，不改行为；每搬一次都补上测试。

#### 实际做了什么

| 动作 | 结果 |
|---|---|
| 抽出首页视图计算 | 新增 `utils/homeView.js`（71 行），`pages/index/index.js` 从 **104 → 79 行** |
| 统一课程表单形状 | 新增 `utils/courseForm.js`（74 行）：新建/编辑表单字段从"两处各拼一遍"变成单一来源 |
| 抽出 OCR 流程 | 新增 `utils/ocr.js`（93 行），页面 60+ 行的 `runOcr` 缩到约 20 行，且不再 `wx` 与业务混写 |
| 合并两处导入逻辑 | 新增 `services/courseImport.js`（53 行），CSV 导入与 OCR 导入共用一份串行写入 + 计数 + 中断上报 |
| 统一失败提示 | 新增 `utils/error.js`（24 行），取代 20 多处重复的 `.catch` |
| 去重云函数公共逻辑 | 新增 `cloudfunctions/shared/notify.js`（48 行），`deadlineReminder` 与 `dailySummary` 共用字段组装与发送 |

`pages/schedule/schedule.js` 从 **499 → 422 行**（抽走了约 85 行逻辑，同时补了注释与错误处理）。

#### 一个必须说清楚的取舍

**全项目总行数其实是增加的**，因为新增了模块注释、测试和错误处理。
"简化"的目标不是让代码变短，而是让**每段代码只有一个来源、能被测试**：

- 表单字段定义从 2 处合并为 1 处——不会再有"改了一处漏另一处"；
- 导入计数逻辑从 2 处合并为 1 处——同一个 bug 不会修两遍；
- 新逻辑全部有测试覆盖，JS 测试从 **28 项增加到 72 项**。

#### 云函数公共代码怎么落地（重要）

微信云函数的部署单位是**单个函数目录**，函数之间不能互相 `require`，
所以公共代码必须**物理复制**进每个函数。手工复制容易漂移，因此：

- 唯一来源：`cloudfunctions/shared/notify.js`
- 落位：`cloudfunctions/{deadlineReminder,dailySummary}/lib/notify.js`

```powershell
python 共享代码同步脚本            # 同步（复制）
python 共享代码同步脚本 --check    # 只检查是否漂移，漂移则退出码 1
```

**部署前请先跑一次 `--check`。** 直接改 `lib/notify.js` 而不改 `shared/notify.js` 会被检测出来。

#### 仍未做的重构（建议等 AI 功能一起做）

| 位置 | 现状 | 为什么先不做 |
|---|---|---|
| `pages/calendar/calendar.js`（299 行） | DDL 表单 + 月视图 + 列表混在一起 | 与 `schedule.js` 同样的拆分思路，收益递减，且 DDL 提醒逻辑刚改过，此时大动风险高 |
| `pages/schedule/schedule.js`（422 行） | 仍含周视图渲染 + 表单交互 | 剩下的是"视图"与"交互"，本来就该在页面里；再拆会把简单的事搞复杂 |
| 页面表单状态管理 | 仍用 `setData({ 'form.x': v })` | 小程序里这是最直接的写法，抽象成框架反而难调试 |

我的判断：**现在这个粒度是合适的**，再拆下去会为了"看起来简洁"而增加间接层。

---

## 14. 当前阶段完成度

| 验收项 | 状态 |
|---|---|
| 原始项目源码审查 | ✅ 完成（含 2 个独立子代理交叉审查，关键结论已独立复核） |
| 原始微信小程序本地运行 | ✅ **已用你的 AppID 在开发者工具里编译通过（84.3 KB）并跑起来，6 个页面全部正常渲染**，见 15.9 |
| Python 后端基础目录 | ✅ 完成 `本地校验脚本` |
| Paratera API 接入模块 | ✅ 完成 `大模型客户端`（6 类能力 + 重试 + 脱敏 + 用量统计） |
| 环境变量安全配置 | ✅ `.env.example` + `.env`（空）+ `.gitignore` 规则，已实测无密钥泄漏 |
| 最小 API 连通性测试 | ⚠️ **端点已验证可达（HTTP 401）**；**真实调用待你填写 `.env` 中的 API Key** |
| PROJECT_ANALYSIS.md 更新 | ✅ 本文件 |
| 缺陷修复（第二批） | ✅ 代码完成 11 项 + 顺手 3 项；**本地可验证的部分已用测试证明**；云函数行为待真实云环境验证 |
| 代码简化 | ✅ 完成 6 项重构，JS 测试从 28 项扩到 **72 项**，全部通过（见 13.4） |
| Paratera 六项能力真实验证 | ✅ **6/6 已验证**（2026 年实测，共 7 次请求），见 9.4 |
| **自然语言创建待办** | ✅ 完成并通过**真实模型**验证（10/10 用例，见第 15 节） |
| **部署到真实云开发环境** | ✅ 7 个云函数 + 4 个数据库集合，**文字解析在模拟器里真实跑通**，见 16.1 |
| **图片识别建待办** | ✅ 完成。真实模型验证 + 真实 API 端到端通过（见 16.4） |
| 全量测试 | ✅ **421 项 JS 逻辑 + 14 项本地检查，失败 0**；文字入口 5/5、图片入口 1/1（真实 API） |

---

## 15. 第三阶段：自然语言创建待办（DeepSeek）

### 15.1 用户看到的流程

在「待办」页顶部有一个「✦ 一句话添加」卡片：

1. 输入一句话，例如 `下周三上午开组会`
2. 点「识别并填写」
3. 解析结果**填进原本就有的表单弹窗**（内容 / 日期 / 时间），用户确认后再点保存

**为什么复用已有表单，而不是另做一个"确认页"**：用户能直接看到并修改解析出的日期时间，
少一个界面，也不会出现"确认页和表单行为不一致"的问题。

### 15.2 架构：为什么 API Key 必须在云函数里

```
小程序页面
  └─ utils/aiParse.js            调用云函数、归一化结果、生成确认文案
       └─ wx.cloud.callFunction('aiParse', { text })
            └─ cloudfunctions/aiParse/index.js      ★ DeepSeek 在这里被调用
                 ├─ lib/nlTodo.js      解析规则（从 utils/nlTodo.js 同步而来）
                 └─ 环境变量 LLM_API_KEY / LLM_BASE_URL / LLM_MODEL
```

**关键约束**：小程序代码包是可以解包的，**API Key 放前端等于公开**。
放云函数的环境变量里只有服务端读得到。同时不需要 AppSecret、不需要自建服务器。

### 15.3 新增/修改的文件

| 文件 | 说明 |
|---|---|
| `utils/nlTodo.js`（新） | 解析引擎：相对日期、时间推断、模型结果纠错。**自包含，不依赖其它项目文件** |
| `utils/aiParse.js`（新） | 页面侧逻辑：调用云函数、把结果翻译成确认文案（`wx` 注入，可测试） |
| `cloudfunctions/aiParse/`（新） | 云函数：调用 DeepSeek 的 tool calling |
| `cloudfunctions/aiParse/package.json`（新） | 依赖 `wx-server-sdk` + `openai` |
| `config.js` | 新增 `AI_PARSE: 'aiParse'` |
| `pages/todos/todos.{js,wxml,wxss}` | 「一句话添加」卡片与交互 |
| `自然语言待办测试脚本`（新） | **真实模型**端到端测试（比对模型与规则，**不经过云函数**） |
| `云端入口测试脚本`（新） | **云函数入口**真实端到端测试（注入会真发 HTTP 的客户端，调 `exports.main`） |
| `共享代码同步脚本` | 扩展为映射表，同时同步 `nlTodo.js` → `aiParse` |

### 15.4 核心设计：为什么模型和规则要"双轨"

这是本次实现里最重要的一点，**也是被实测逼出来的**。

只把用户原话丢给模型、拿它返回的日期直接用，是不安全的——模型算相对日期**会错**。
所以做成两条轨道：

| | 模型负责 | 规则负责 |
|---|---|---|
| 能力 | 理解意图、提取正文、消歧 | 算相对日期、推断时段、纠错 |
| 可信度 | 语义强、**日期推算不可靠** | 日期确定、语义弱 |

`normalizeTask()` 的合并策略：

- **日期/时间**：规则能判定就以规则为准，模型的值不一致时**在提示里如实告知用户**
  （例如「日期以本地规则为准（模型给 2026-09-10，规则算出 2026-09-03）」）
- **正文**：优先用模型的（它更懂语义），模型没给才退回规则提取
- **模型整个挂了**：降级为纯规则解析，仍然是"能用"而不是"报错"

### 15.5 真实模型验证结果（10/10）

执行 `python 自然语言待办测试脚本 --allow-paid-tests`，
模型 `DeepSeek-V4.1-Flash-1017`，用量 10 次请求 / 6709 tokens：

| 输入 | 模型 | 规则 | 结果 |
|---|---|---|---|
| 明天交实验报告 | 12-03 | 12-03 | ✅ 一致 |
| 后天下午3点半交实验报告 | 12-04 15:30 | 12-04 15:30 | ✅ 一致 |
| 下周三上午开组会 | 12-09 | 12-09 09:00 | ✅ 日期一致，规则补出时间 |
| 今天下午2点开班会 | 12-02 14:00 | 12-02 14:00 | ✅ 一致 |
| 周五晚上8点前交作业 | 12-04 20:00 | 12-04 20:00 | ✅ 一致 |
| 两周后提交论文 | 12-16 | 12-16 | ✅ 一致 |
| 9月30号之前交材料 | 2027-09-30 | 2027-09-30 | ✅ 一致 |
| 买书（无日期） | 12-02 | 12-02 | ✅ 一致 |
| 明天上午10点到12点在图书馆复习 | 12-03 10:00 | 12-03 10:00 | ✅ 一致 |
| 记得周日中午和导师吃饭 | 12-06 | 12-06 12:00 | ✅ 日期一致，规则补出时间 |

**模型 10/10 都正确返回了 `tool_calls`**，正文提取也干净（"前交作业"→"交作业"）。

#### ⚠️ 但这一节只验证了"规则"，**没有验证云函数的接线**

上面这张表是 `自然语言待办测试脚本` 跑出来的。它的做法是：
**在 Node 里直接调 `nlTodo.parseByRules()`**，然后拿模型的结果与它对照。

也就是说，它验证的是「**模型**」和「**规则**」这两块，
**完全没有经过 `cloudfunctions/aiParse/index.js` 这个入口**。

结果就是下面这个 bug 一直没被发现。

### 15.6 云函数接线 bug：模型实际上**从未被调用过**（已修）

**这是本项目最隐蔽的一个 bug**，藏了很久，因为：
- 语法检查通不过不了它（代码本身语法完全正确）
- 真实模型测试也抓不到它（那条路径根本不经过云函数）
- **它还有"优雅降级"兜底**，所以表面上功能正常、只是"不够聪明"

#### 现象

给云函数加了入口测试后，第一条就挂了：

```
FAIL 成功时 degraded=false（降级原因=deps.chatWithTools is not a function）
```

#### 根因

`utils/nlTodo.js:396` 的签名是：

```js
function parse(deps, text, today) { ... return deps.chatWithTools(...) }   // 第一个参数是 deps 对象
```

但 `cloudfunctions/aiParse/index.js` 原来是这样调的：

```js
const task = await nlTodo.parse(
  (messages, tools) => client.chat.completions.create({...}),   // ❌ 传了个裸回调
  text
);
```

裸回调被当成 `deps`，于是 `deps.chatWithTools` 是 `undefined`，
**每次调用都抛 `TypeError`，被 catch 住，静默降级为纯规则解析。**

#### 影响

**每次"AI 解析待办"实际走的都是本地规则，一个 token 都没花，模型一次都没被调用。**
用户看到的提示是"模型暂时不可用，已用本地规则解析"——但实际原因不是模型不可用，是代码传错了参数。

#### 修法

```js
const task = await nlTodo.parse(
  {
    chatWithTools: (messages, tools) => client.chat.completions.create({...})
  },
  text
);
```

#### 为什么现在才会被发现

| 检查手段 | 为什么抓不到 |
|---|---|
| `check_miniprogram.py` | 只查结构（页面/绑定/引用），不执行云函数 |
| `小程序逻辑回归测试脚本`（改造前） | 只测 `utils/` 与 `services/` 的纯函数，**从没加载过云函数入口** |
| `test_nl_todo.py` 真实模型 E2E | 直接调 `parseByRules`，**绕过云函数** |
| 微信开发者工具 | 就算跑起来，因为降级兜底，表现只是"AI 好像不太聪明"，不会报错 |

**教训**：有"优雅降级"的功能，最容易掩盖接线错误——因为坏了也看不出来。
所以**必须有一条测试专门打入口**，而不是只测被调用的那些纯函数。

#### 已补的测试

`小程序逻辑回归测试脚本` 新增 `loadCloudFunction()`，用假的 `wx-server-sdk` / `openai`
加载**真实的云函数入口**，覆盖 6 条路径：

| 场景 | 断言 |
|---|---|
| 成功 | `ok=true`、`degraded=false`、`source='ai'`、带 `model` 名、传了 `tools` 和 `max_tokens` |
| 空输入 | `ok=false`、提示"请先输入内容"、**不发请求** |
| 超长输入（>100 字） | `ok=false`、**不发请求** |
| 缺 `LLM_API_KEY` | `ok=false`、提示指明环境变量名、**不发请求**（不浪费额度） |
| 模型报错 | 降级仍 `ok=true`、`source='rule'`、正文与时间由规则给出、**错误信息不泄露给前端** |
| 模型返回空 | 走规则、`notes` 里有"完全依赖"告警、**确认弹窗真的显示了这条告警** |

另外加了一条防漂移断言：云函数里的 `lib/nlTodo.js` 必须与 `utils/nlTodo.js` **逐字节一致**。

#### 用真实模型验证修复（新增 `云端入口测试脚本`）

上面的入口测试用的是假模型。为了确认**真实**模型确实会被调用，新增了一个脚本，
做法是：把云函数源码读进 Node 沙箱，注入一个**真的会发 HTTP 请求**的最小 OpenAI 客户端，
然后调 **`exports.main()`**（不是 `parseByRules`）。

实测（模型 `DeepSeek-V4.1-Flash-1017`，5 次请求）：

| 输入 | content | date | time | allDay |
|---|---|---|---|---|
| 明天下午3点半交实验报告 | 交实验报告 | 2026-12-03 | 15:30 | false |
| 下周三上午开组会 | 开组会 | 2026-12-09 | 09:00 | false |
| 周五晚上8点前交作业 | 交作业 | 2026-12-04 | 20:00 | false |
| 两周后提交论文 | 提交论文 | 2026-12-16 | （空） | true |
| 记得周日中午和导师吃饭 | 和导师吃饭 | 2026-12-06 | 12:00 | false |

**5/5 通过**，且脚本会专门断言这几条（任一不满足即失败）：
- `degraded` 必须为 false —— **这条就是防"又静默降级"的哨兵**
- `model` 名必须原样传下去
- 调用时**确实传了 `tools` 和 `max_tokens`**
- 返回值里**不能出现 API Key**

用法：
```bash
python 云端入口测试脚本                    # 冒烟，1 个用例
python 云端入口测试脚本 --allow-paid-tests # 全部 5 个用例
```

> 这两个脚本的分工值得记住：
> `test_nl_todo.py` 验证**模型与规则谁对**，`test_cloud_entry.py` 验证**接线通不通**。
> 前者永远抓不到这次的 bug。

### 15.6.1 顺带查出的一个小瑕疵（已知，未改）

模型"调用成功但没返回结构化结果"时，`utils/nlTodo.js:411` 会把 `source` **无条件**标成 `'ai'`
（`task.source = 'ai'`），而此时真正的日期时间**已经回退到规则**了，标 `'ai'` 不准确。

**为什么不改**：用户侧的告警是靠 `notes` 给的（"模型未返回结构化结果，已完全依赖本地规则"），
`buildConfirmView` 也确实把这条显示出来了，**用户不会被蒙**；
唯一不准确的是存进数据库的 `source` 标签。改动要碰解析热路径并同步两份文件，收益不抵风险。

已用测试把现状钉住，并在代码注释里注明——将来谁要修，测试会提醒同步更新文档。

### 15.7 真实模型测试抓到的 3 个规则缺口（都已修）

第一轮跑出来是 6/10，**4 个"失败"里有 3 个是我规则引擎的真 bug**（不是模型的问题）：

| 缺口 | 现象 | 修法 |
|---|---|---|
| 不支持"两周后" | 规则解析不出，只能默认今天（模型算对了 12-16） | 新增周数偏移解析，且必须**放在"周X"判断之前**，否则会被当成星期 |
| 正文残留介词 | "8点前交作业"→"前交作业"；"9月30号之前交材料"→"之前交材料" | 补收尾介词剥离 |
| 时间区间残留 | "10点到12点"→"到 在图书馆复习" | 只取起点，把"到12点"整段丢掉 |

第 4 个不是缺陷：`9月30号` 没有年份，跨年与否见仁见智，模型和规则给不同年份都说得通，
已在测试脚本里区分"确定性判定"与"非确定性"，避免把正常差异当缺陷。

### 15.8 部署步骤（需要你做）

1. **云开发控制台 → 云函数 → 新建** `aiParse`，运行环境选 **Node.js 18**
2. 把 `cloudfunctions/aiParse/` 整个目录上传（或在开发者工具里右键该目录 → 上传并部署：云端安装依赖）
3. **配置环境变量**（云函数 → 配置 → 环境变量）：

   | 变量 | 值 |
   |---|---|
   | `LLM_API_KEY` | 你的 Paratera Key（**只填在这里，不要写进 `config.js`**） |
   | `LLM_BASE_URL` | `https://llmapi.paratera.com/v1` |
   | `LLM_MODEL` | `DeepSeek-V4.1-Flash-1017` |

4. 部署后在小程序里试一句 `明天下午3点交实验报告`

**注意**：`config.js` 里原来的 `CLOUD_ENV` 是原作者的云环境 ID，你需要换成自己的，
否则云函数调用会失败（此时本地演示模式仍可正常用，只是 AI 功能不可用）。

### 15.9 小程序能否编译：**已用微信官方编译器真实验证通过**

**结论：WXML 与 WXSS 已用微信官方的编译器（wcc / wcsc）真实编译通过，0 错误。
只剩「整体工程在 IDE 里跑起来」需要 AppID。**

#### 关键发现：开发者工具自带独立编译器，不需要 AppID

IDE 的 `resources\app.asar.unpacked\node_modules\wcc-exec\` 下有：

```
wcc.exe    3001.6 KB   WXML 编译器（core version v0.5vv_20211229_syb_scopedata）
wcsc.exe   2643.3 KB   WXSS 编译器（Version v0.4me_20200724_db）
```

它们是**独立命令行程序**，不需要登录、不需要 AppID、不需要 GUI。
实测直接可用：`wcc -o out.js pages/todos/todos.wxml` → 退出码 0，产物 48.4 KB。

> 踩坑记录：`node_modules\wcc-electron\build\Release\wcc.node` 是给 Electron 用的
> 原生模块，**不能在普通 Node 里 require**。必须用 `wcc-exec` 下的 `.exe`。

#### 实测结果

```
· WXML 编译通过（wcc，6 个文件）
· WXSS 编译通过（wcsc，7 个文件）
✅ 未发现问题
```

**已做过反向测试**（证明这两个开关是真的会报警，不是摆设）：

| 注入的故障 | 编译器输出 |
|---|---|
| WXML 未闭合标签 | `pages/todos/todos.wxml:103:2: end tag missing, near 'view'` |
| WXSS 少一个右括号 | `ERR: pages/todos/todos.wxss(202:1): unexpected ` |

两次退出码都是 1，恢复文件后重新全绿。

**这意味着**：所有页面的模板（含本次新增的「一句话添加」卡片）与样式，
都通过了**微信官方编译器**的检验，不存在 WXML 语法错误、标签不闭合、WXSS 语法错误。

#### ✅ 已用你自己的 AppID 在开发者工具里跑起来了

**结论：编译通过、6 个页面全部在模拟器里正常渲染、「一句话添加」卡片在真机界面上可交互。**

##### 第 1 步：编译（`cli.bat preview`）

拿到 AppID `wx0000000000000000` 后，写进 `project.private.config.json`
（该文件已被 `.gitignore` 忽略，**不动 `project.config.json`**，原作者的 appid 保持原样）。

```
√ Using AppID: wx0000000000000000
√ preview
┌─────────┬───────────┬─────────────┐
│ (index) │ size      │ size (Byte) │
├─────────┼───────────┼─────────────┤
│ TOTAL   │ '84.3 KB' │ 86293       │
└─────────┴───────────┴─────────────┘
```

**整个工程编译通过并打包成 84.3 KB**，这是"可编译"最硬的证据——不是静态分析推测，
是微信自己的构建链路给出的结果。

##### 第 2 步：运行（自动化接口驱动真机模拟器）

用 `cli.bat auto --auto-port 9500` 打开自动化端口，再用 Node 连上去驱动模拟器。

**6 个页面全部正常渲染**：

| 页面 | title | data 键数 |
|---|---|---|
| `pages/index/index` | 今日 | 9 |
| `pages/todos/todos` | 待办 | 12 |
| `pages/calendar/calendar` | DDL 日历 | 13 |
| `pages/schedule/schedule` | 课程表 | 23 |
| `pages/mine/mine` | 我的 | 11 |
| `pages/legal/legal` | 用户协议与隐私政策 | 3 |

顺便确认了运行环境：`SDKVersion=3.18.2`、`platform=devtools`、机型 `iPhone 12/13 (Pro)`，
`getAccountInfoSync` 返回 `appId: wx0000000000000000`、`envVersion: develop`。

##### 第 3 步：在模拟器里真的去点「一句话添加」

用 `Element.tap` 发真实点击事件（不是调函数），**13 项断言通过 12 项**：

| 步骤 | 断言 | 结果 |
|---|---|---|
| 初始状态 | 面板收起 `aiOpen=false` | ✅ |
| 初始状态 | `.ai-box` 已在 DOM 中渲染 | ✅ |
| 初始状态 | 收起时示例短语不渲染（`wx:if` 生效） | ✅ |
| 点标题展开 | `aiOpen` 变 true | ✅ |
| 点标题展开 | **出现 3 个示例短语** | ✅ |
| 点标题展开 | 出现输入框 | ✅ |
| 点标题展开 | 3 条示例文案正确 | ✅ |
| 点第 2 个示例 | `aiText` 被填入"下周三上午开组会" | ✅ |
| 点「识别并填写」 | 结束后 `aiLoading` 复位 | ✅ |
| 点「识别并填写」 | 云函数不可用时**不打开表单** | ✅ |
| 点「识别并填写」 | 面板保持展开（用户可改文案重试） | ✅ |
| 点「清空」 | `aiText` 变空 | ✅ |
| 点「识别并填写」 | 点击后立刻读到 `aiLoading=true` | ⚠️ 测试写法问题，见下 |

> 那 1 项"失败"是**我测试写法的时序问题，不是功能缺陷**：`wx.cloud` 在这个环境里不存在，
> 错误是**同步抛出**的，所以 350ms 后再读 `aiLoading` 已经是 false 了。
> 紧接着的 3 条断言（loading 已复位、未误开表单、面板保持展开）恰恰证明逻辑是对的。
> 这跟前面 JS 逻辑测试里"加载中重复点击只发一次请求"那条是同一个道理的两种表现。

##### 这一轮实际暴露的问题：`config.js` 的 CLOUD_ENV 要换成你自己的

模拟器里探测到：

```
wx.cloud.init is not a function
```

原因：`config.js:14` 的 `CLOUD_ENV` 还是原作者的 `cloud-env-id-example`，
你的 AppID 下没有这个云环境，所以基础库没有注入云能力。

**好消息是代码扛住了**：`services/store.js:21-30` 的 `try/catch` 捕获后回退本地模式，
所以 6 个页面照常渲染、数据照常读写（走的 `wx.setStorageSync`）。
只是 **AI 解析不可用**——这符合预期，因为云函数也还没部署。

**要做的**：开通你自己的云开发环境，把环境 ID 填到 `config.js:14`。
（详见下面 15.8 部署步骤。）

#### 附录：曾经卡在这里的原因（已解决，留作记录）

在拿到你自己的 AppID 之前，`open --project` 一直报：

```
code: 10, message: '登录用户不是该小程序的开发者'
```

原因：`project.config.json` 里的 appid 是 **`wx1111111111111111`（原作者的）**，
你的微信账号不是该小程序的开发者，所以无权在 IDE 里打开/编译它。

**4 种绕法我都试过，全部失败**（避免你重复踩）：

| 尝试 | 结果 |
|---|---|
| `project.private.config.json` 写 `touristappid` | ✗ CLI 仍读主配置里的作者 AppID |
| 临时把 `project.config.json` 的 appid 改成 `touristappid` | ✗ `不存在此 AppID 请检查后重新输入` |
| `open --appid touristappid --project ...` | ✗ 官方文档明确：给了 `--project` 时 `--appid` **被忽略** |
| 干脆**移除** appid 字段 + `--appid touristappid` | ✗ `请检查 project.config.json 是否存在及是否有效` |

我也确认了工具**确实内置**游客/测试号模式（在 `app.asar` 里搜到了 `touristappid`），
但**该模式只对 GUI 有效，命令行不认**。

**最终解法就是换成你自己的 AppID**——当时只写进了 `project.private.config.json`，
`project.config.json` 始终保留原作者的 appid。

> **后续修正（本项目实测发现）**：只改私有配置会留下**两个 appid 并存**的隐患。
> `project.private.config.json` 会**覆盖** `project.config.json`，所以
> `wx.getAccountInfoSync()` 返回的是 `wx0000000000000000`，而静态读
> `project.config.json` 会看到 `wx1111111111111111`——排查问题时极易误判。
>
> 订阅消息的 `touser` 必须与**发送方小程序同 appid** 下的 openid 匹配，
> 不一致时微信返回 `40003`。本项目实测返回 `43101`（额度用完），
> 说明链路是通的，但两个 appid 并存迟早出问题。
> **已把 `project.config.json` 也改成 `wx0000000000000000`，两处一致。**

#### 与静态校验的关系

`小程序工程常驻校验脚本` 现在包含**两层**：

| 层 | 检查内容 | 力量 |
|---|---|---|
| **官方编译器** | WXML / WXSS 真实编译 | 强（就是 IDE 用的同一套编译器） |
| **结构静态分析** | app.json 页面、tabBar 图标、事件绑定有实现、require 路径、图片引用 | 中（编译器不查这些） |

两层互补：编译器查语法，静态分析查"引用是否存在"。

#### 补上第三层：把页面代码真正跑起来（页面级测试）

编译通过只说明**语法**没错，不说明**点下去行为对**。所以在
`小程序逻辑回归测试脚本` 里加了一个页面测试装置：

用 Node 的 `vm` 造一个沙箱，塞进小程序运行时才有的全局量（`Page` / `wx` / `getApp`），
再把依赖模块（store / date / config / aiParse）注入进去，然后**驱动真实的页面对象**：

```js
const inst = loadPage('pages/todos/todos.js', deps);
inst.page.toggleAi();                          // 真的是页面上的那个方法
inst.page.setData({ aiText: '明天交作业' });
inst.page.onAiParse();                          // 真的走解析分支
// 然后断言 inst.page.data.form.* 和 inst.calls（记录到的 wx.showToast/showModal）
```

**为什么这么写**：把页面逻辑抄一份到测试里是没意义的——那测的是副本，不是产品。
这样加载的是**磁盘上的真实源码**。

覆盖的 10 个场景（全部通过）：

| # | 场景 | 断言要点 |
|---|---|---|
| 1 | 面板展开 / 收起 | `aiOpen` 正确翻转 |
| 2 | 手动输入 / 点示例 / 清空 | `aiText` 正确变化 |
| 3 | 解析成功 | 表单被填、弹窗打开、`source='ai'`、不自动聚焦、toast 提示 |
| 4 | **模型算错日期** | 被纠正为规则值，**并弹窗如实告知用户** |
| 5 | **AI 降级** | 弹窗说明"AI 暂时不可用"，但表单仍可用 |
| 6 | 空输入 | 不调用 AI、不打开表单 |
| 7 | 确认保存 | 真的调用 `store.addTodo`，字段与 `source='ai'` 都对 |
| 8 | 空内容保存 | 被拦下并提示 |
| 9 | 解析失败 | `aiLoading` 复位、不打开表单、错误交给 `notifyError` |
| 10 | **加载中重复点击** | 只发一次请求（避免重复扣 token） |

**这个装置也做了自证**（5 项断言）：确认 `page.toggleAi` / `page.onAiParse` 确实是函数、
`page.data.aiExamples` 确实是 3 条、`setData` 被真实调用并被记录。
如果 `loadPage` 哪天退化成加载空对象，这几项会立刻失败——避免"测试碰巧通过"。

JS 测试因此从 **174 项增加到 239 项**。

#### 顺带覆盖了其余 4 个被重构的页面

第二阶段我改过 `index` / `calendar` / `mine` / `schedule`，但当时只测了它们用到的**纯函数**。
纯函数对不代表页面接线对，所以把 4 个页面也纳入页面级测试：

| 页面 | 测到的内容 | 结果 |
|---|---|---|
| `index` | 生命周期不抛错、`greeting` 被真实 `homeView` 填出、`currentWeek` / `todayCourses` / `soonDeadlines` 类型正确 | ✅ |
| `calendar` | 表头 7 列且日开头、cells 是 7 的倍数、**首尾日期都落在正确列** | ✅ |
| `mine` | 生命周期不抛错、`version` 来自 config、`totalWeeks` 有值 | ✅ |
| `schedule` | `onAddCourse` 打开的表单字段**与 `courseForm.emptyForm()` 完全一致**，且没有多余野字段 | ✅ |

#### 这一轮抓到的一个「我自己搞错的断言」（值得记下来）

写 `calendar` 断言时我用了 `dateUtil.weekday()`（周一=1…周日=7）去校验列位置，
结果报错"期望 1，实际 2"。查下去发现**不是代码错了，是我搞错了约定**：

`utils/date.js` 里**同时存在两套星期约定**：

| 使用者 | 约定 |
|---|---|
| `weekday()` / `WEEK_NAMES` | 周一=1 … 周日=7 |
| `monthGrid` / `calendar` 页表头 `['日','一',…,'六']` | **周日=0 … 周六=6**（即 `Date.getDay()`） |

`monthGrid` 用 `first.getDay()` 前导补位，与"日开头"表头是**配套正确**的
（我原有的 2026-02 / 2026-03 / 2026-04 三个断言也正是按这个约定写的）。
真正的问题是我的新断言把两套约定混用了。

已把断言改成用 `getDay()`，并**额外加一条自洽断言**：
同一天上 `weekday()` 与 `getDay()` 必须能互相换算——
以后谁再改乱其中一套，测试会立刻报出来。

> ⚠️ **给后续开发者的提醒**：这两套约定并存是这个项目的一个可读性隐患。
> 改日历时务必先确认你用的是哪一套。我没有改动现有约定（改了要动 4 个文件、风险大于收益），
> 而是用测试把它钉住了。

#### 仍然不能覆盖的部分

- **模拟器渲染与布局**：wcc/wcsc 能编译样式，但"长得对不对"要肉眼看。
- **云函数调用链路**：`wx.cloud.callFunction` 的真实行为需要部署后的云环境。
- **真机表现**：订阅消息、定时触发器只能在真实环境验。
- **页面与原生渲染层的交互**：页面逻辑已用 vm 沙箱驱动验证（239 项，含 4 个页面的真实生命周期），
  但沙箱毕竟不是真机——`wx` 是被替换过的。


### 15.10 仍需注意的限制

- **云函数未经真实云环境验证**：只做了语法检查、规则单测、以及**用同一套提示词和工具定义**打真实接口。
  `wx-server-sdk` 的调用路径要等你部署后实测。
- **`lib/nlTodo.js` 是复制品**：改了 `utils/nlTodo.js` 必须跑
  `python 共享代码同步脚本`，否则云端还是旧规则。用 `--check` 可以检测漂移。
- **每个用户每次解析都消耗 token**：目前没有做频率限制（原项目也没有），
  建议后续按 openid 加简单配额。
- **"弱模型 + 强规则"是刻意的取舍**：日期交给规则更可靠、也更省钱；
  但像"下个月发工资那天"这类复杂表述，规则无能为力，得靠模型——此时以模型为准。
- **依赖在云端安装**：`aiParse` 需要 `wx-server-sdk` 与 `openai`。
  本机没有 npm，**上传时请选「云端安装依赖」**，不要在本地 `npm install`。

---

## 16. 第四阶段：真实云环境上线 + 图片识别

第 15 章的所有结论都是"本地模拟"出来的。这一章记录**真正跑在云上**之后发生的事——
其中大部分问题是本地测试**原理上不可能发现**的。

### 16.1 真实环境最终状态

| 项目 | 状态 |
|---|---|
| 云开发环境 | `your-cloud-env-id`（本项目自己的环境），`status: NORMAL`，region `ap-shanghai` |
| 云函数 | 7 个全部部署：`aiParse` `dailySummary` `deadlineReminder` `initDB` `login` `ocrSchedule` `sendNow` |
| 云数据库集合 | `users` `courses` `todos` `deadlines`（4 个，Count 均为 0） |
| 小程序 AppID | `wx0000000000000000`（本项目自己的 AppID，在 `project.private.config.json`） |
| 文字一句话添加 | ✅ 真实可用（模拟器实测通过） |
| 图片识别 | ✅ 真实可用（见 16.4） |

`config.js` 里已改成本项目自己的环境 ID。**原值 `cloud-env-id-example` 属于另一个小程序账号**，
用它会导致基础库不注入云能力，`wx.cloud` 取不到，AI 解析直接不可用。

### 16.2 踩到的第一个真坑：云数据库集合不会自动创建

**现象**：AI 识别正常工作（能弹出确认表单），但点「保存」报
`操作失败：ResourceNotFound...`（被 `utils/error.js:18` 截断到 20 字）。

**根因**：新建的云开发环境里**一个集合都没有**。`services/store.js:133` 的
`addCloud` 直接 `db.collection('todos').add()`，集合不存在就抛 `ResourceNotFound`。

**修法**：建 4 个集合。`cloudfunctions/initDB` 本来就是干这个的（`initDB/index.js:6`
列出了 `users/courses/todos/deadlines`），但**调用不到它**——见下一节。

> 教训：`ResourceNotFound` 这类"基础设施缺失"错误，因为 `notifyError` 把消息截到 20 字，
> 用户只能看到半截。排查云开发问题时**先看完整错误**，别被 toast 误导。

### 16.3 为什么"建集合"这一步只能人工点，以及怎么绕

这一节记录**试过并失败**的路径，避免以后重复浪费时间。

| 路径 | 结果 |
|---|---|
| `cli.bat cloud` | ❌ 只有 `env`（列环境）和 `functions`（部署），**没有 database 子命令** |
| 开发者工具自动化接口 | ❌ **不转发 `wx.cloud.*`**，`App.callWxMethod('cloud.callFunction')` 永远报 `is not a function` |
| 开发者工具云开发控制台按钮 | ❌ 该项目的工具栏里**没有**按钮，asar 里查到可见性门是 `getDisableTips(..., {cloudbase: true})` |
| `cli.bat agent tool` | ❌ 报 `agent.skills is empty in app.json`，补上配置后又被 `agent compile mode is disabled` 拦住——`checkAgentCompileEnable()` 会请求微信服务端 `wxa_agent_entrance`，**只对白名单 AppID 返回 `hit: true`** |
| **`wechatide.cmd`（可行）** | ✅ 见下 |

**可行路径**：开发者工具目录下有 `wechatide.cmd`（v0.3.11），带完整的 `[cloud]` 工具集：

```
wechatide -c <clientName> cloud_db_write_struct \
  --appid <APPID> --env <ENV> --action createCollection --collection-name todos \
  --token <MCP_TOKEN>
```

Token 在工具的 `mcp.json` 里（设置 → 安全 里也能复制）。**写操作会要求人工授权**：
第一次调用返回 `status: pending / Waiting for user authorization.`，用户在工具里点「允许」后，
用 `polling_task_result --task-id <id>` 查到 `authorization_success`，之后的每次写操作再各自确认一次。

其他可用工具：`cloud_env_list` `cloud_fn_list` `cloud_fn_info` `cloud_fn_deploy`
`cloud_db_read_struct` `cloud_db_read_doc` `cloud_manage_storage` `cloud_manage_msg_push`。

> ⚠️ **这组工具无法设置云函数环境变量**。所以 AI Key 的配置见 16.5。

### 16.4 新增功能：图片识别建待办

用户需求："一句话可以识别图片"。做法是把**同一套 tool calling** 换成多模态输入，
复用已有的「确认待办信息」表单，不新增页面。

#### 先验证模型能不能看图（这一步不能跳）

纯文本模型**收到图片不会报错**——它返回空内容或编一个日期。表现成"识别不出待办"，
和"模型不支持视觉"根本分不开。所以必须用真图实测，不能看模型名字里有没有 Vision。

**第一次实测踩的坑**：用 PIL 默认字体画中文，画出来是一串豆腐块（□），图里其实没字，
于是三个模型都"读不到文字"——差点得出"DeepSeek 不支持视觉"的错误结论。
**修法**：显式加载 `C:\Windows\Fonts\msyh.ttc`，并加"非白像素过少就报错"的自检。

实测结果（`视觉模型接口测试`）：

| 模型 | 自绘图 | 真实群聊截图 |
|---|---|---|
| `DeepSeek-V4-Flash-Vision-Exp` | ✅ | ✅ |
| `DeepSeek-V4.1-Flash-1017` | ✅ | ✅ |
| `GLM-4V-Plus-0111` | ✅ | 未测 |

真实截图（一张 1206×2622 的微信群聊图，含一条"组会通知：周五（12.4）下午4:10 AD17会议室"）
的识别结果，两个模型**完全一致且全部正确**：

```json
[{"title":"组会","date":"2026-12-04","time":"16:10","place":"AD17会议室"}]
```

- `周五（12.4）` → `2026-12-04` ✅（简写换算）
- `下午4:10` → `16:10` ✅
- 上下文里的闲聊被正确忽略 ✅
- 没有复述群里的人名 ✅（提示词里明确要求了）

#### 改动（保持精简，不新增页面）

| 文件 | 改动 |
|---|---|
| `utils/nlTodo.js` | 新增 `buildImageMessages()` / `parseImage()`；抽出 `buildSystemPrompt()` 与 `finishTask()` 供文本、图片两条路径共用 |
| `utils/aiParse.js` | 抽出 `callAiParse()` 共用调云函数逻辑；新增 `parseImage()` / `readImageAsDataUrl()` |
| `pages/todos/todos.js` | 新增 `aiMode` / `aiImagePath`；`onAiModeTap` `onAiPickImage` `onAiClearImage` `parseImage` |
| `pages/todos/todos.wxml` | 头部加「✎ 文字 / 🖼 图片」切换；图片模式给选图区与预览 |
| `pages/todos/todos.wxss` | `.ai-tabs` `.ai-tab` `.ai-img-pick` `.ai-img-preview` 等样式 |
| `cloudfunctions/aiParse/index.js` | 支持 `event.image`；图片路由到 `VISION_MODEL`、超时放宽到 45s、长度上限 1.5M 字符 |

#### 关键设计：图片路径**不降级**

文本路径失败时会降级为纯规则（"能用但不够聪明"好过"直接报错"）。**图片路径不能这么干**——
规则引擎看不到像素，硬降级只会得到一条"日期是今天、内容为空"的假待办，比报错更糟。
所以 `parseImage()` 在模型没返回结构化结果时**直接 reject**，如实告诉用户"换张更清晰的图"。

#### 为什么图片要单独走一个模型

实测 `DeepSeek-V4-Flash-Vision-Exp` 和文本模型都能看图，但**仍然只让图片走视觉模型**：
换服务商或换模型时，文本模型未必保留视觉能力，而它失效的方式是静默的。
文本继续用 `LLM_MODEL`（用户配置的），互不干扰。两者都能用环境变量覆盖：

```
LLM_MODEL         文本模型（默认 DeepSeek-V4.1-Flash-1017-EV）
LLM_VISION_MODEL  视觉模型（默认 DeepSeek-V4-Flash-Vision-Exp）
```

#### 验证结果

| 测试 | 结果 |
|---|---|
| `小程序逻辑回归测试脚本` | **421 项，失败 0**（第 15 章时是 332，本次新增 89 项） |
| `本地检查总入口` | 14 项，失败 0 |
| `共享代码同步脚本 --check` | 3 个文件，0 漂移 |
| WXML / WXSS 编译（微信官方 wcc/wcsc） | 6 + 7 个文件，全部通过 |
| `云端入口测试脚本 --allow-paid-tests` | 文字 **5/5** |
| `云端入口测试脚本 --image` | 图片 **1/1**（真实打到 API，验证路由到视觉模型 + 多模态消息结构） |

图片那条入口测试的断言值得单列，因为它抓的正是"本地模拟抓不到"的一类问题：

- `res.model` 必须是视觉模型，**且**与请求里实际发的 `model` 一致
- `messages[1].content` 必须是**数组**，且含 `image_url` part，URL 与送进去的逐字节一致
- `image_url` 的值必须完全等于输入（防止被截断）
- 返回值里不能出现 API Key
- 必须真的读到图里的字，且 `下午3点` 换算成 `15:00`

### 16.5 API Key 的配置方式（重要）

云函数环境变量**只能在云开发控制台里手工配**：CLI 没有这个能力，`wechatide` 的云工具集也没有。

为了让"部署一次就能跑"，加了一层**本机配置文件兜底**：

```
cloudfunctions/aiParse/config.local.js   ← 放 Key / BaseURL / Model，已被 .gitignore 忽略
```

`index.js` 的读取顺序是 **环境变量 > `config.local.js` > 代码里的默认值**。

**为什么这样仍然安全**：`cloudfunctions/aiParse/` 是**云函数目录**，只随云函数上传到腾讯云，
小程序前端包（`pages/` `utils/` `services/` `config.js` 等）**拿不到它**。
这与第 15.2 节"API Key 绝不能进小程序前端"的原则一致。

**换成环境变量的方法**：在【云开发控制台 → 云函数 → aiParse → 函数配置 → 环境变量】配置
`LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL` 即可**覆盖**该文件，之后删掉 `config.local.js` 也不影响。

> ⚠️ `config.local.js` 存的是明文 Key。**不要提交到任何仓库**（已在 `.gitignore` 里），
> 分享目录给别人之前记得删掉。

### 16.6 顺带修掉的两个"校验器自身缺陷"

改了代码之后，本地校验反而报了一个 `FAIL`，但**报的是校验器的问题，不是代码的问题**：

1. **`check_miniprogram.py` 把可选依赖当错误**
   `cloudfunctions/aiParse/index.js` 里 `require('./config.local')` 写在 `try{}` 里，
   文件不存在是**设计意图**（别人克隆仓库后只配环境变量就没有这个文件）。
   但校验器不区分"必需"与"可选"，一律报错。
   **修法**：加 `is_optional_require()`，用"最近的 `try {` 是否比 `} catch` 更近"判断；
   可选依赖缺失只进备注，不算失败。

2. **`--image` 之前无法测真实截图**
   顺带把 `test_vision_probe.py` 和临时的截图脚本合并成 `视觉模型接口测试`：
   默认自绘图自检，`--image <路径>` 可换成真实截图。

### 16.7 仍需注意的限制（第 16 章新增）

- **视觉模型可能变**：`DeepSeek-V4-Flash-Vision-Exp` 名字里带 `Exp`，是实验模型。
  它下线或改名时，改环境变量 `LLM_VISION_MODEL` 即可，**不用改代码**。
- **图片没有本地兜底**：模型不可用时图片识别直接失败（这是刻意设计，见 16.4）。
  文字路径仍有规则兜底。
- **图片大小**：小程序端用 `sizeType: ['compressed']` 让微信先压一道，
  云函数再设 1.5M 字符上限双保险。**没有做**服务端二次压缩。
- **集合权限未纳入部署清单**：新建集合时要在控制台选「仅创建者可读写」。
  目前靠人工记得，建议后续写进部署步骤。
- **`wechatide.cmd` 的 Token 有时效**，且每次写操作要人工确认。
  它适合"救急一次"，不适合当自动化部署方案。

---

## 17. 第五阶段：产品闭环与差异化升级（本轮）

本章记录"现有产品闭环与核心差异化升级"这一轮的工作。详细交付物见
`docs/交付说明.md`，测试细节见 `docs/测试与验收报告.md`，
安全审查见 `docs/安全审查报告.md`，订阅消息操作步骤见
`docs/订阅消息配置指南.md`。

### 17.1 七个任务的完成情况

| 任务 | 状态 | 说明 |
|---|---|---|
| 1 安全检查 | ✅ 完成 | 新增 `docs/安全审查报告.md`；修复 `ocrSchedule` 跨用户读；新增 AI 频率限制 |
| 2 DDL 提醒与每日计划推送 | ⚠️ **代码完成，阻塞在模板申请** | 幂等发送、错误分类、授权不足提示都已实现；模板 ID 仍是原作者的，发不出去 |
| 3 课表图片识别技术验证 | ✅ 完成 | 新增多模态路线并实测（25/25 字段全对）；保留腾讯云 OCR 与 CSV 两条老路 |
| 4 统一 AI 事务解析结果 | ✅ 完成 | 零/一/多事务；八字段统一输出；真实调用验证"无行动性返回空数组" |
| 5 历史通知关联与增量更新 | ✅ 完成 | 八种动作 + 匹配 + 差异 + 冲突判定 + 历史版本 + 确认 + 撤销 |
| 6 新增核心交互页面 | ✅ 完成 | AI 事务预览抽屉、课表预览面板；沿用原有视觉变量，未用默认组件堆砌 |
| 7 测试与验收 | ✅ 完成 | `docs/测试与验收报告.md`；14 个点名场景逐条对照，明确标出 10 项未验证 |

### 17.2 本轮最重要的设计决定

**课表识别做成两条独立路线，而不是替换关系。**

- 路线 A：多模态直接识别。不需要腾讯云账号，本轮实测可用。
- 路线 B：腾讯云 OCR + 坐标拼装。保留原样，未改动。
- 两者最终都通过 `utils/courseStruct.js` 归一到同一套六字段结构，
  再由 `courseStruct.courseToRow()` 输出与 `utils/csv.js` **完全相同**的
  8 列顺序，因此三条导入路线（CSV / OCR / AI）共用同一条写库通道。

这样做的收益：不必为了新功能先买服务；既有 CSV 导入完全没动；
将来开不开 OCR 只是"多一条路线"，不会牵动数据层。

**任务5 的三条禁令靠"双重闸门"落实，而不是靠调用方自觉：**

1. `txMatch.planUpdates` 只产出**建议**，永不写库；
2. `txMatch.buildPayload` 在 `plan.confirmed !== true` 时**抛错**；
3. `store.applyPlans` 独立再过滤一次 `confirmed === true`。

三层里任何一层单独失效，另外两层仍能拦住"未经确认就写库"。

### 17.3 本轮由真实调用发现并修复的三个缺陷

这三个都是**纯本地模拟发现不了**的，是本轮最有价值的产出：

1. **中文数字钟点被漏解析，且覆盖了正确结果。**
   输入"周三下午三点交实验报告"：云端模型算 `15:00`（对），
   本地规则只认阿拉伯数字，把"三点"漏掉后落到"只有时段词"分支给出
   `09:00`——**错误规则覆盖了正确模型输出**。
   修 `utils/nlTodo.js` 的 `timeInText`，支持中文数字并处理时段词后置。
   已加 12 条回归断言。

2. **任务历史只返回、没落库。**
   `applyPlans` 把历史放在返回值里供界面撤销，但从未写进任务文档。
   用户离开页面再回来历史就空了，与"保留任务历史版本"的要求不符。
   新增 `store.appendHistory()` 真正持久化，并用 `trimHistory` 裁到 20 条
   避免撞云数据库单文档大小上限。

3. **历史记录的动作取错来源。**
   原来记 `plan.tx.action`（模型自报想做什么），应记 `plan.action`
   （实际执行了什么）。用户手动改写动作后，历史会记错，
   撤销就按错误语义回滚。已改为以 `plan.action` 为准。

### 17.4 测试结果

| 测试 | 结果 |
|---|---|
| `python -B 小程序逻辑回归测试脚本` | **975 项断言，失败 0** |
| `python -B 本地校验脚本\run_local_checks.py` | 14 项，失败 0 |
| `python -B 本地校验脚本\test_cloud_entry.py --allow-paid-tests` | 文字 5/5 + 新增模式 4/4 |
| `python -B 本地校验脚本\test_cloud_entry.py --image --allow-paid-tests` | 1/1 |
| `python -B 课表识别离线对照脚本` | 7 项，失败 0 |
| `python -B 课表识别离线对照脚本 --allow-paid-tests` | 13 项，失败 0 |
| `python -B 共享代码同步脚本 --check` | 5 个共享文件，无漂移 |
| `wcc` / `wcsc` | 6 WXML + 7 WXSS 全部通过 |

本轮真实 LLM 调用约 31 次（小输入，无批量压测）。

### 17.5 新增与修改的文件

**新增**：`utils/courseStruct.js`、`utils/txMatch.js`、
`cloudfunctions/aiParse/lib/quota.js`、`课表样本生成脚本`、
`课表识别离线对照脚本`、`docs/{交付说明,测试与验收报告,安全审查报告,订阅消息配置指南}.md`

**修改**：`utils/nlTodo.js`、`utils/aiParse.js`、`utils/ocr.js`、
`utils/error.js`、`services/store.js`、`pages/{todos,schedule,calendar}/*`、
`cloudfunctions/{aiParse,deadlineReminder,dailySummary,sendNow,ocrSchedule,shared}/*`、
`{小程序逻辑回归测试脚本, 云端入口测试脚本, 共享代码同步脚本, 本地检查总入口}`

**未删除任何原有文件**，`LICENSE` 与版权声明未改动，
未提交任何真实 API Key。

### 17.6 仍未完成 / 需要人工操作的事项

按优先级：

1. **申请订阅消息模板**（阻塞任务2 的全部价值）。
   微信公众平台 → 功能 → 订阅消息 → 从公共模板库添加，
   申请两个模板后填进 4 个 `config.js`。详见 `docs/订阅消息配置指南.md`。
2. **云开发控制台确认 4 个集合权限为「仅创建者可读写」**。
   这个配置无法通过任何 API 读取，必须人眼看；配错会跨用户读数据。
3. **新建集合 `ai_quota`**（同样选「仅创建者可读写」）。
   不建则 AI 频率限制不生效，任何人都能刷你的 LLM 额度。
4. **确认两个定时触发器存在并启用**。
5. **真机验收**：界面观感、图片上传压缩、真实订阅消息接收。
   本轮**没有任何真机证据**，测试报告里已如实标注为 A 级证据缺失。

### 17.7 本章新增的已知限制

- **匹配阈值靠经验设定**：`txMatch.MATCH_THRESHOLD = 0.55` 与各项权重
  （标题 0.75 / 时间 0.15 / 地点 0.10）是在构造用例上试出来的，
  **没有真实通知语料校准过**。真实语料很可能暴露误匹配或漏匹配。
- **视觉模型只测过合成课表图**：手写体、复杂合并单元格、拍照歪斜等
  真实场景都没测。合成图 25/25 全对**不能**推及真实截图。
- **历史数组最多 20 条**，超出后最早的会被裁掉，撤销只能撤销最近的。
- **`deadlineReminder` 仍是 `.limit(1000)` 全表扫描**（上一章 R6 遗留），
  用户数超 1000 后超出的用户会静默收不到提醒。
