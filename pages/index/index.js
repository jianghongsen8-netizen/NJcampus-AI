const store = require('../../services/store');
const dateUtil = require('../../utils/date');
const homeView = require('../../utils/homeView');
const risk = require('../../utils/risk');
const aiParse = require('../../utils/aiParse');
const ocr = require('../../utils/ocr');
const config = require('../../config');
const { notifyError } = require('../../utils/error');

/**
 * 「一句话添加」这一轮的起始时刻（埋点用）。
 *
 * 放模块作用域而不是页面 data：它只是计时用的中间量，
 * 进 data 会触发一次多余的 setData 渲染。
 */
let quickStartedAt = 0;

/**
 * 置信度分档。与待办页同一套阈值（>=80 高 / >=60 中 / 其余低）——
 * 两处口径不一致的话，"高置信占比"这种指标就没法跨页面比较了。
 */
function quickConfLevelOf(view) {
  const v = view || {};
  const tx = v.tx || v;
  const raw = Number(tx.confidence != null ? tx.confidence : v.confidence);
  const score = isFinite(raw) ? (raw <= 1 ? raw * 100 : raw) : 0;
  if (score >= 80) return 'high';
  if (score >= 60) return 'medium';
  return 'low';
}

Page({
  data: {
    dateText: '',
    greeting: '',
    userName: '',
    currentWeek: 1,
    todayCourses: [],
    todayTodos: [],
    soonDeadlines: [],
    quickText: '',
    // 数据加载失败标志。读失败时 store 返回空数组，若不区分，
    // 页面会把"云环境/网络故障"显示成"今天没有课，可以自由安排时间"——
    // 对提醒类工具这是最危险的误导（用户以为一切正常而错过 DDL）。
    loadFailed: false,
    loading: false,
    // 待核对通知数。上传过但还没核对完的通知要能被用户看到，
    // 否则"我上传了一张图但没变成待办"这件事就永远没有出口。
    pendingNotices: 0,
    // 风险预警（阶段四 P1）。只在有 high 档时才在首页显示，
    // 免得每天都是一片红字，用户很快就学会忽略。
    risks: [],
    riskHigh: 0,
    riskSummary: '',
    // ---- AI 图片识别（与下方输入框同一处入口）----
    // 识别结果不直接落库：先摊开让用户勾选，勾了才写。
    // 这是"禁止大模型未经校验直接改数据库"在首页的落点。
    aiLoading: false,
    txOpen: false,
    txPlans: [],
    txViews: [],
    txSummary: null,
    txDegraded: false,
    txLoading: false
  },

  onShow() {
    this.refresh();
  },

  refresh() {
    const t = dateUtil.today();
    // 先清掉上次的失败标记，再读；读完后取一次本次是否失败
    store.clearReadError();
    this.setData({ loading: true });

    // 第一阶段：主路径。只有这三个读的结果决定首页能不能渲染。
    Promise.all([
      store.getCourses(),
      store.getTodosByDate(t),
      store.getDeadlines()
    ])
      .then(([courses, todos, deadlines]) => {
        // ★ 立刻取走失败标记，**只反映主路径**的状态。
        //
        // 为什么必须在这个位置取走（这是一个真实踩过的坑）：
        //   store 的读失败是"返回空数组 + 点亮一次性标记"上报的，不抛错。
        //   阶段二给首页加了"待核对通知数"和"风险扫描"两个**次要**读取，
        //   它们都点了 `.catch()` 兜底。于是在 `notices` 集合还没建的时候
        //   （用户手工步骤之一），次要读取失败把标记点亮，主路径那次
        //   takeReadError() 取到它，首页就整页变成"数据加载失败"——
        //   而今日课程/待办/DDL 其实全都读成功了。
        //   一句话：一个入口角标的数字，把整个首页干掉了。
        //   把标记的读取点前移到主路径结束处，两种失败就互不污染。
        const failed = !!store.takeReadError();

        const view = homeView.buildHomeView({
          today: t,
          hour: new Date().getHours(),
          semester: store.getSemester(),
          user: store.getUser(),
          courses,
          todos,
          deadlines
        });

        // 第二阶段：次要数据。任何一个失败都只降级它自己：
        //   - 通知数失败 -> 角标不显示（不等于"没有待核对"，但入口消失
        //     比整页错误可接受得多）
        //   - 全量待办失败 -> 不显示风险预警
        // 两者都不改 loadFailed，也不弹错：首页已经有自己的错误态，
        // 次要数据再叠一个错误提示只会让用户以为整页都坏了。
        const secondary = Promise.all([
          store.countPendingNotices().then((n) => Number(n) || 0, () => 0),
          store.getTodos().then((list) => list || [], () => [])
        ]);

        secondary.then(([pending, allTodos]) => {
          // 次要读取可能又点亮了标记，它属于"次要"，这次刷新已经用不到了
          store.clearReadError();

          // 风险扫描是纯计算，包一层 try 让"规则写错"不至于让首页白屏
          let risks = { items: [], highCount: 0, summary: '' };
          try {
            risks = risk.scanRisks({
              today: t,
              week: view.currentWeek,
              courses: courses,
              todos: allTodos,
              deadlines: deadlines
            });
          } catch (e) {
            console.warn('风险扫描失败', e && e.message);
          }

          const shown = risks.items.filter((x) => x.severity === 'high').slice(0, 3);
          // 埋点（阶段六）：风险预警的"算出来 N 条 / 实际只展示 M 条"。
          // 两个数都要记：只看展示数会得出"风险很少"的结论，
          // 而实际上可能是算出来一堆、被首页截断了。
          // 这个差值高说明规则太敏感，该收紧判据而不是加展示位。
          store.track('r_warn', {
            total: risks.total || 0,
            high: risks.highCount || 0,
            medium: (risks.counts && risks.counts.medium) || 0,
            low: (risks.counts && risks.counts.low) || 0,
            shown: shown.length
          });

          this.setData(Object.assign({
            loadFailed: failed,
            loading: false,
            pendingNotices: pending,
            // 首页只展示 high 档：中低档放"操作记录"里，避免首页变成告警墙
            risks: shown,
            riskHigh: risks.highCount || 0,
            riskSummary: risks.summary || ''
          }, view));
        });
      })
      .catch((err) => {
        // 走到这里说明是渲染/取数链路本身的异常，同样要如实告诉用户
        store.clearReadError();
        this.setData({ loadFailed: true, loading: false });
        notifyError(err, { op: 'loadHome', page: 'index' });
      });
  },

  onQuickInput(e) {
    this.setData({ quickText: e.detail.value });
  },

  /**
   * 「一句话添加」：把输入的一句话交给 AI 理解，再弹确认面板。
   *
   * ## 为什么不再"直接存成今天的待办"
   *
   * 原来点「添加」是把原文当内容、日期写死今天。用户写"明天下午3点交实验报告"，
   * 存下来的是内容含"明天"、日期却是今天的一条待办 —— **日期悄悄错了**，
   * 而且用户不会发现。
   *
   * 现在交给 AI 抽出内容和时间，**先给用户看一眼再落库**：
   *   - 一句话里可能是"改期/取消"这类要动**已有**待办的动作，
   *     直接写库等于让模型未经校验改数据；
   *   - 一句话也可能含多条事务（"周三交报告，周五交作业"）。
   * 所以统一走确认面板，和图片识别、待办页是同一条约束，只是入口不同。
   *
   * 注意：这里**没有**"AI 失败就退回直接存"的兜底。那等于把用户明确写下的
   * 时间悄悄丢掉，比报错更糟 —— 如实报错，内容还留在输入框里可重试。
   */
  onQuickParse() {
    if (this.data.aiLoading) return;
    const text = (this.data.quickText || '').trim();
    if (!text) {
      wx.showToast({ title: '先输入内容', icon: 'none' });
      return Promise.resolve();
    }

    quickStartedAt = Date.now();
    this.setData({ aiLoading: true });
    wx.showLoading({ title: '理解中…', mask: true });

    return aiParse.parseTransactions({ wx, config }, text).then(
      (plans) => this.applyQuickPlans(plans, text),
      (err) => {
        wx.hideLoading();
        this.setData({ aiLoading: false });
        if (err && err.quota) {
          // 额度用尽与"服务出错"是两件事，混在一起会得出"AI 很不稳"的错误结论
          store.track('sys_quota', { kind: 'text', fallback: 'none', scope: 'home' });
        }
        store.track('n_parse', {
          status: 'failed',
          count: 0,
          reason: (err && err.message) || '解析失败',
          ms: Date.now() - quickStartedAt
        });
        this.safeNotify(err, 'parseQuickText');
        return null;
      }
    );
  },

  /**
   * 把一句话解析出的计划摊到确认面板上。
   *
   * 与待办页的区别：首页不建"通知"记录（用户只是随手记一句，
   * 不是上传了一份材料），但**匹配已有待办这一步必须做** ——
   * 否则"把实验报告改到周五"会被当成新建一条，凭空多出一条待办。
   */
  applyQuickPlans(res, text) {
    // 两种形状都要吃：文字路径给的是 `{transactions}` 对象，
    // 图片路径已经把 transactions 取出来了、给的是数组。
    // **只认数组会静默丢掉全部结果**（表现为"没提取到待办"），
    // 这个坑我在图片路径上踩过一次，不能在文字路径上再踩一次。
    const list = Array.isArray(res) ? res : ((res && res.transactions) || []);
    wx.hideLoading();
    this.setData({ aiLoading: false });

    if (!list.length) {
      // "没抽到"是**正常结果**不是失败：如实说，别让用户反复重试
      store.track('n_parse', {
        status: 'empty',
        count: 0,
        ms: Date.now() - quickStartedAt
      });
      wx.showToast({ title: '没提取到待办，再写具体一点试试', icon: 'none' });
      return Promise.resolve();
    }

    const views = (aiParse.buildTxSummaryView(list).views) || [];
    const txCount = views.filter((v) => v.selectable).length;
    store.track('n_panel', {
      shown: views.length,
      selectable: txCount,
      clarify: views.filter((v) => v.action === 'clarify').length,
      conflict: views.filter((v) => v.action === 'conflict').length,
      duplicate: views.filter((v) => v.action === 'duplicate').length
    });
    store.track('n_parse', {
      status: 'parsed',
      count: txCount,
      highConf: views.filter((v) => quickConfLevelOf(v) === 'high').length,
      lowConf: views.filter((v) => quickConfLevelOf(v) === 'low').length,
      ms: Date.now() - quickStartedAt
    });

    // 打开面板即算"输入已被受理"，清空输入框，避免用户重复提交同一句
    this.setData({ quickText: '' });
    this.openTxPanel(list);
    return Promise.resolve();
  },

  /**
   * 安全地提示错误：`notifyError` 自身抛错时只记日志，不再往外冒。
   *
   * 与待办页同一套做法。`notifyError` 会去读埋点、调 `wx.showToast`，
   * 它自己出问题不该把"识别失败"变成"调用方拿到一个未处理的异常"。
   *
   * `op` 必须传。线上实测：`sys_error` 埋点里 `op` 全是 `unknown`，
   * 只知道"出错了"、不知道"哪个操作出错了"，排查时要翻代码猜（见 D-34）。
   * 页面名由 `notifyError` 自动推断，这里只需要说清是哪个操作。
   */
  safeNotify(err, op) {
    try {
      notifyError(err, { op: op || 'unknown', page: 'index' });
    } catch (e) {
      console.error('[首页] 提示未能显示', e);
    }
  },

  /**
   * 选图 → AI 识别 → 弹确认面板。
   *
   * ## 为什么不直接落库
   *
   * 一张通知截图里可能有多条事务，还可能是"改期/取消"这类要动已有待办的动作。
   * 直接写库等于让模型未经校验改数据 —— 所以统一走确认面板，勾选了才动。
   * 这条和待办页是同一个约束，只是入口不同。
   */
  onQuickImage() {
    if (this.data.aiLoading) return;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: (res) => {
        if (res.tempFiles && res.tempFiles.length) {
          this.parseQuickImage(res.tempFiles[0].tempFilePath);
        }
      },
      // 用户取消选图不是错误，不提示
      fail: () => {}
    });
  },

  /** 跑识别。返回 Promise 供测试等待。 */
  parseQuickImage(tempFilePath) {
    this.setData({ aiLoading: true });
    wx.showLoading({ title: '识别中…', mask: true });

    // 图片走 **OCR 读字 + 文字解析**，不再走多模态视觉模型。
    //
    // 为什么换：微信云开发免费版把云函数超时锁死在 3 秒，而视觉模型处理一张图
    // 要约 4.5 秒，且**与图片大小无关**（4.4 KB 的图也要 4989 ms）—— 压图、
    // 裁剪、换格式全都救不了，实测必被掐断。OCR 只"读字"不"理解画面"，
    // 实测云函数内 1.4~1.8 秒，稳稳落在 3 秒内（见 docs/上线部署清单.md）。
    //
    // 代价要说清楚：OCR 读不懂纯图形、手写体和复杂版面。对"通知截图 / 课表截图"
    // 这类印刷体场景足够，而那正是这个入口的实际用法。
    return ocr.recognizeText(wx, store, tempFilePath)
      .then((ocrRes) => {
        const text = String((ocrRes && ocrRes.text) || '').trim();
        if (!text) {
          // 图里没有可读文字：如实说"没读到文字"，让用户知道该换一张有字的图，
          // 而不是笼统的"识别失败"（那样用户只会反复重试同一张）
          const empty = new Error('图片里没读到文字，换张更清晰的图试试');
          empty.noText = true;
          throw empty;
        }
        // 读出来的字交给**已验证的文字链路**做时间语义解析。
        // 注意这条链路的返回是**对象** `{transactions, source, degraded}`，
        // 不是事务数组 —— 曾经把它当数组用，结果识别明明成功、
        // 界面却永远显示"没识别到内容"。
        return aiParse.parseTransactions({ wx, config }, text);
      })
      .then((res) => {
        const plans = (res && res.transactions) || [];
        wx.hideLoading();
        this.setData({ aiLoading: false });
        if (!plans.length) {
          // 如实说"没识别到"，不要假装成功
          wx.showToast({ title: '没识别到内容，请换张图', icon: 'none' });
          return res;
        }
        this.openTxPanel(plans);
        return res;
      })
      .catch((err) => {
        wx.hideLoading();
        this.setData({ aiLoading: false });
        // 这里会显示**具体原因**（未配密钥 / 超时 / 没读到文字 / 未部署），
        // 不再把一切都笼统说成"网络问题"（见 D-21）。
        // 提示层单独兜一层：`notifyError` 自己出问题不该把
        // "识别失败" 变成 "调用方拿到一个未处理的异常"。
        this.safeNotify(err, 'parseQuickImage');
        return null;
      });
  },

  /** 把识别结果摊到确认面板上。未勾选的一律不写库。 */
  openTxPanel(plans) {
    const summary = aiParse.buildTxSummaryView(plans);
    this.setData({
      txOpen: true,
      txPlans: plans,
      txViews: summary.views,
      txSummary: summary,
      txDegraded: plans.some((p) => p.degraded)
    });
  },

  /** 勾选/取消勾选一条事务（与待办页同一套语义）。 */
  onTxToggle(e) {
    const id = e.detail && e.detail.planId;
    const plans = this.data.txPlans.map((p) => (
      p.planId === id ? Object.assign({}, p, { confirmed: !p.confirmed }) : p
    ));
    this.syncTxViews(plans);
  },

  /** 全选 / 全不选**可执行的**项。不可执行的项（如已忽略的）不参与。 */
  onTxToggleAll() {
    const selectable = this.data.txViews.filter((v) => v.selectable);
    const allOn = selectable.length > 0 && selectable.every((v) => v.selected);
    const next = !allOn;
    const plans = this.data.txPlans.map((p) => {
      const v = this.data.txViews.find((x) => x.planId === p.planId);
      if (!v || !v.selectable) return p;
      return Object.assign({}, p, { confirmed: next });
    });
    this.syncTxViews(plans);
  },

  /** 把 plans 的确认状态同步回视图，两边必须一致，否则会出现"勾了但没生效"。 */
  syncTxViews(plans) {
    const summary = aiParse.buildTxSummaryView(plans);
    this.setData({ txPlans: plans, txViews: summary.views, txSummary: summary });
  },

  onTxClose() {
    this.setData({ txOpen: false, txPlans: [], txViews: [], txSummary: null });
  },

  /**
   * 提交：只写用户勾选的项。
   *
   * 返回 Promise 供测试等待落库完成 —— 首页测试要在写完之后才断言列表。
   */
  onTxSubmit() {
    if (this.data.txLoading) return Promise.resolve();
    const plans = this.data.txPlans;
    const chosen = plans.filter((p) => p.confirmed === true);
    if (!chosen.length) {
      wx.showToast({ title: '请先勾选要处理的项', icon: 'none' });
      return Promise.resolve();
    }

    this.setData({ txLoading: true });
    // 课表要传下去：buildPayload 用它把"关联课程名"换成稳定课程编号。
    // 读不到也不阻塞提交，只是退化成按名字关联。
    return store.getCourses().catch(() => [])
      .then((courses) => store.applyPlans(plans, {
        fallbackDate: dateUtil.today(),
        courses: courses || []
      }))
      .then((r) => {
        const applied = (r.applied || []).length;
        const skipped = (r.skipped || []).length;
        this.setData({ txLoading: false, txOpen: false });
        this.refresh();
        if (applied) {
          wx.showToast({ title: '已处理 ' + applied + ' 条', icon: 'success' });
        }
        if (skipped) {
          // 有没写进去的必须如实说明，不能只报成功
          const reasons = (r.skipped || []).map((s) => s.reason).filter(Boolean);
          wx.showModal({
            title: '部分未能处理',
            content: '有 ' + skipped + ' 条没有写入：\n' + reasons.slice(0, 3).join('\n'),
            showCancel: false
          });
        }
      })
      .catch((err) => {
        // 提交失败时**关掉面板**：如果只复位 txLoading 而面板还开着，
        // 用户会看到按钮从"处理中…"变回"确认并写入"，以为可以再点，
        // 却不知道自己刚才那次为什么没生效。关掉面板 + 报出原因更清楚。
        this.setData({ txLoading: false, txOpen: false });
        notifyError(err, { op: 'applyTxPlans', page: 'index' });
      });
  },

  onToggleTodo(e) {
    const id = e.currentTarget.dataset.id;
    const completed = e.currentTarget.dataset.completed === 'true' || e.currentTarget.dataset.completed === true;
    store.toggleTodo(id, completed).then(() => this.refresh())
      .catch((err) => notifyError(err, { op: 'toggleTodo', page: 'index' }));
  },

  goSchedule() {
    wx.switchTab({ url: '/pages/schedule/schedule' });
  },

  goTodos() {
    wx.switchTab({ url: '/pages/todos/todos' });
  },

  goCalendar() {
    wx.switchTab({ url: '/pages/calendar/calendar' });
  },

  goNotices() {
    wx.navigateTo({ url: '/pages/notices/notices' });
  },

  /**
   * 点首页的风险预警，跳到待办页去看那条事务。
   *
   * 埋点（阶段六）：`r_warn_act` 记的是"用户看到预警后真的去处理了"。
   * 这个数除以上一版的 `r_warn.high` 就是**预警的转化率** ——
   * 转化率低说明预警在喊狼来了，该改判据而不是加更多预警。
   */
  onRiskTap(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    store.track('r_warn_act', {
      // code 走白名单（见 utils/track.js 的 ENUMS.code），
      // 不在白名单里的会被整条丢掉——这是刻意的：分类值是脏的，
      // 聚合时会归错桶，留着不如不要
      code: ds.code || 'unknown',
      action: 'view'
    });
    wx.switchTab({ url: '/pages/todos/todos' });
  },

  onShareAppMessage() {
    return {
      title: 'AI日程提醒 - 课程表 · 待办 · DDL 管理',
      path: '/pages/index/index'
    };
  }
});
