# AI 日程提醒（微信小程序）

把校园里散落的通知变成可执行的日程：课程表、每日待办、DDL 截止提醒、每日计划摘要。
数据用微信云开发存储，提醒通过微信订阅消息推送。

核心能力是**自然语言与截图到结构化日程的转换**：输入一句「周三下午三点交实验报告」，
或丢一张课表截图 / 群聊通知截图，自动抽出事务、时间、地点，并允许人工核对后再入库。

## 功能特性

| 模块 | 说明 |
|---|---|
| 今日概览 | 当天课程、待办、近期 DDL 一屏查看；风险提示；底部快速记录 |
| 课程表 | 周视图 + 学期第几周自动计算；支持单双周、周次范围；手动增删改；CSV 批量导入；截图识别导入 |
| 截图识别 | 表格识别优先，检测不到课表结构时降级为通用文字识别 + 坐标几何解析；识别结果人工核对后一键导入 |
| 待办 | 按天查看；文字输入（常用短语快捷填入，短语可自定义）；可设时间、完成、删除 |
| 通知中心 | 粘贴群通知文本或截图 → 解析成待办 → 逐条核对 → 入库；支持更新 / 取消已存在的任务 |
| DDL 日历 | 月视图标记 DDL；提醒节点可选（到期时 / 提前 1 天 / 提前 1 小时）；微信订阅消息推送 |
| 每日摘要 | 用户自定义推送时间（默认 08:00），推送今日待办与课程 |
| 我的 | 头像昵称、开学日期 / 学期周数、每日提醒设置、环境自检、分享、用户协议与隐私政策 |
| 反馈 | 应用内反馈，可携带「模型给出的原文 + 用户认为正确的样子」，作为 AI 回归的数据来源 |

## 技术栈

- 原生微信小程序（WXML / WXSS / JS，无框架、无 npm 构建）
- 微信云开发：云函数、云数据库、云存储、定时触发器
- 大模型：OpenAI 兼容接口（自然语言解析、多模态识图），仅在云函数侧调用
- 腾讯云 OCR：表格识别 + 通用印刷体识别（可选，用于课表截图）
- 确定性规则引擎兜底：日期换算、字段校验、权限、执行与调度都不交给模型

## 目录结构

```
├── app.js / app.json / app.wxss    小程序入口、页面注册、tabBar、全局样式
├── config.js                        云环境 ID、订阅消息模板 ID、版本号、学期默认值
├── project.config.json              开发者工具项目配置（appid 需替换为你自己的）
├── pages/
│   ├── index/                       今日概览
│   ├── schedule/                    课程表（含截图识别与导入）
│   ├── todos/                       待办
│   ├── notices/ noticeDetail/       通知中心与详情
│   ├── calendar/                    DDL 日历与订阅提醒
│   ├── mine/                        我的（设置、环境自检、分享）
│   ├── feedback/ audit/             反馈与操作审计
│   └── legal/                       用户协议与隐私政策
├── components/txPanel/              事务核对面板
├── services/
│   ├── store.js                     数据层：云开发 / 本地存储双模式
│   └── courseImport.js              课程批量导入
├── utils/                           日期、CSV、订阅、OCR、自然语言解析、通知匹配、埋点等
├── cloudfunctions/
│   ├── aiParse/                     自然语言 + 多模态解析（服务端持有密钥）
│   ├── ocrSchedule/                 课表截图识别（表格 + 文字双模式）
│   ├── login/                       登录并建立用户记录
│   ├── initDB/                      初始化数据库集合
│   ├── deadlineReminder/            DDL 提醒（定时触发器扫描）
│   ├── dailySummary/                每日摘要（定时触发器扫描，按用户设定时间发送）
│   ├── sendNow/                     立即发送订阅消息（测试推送）
│   └── shared/                      云函数间共享代码的存放位（各函数目录下有副本）
├── template/course_template.csv     课程表导入模板
├── docs/                            部署清单、后台配置、隐私政策、用户协议、验收与设计记录
└── portfolio_assets/                架构图、能力矩阵、演示脚本等说明材料
```

> 关于 `cloudfunctions/shared/`：微信云函数的部署单位是单个函数目录，函数之间不能互相
> `require`，因此 `codeVersion.js`、`notify.js` 这类共享代码在每个函数目录下各有一份副本，
> `shared/` 是它们的存放位。改共享代码时要同步所有副本。

## 快速开始（本地演示，无需云环境）

1. 安装[微信开发者工具](https://developers.weixin.qq.com/miniprogram/dev/devtools/download.html)
2. 导入本项目目录。`config.js` 中 `CLOUD_ENV` 默认为空，此时小程序进入**本地演示模式**：
   数据存在手机本地，全部页面可正常体验，无需云开发、无需付费。
   （AppID 可用"测试号"；`project.config.json` 里的 appid 是占位值，改成你自己的即可。）
3. 编译运行。

## 完整部署（接入云开发）

按 `docs/上线部署清单.md` 逐步执行。要点：

### 1. 注册与备案

- 在[微信公众平台](https://mp.weixin.qq.com)注册小程序（个人主体免费），获取 AppID
- 新小程序上线前需完成 ICP 备案

### 2. 接入真实 AppID 与云开发

- 把 `project.config.json` 的 `appid` 改为你的 AppID（也可用 `project.private.config.json` 覆盖）
- 开发者工具 → 云开发 → 创建环境，把环境 ID 填入 `config.js` 的 `CLOUD_ENV`
- 在 `cloudfunctions` 目录逐个右键 → "上传并部署：云端安装依赖"（共 7 个函数，`shared` 不需要单独部署）
- 运行一次 `initDB` 创建集合
- **数据库权限**：各集合权限设为「仅创建者可读写」。客户端查询依赖集合权限做数据隔离，
  务必按 `docs/数据库权限矩阵.md` 逐项配置

### 3. 大模型密钥（服务端，绝不下发到客户端）

二选一，**环境变量优先于 `config.local.js`**：

- 推荐：云开发控制台 → 云函数 `aiParse` → 配置 → 环境变量，添加
  `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL`
- 或：复制 `cloudfunctions/aiParse/config.local.example.js` 为 `config.local.js` 并填写

`config.local.js` 与 `.env` 都已被 `.gitignore` 忽略，**不会进入仓库**。
密钥只随云函数上传到腾讯云，小程序前端包拿不到。

### 4. 订阅消息模板

- 公众平台 → 功能 → 订阅消息，申请两个一次性订阅模板：
  「待办截止日期到期提醒」与「日程提醒」
- 把模板 ID 填入 `config.js` 的 `TEMPLATE_IDS`，以及 `deadlineReminder/`、`dailySummary/`、
  `sendNow/` 三个云函数 `config.js` 的 `templateId`
- **字段名（dataKeys）必须与"我的模板"页面显示的 key 一致**（如 `thing1`、`time2`、`date4`），
  字段名写错会返回 `47003`。三个云函数的 `config.js` 里已按模板实际结构写好，换模板时同步改
- 模板 ID 留空时，发送类云函数会返回"模板未配置"而不报错

### 5. 截图识别（可选）

- 开通腾讯云文字识别：https://console.cloud.tencent.com/ocr
- 获取 SecretId / SecretKey：https://console.cloud.tencent.com/cam/capi
- 在云函数 `ocrSchedule` 的**环境变量**中添加 `TENCENT_SECRET_ID`、`TENCENT_SECRET_KEY`
- 免费额度：表格识别、通用印刷体识别各 1000 次/月
- 注意：云开发个人版把云函数执行超时锁在 3 秒且不可改，视觉模型处理一张图可能超时；
  代码已做降级与提示，经过记录见 `portfolio_assets/缺陷与修复记录.md`

### 6. 隐私合规与发布

- 在公众平台配置"用户隐私保护指引"（参考 `docs/隐私政策.md`）
- 真机测试 → 上传 → 设为体验版 → 提交审核 → 发布（参考 `docs/微信后台配置指南.md`）

## 需要替换的配置

| 位置 | 说明 |
|---|---|
| `project.config.json` | `appid` 替换为你自己的 AppID |
| `config.js` | `CLOUD_ENV`、`TEMPLATE_IDS.deadline`、`TEMPLATE_IDS.daily` |
| `cloudfunctions/*/config.js` | 各发送类云函数的 `templateId`、`dataKeys` |
| `cloudfunctions/aiParse` 环境变量 | `LLM_API_KEY`、`LLM_BASE_URL`、`LLM_MODEL` |
| `cloudfunctions/ocrSchedule` 环境变量 | `TENCENT_SECRET_ID`、`TENCENT_SECRET_KEY` |

## 设计取舍（值得一读）

- **模型只做语义理解，不做执行**。日期换算、字段合法性、权限、写库、发送调度全部由确定性
  代码负责；模型输出的计划要经人工核对（`components/txPanel`）确认后才落库
- **地点与标题的边界**。模型常把「AD17 会议室开组会」整句当标题，代码用规则兜底把地点拆出来
- **一次性订阅的现实**。微信一次授权只能发一条消息、一次点击只能申请一次授权，所以
  "设好就一定提醒"做不到；产品文案与 UI 都按这个约束设计，不做过度承诺
- **埋点旁路**。事件攒到 `onHide` 批量上云，写失败留本地缓冲下次重试，不打扰用户

## 已知限制

- 微信订阅消息为**一次性订阅**：用户授权一次只能发送一条；每日摘要每天需授权一次才能发送
  （微信平台规则，个人主体无法申请长期订阅）
- OCR / 多模态识别结果受截图清晰度影响，合并单元格、虚线网格可能导致错位，导入前务必核对
- 云开发个人版云函数执行超时锁在 3 秒，重型识图任务可能降级
- 个人主体可申请的类目与模板有限，部分功能可能需要企业主体

## 文档索引

| 文档 | 用途 |
|---|---|
| [docs/上线部署清单.md](docs/上线部署清单.md) | 从本地可运行到可分享的完整步骤 |
| [docs/微信后台配置指南.md](docs/微信后台配置指南.md) | 公众平台 / 云开发控制台逐步操作 |
| [docs/订阅消息配置指南.md](docs/订阅消息配置指南.md) | 模板申请、字段映射与排错 |
| [docs/数据库权限矩阵.md](docs/数据库权限矩阵.md) | 各集合权限配置（数据隔离的关键） |
| [docs/安全审查报告.md](docs/安全审查报告.md) | 鉴权、越权、密钥与权限的审查结论 |
| [docs/部署与版本核查.md](docs/部署与版本核查.md) | 确认线上跑的是哪一份代码 |
| [docs/用户协议.md](docs/用户协议.md) / [docs/隐私政策.md](docs/隐私政策.md) | 合规文本 |
| [docs/测试与验收报告.md](docs/测试与验收报告.md) | 测试分层、覆盖范围与结论 |
| [portfolio_assets/能力矩阵.md](portfolio_assets/能力矩阵.md) | 能力与证据对照 |

> `docs/` 与 `portfolio_assets/` 中的多份报告是**开发过程记录**，如实标注了哪些验证
> 已完成、哪些仍待人工执行。其中提到的部分离线评测与设备核查脚本不在本仓库内，
> 仅作结论留存；可复现的部分（小程序源码与云函数）已全部在仓库里。

## 许可证

[MIT](LICENSE)
