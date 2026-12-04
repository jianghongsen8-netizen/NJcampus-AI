const store = require('../../services/store');
const dateUtil = require('../../utils/date');
const config = require('../../config');
const { notifyError } = require('../../utils/error');
const aiParse = require('../../utils/aiParse');
const ocr = require('../../utils/ocr');
const txMatch = require('../../utils/txMatch');
const noticeUtil = require('../../utils/notice');
const audit = require('../../utils/audit');
const trackUtil = require('../../utils/track');

/**
 * 识别耗时打点用。放在模块作用域而不是页面 data 里：
 * 它只是"这次调用了多久"的临时值，不该跟着 setData 进渲染层
 * （每 setData 一次都要跨线程序列化，这种纯内部状态放进去是白付开销）。
 */
let flowStartedAt = 0;

/**
 * 把一条事务预览的置信度归到 high/medium/low 三档（阶段六埋点用）。
 *
 * 阈值取 80 / 60：这两条线是 `utils/txMatch.js` 里"能自动勾选"和
 * "要用户确认"的既有分界，埋点沿用同一套口径，避免出现
 * "埋点说高置信度、界面却要求确认"这种自相矛盾。
 */
function confLevelOf(view) {
  const v = view || {};
  const tx = v.tx || v;
  const raw = Number(tx.confidence != null ? tx.confidence : v.confidence);
  const score = isFinite(raw) ? (raw <= 1 ? raw * 100 : raw) : 0;
  if (score >= 80) return 'high';
  if (score >= 60) return 'medium';
  return 'low';
}

/**
 * "AI 填完表单、正在等用户确认"这个中间态（阶段六埋点用）。
 *
 * 为什么要单独记它：AI 的成功率口径里，"填好了表单但用户没保存"
 * 和"识别失败"被算成同一类——都是"没成功"。但两者的含义完全不同：
 * 前者说明 AI 的内容用户不认可，后者说明服务本身有问题。
 * 只有把中间态记下来，才能把这两种失败拆开。
 */
let aiFormSnapshot = null;

/**
 * 多事务识别的开始时刻（阶段六埋点用）。同 flowStartedAt 的理由，
 * 放在模块作用域，不进 data。
 */
let txStartedAt = 0;

/**
 * "是不是在重试同一段输入"的判定器（阶段六）。
 * 见 utils/track.js 的 createRetryProbe 说明。
 */
const retryProbe = trackUtil.createRetryProbe(60000);

/**
 * 从 AI 结果里取出一个 0~100 的"结构完整度"分（阶段六埋点用）。
 *
 * **这不是模型给的置信度**。云函数返回的 task 里有 `confidence` 字段时用它的，
 * 没有的时候退化成"结构完整度"：抽到几个关键字段（内容/日期/时间/地点）。
 *
 * 为什么要把这两者区分清楚并写在注释里：把"结构完整度"当"模型置信度"报出去
 * 就是**用模拟结果冒充真实 AI 性能**，正是任务书明令禁止的。
 * 所以字段名取 `conf` 而不是 `confidence`，且这里明确标注了退化逻辑。
 * 真正的模型置信度需要对真实调用做评测才能得到。
 */
function confidenceOf(task) {
  const t = task || {};
  const raw = Number(t.confidence);
  if (isFinite(raw) && raw > 0) {
    // 模型给的是 0~1 还是 0~100 不确定，按量级判断，避免出现 0.8 分这种荒唐值
    const v = raw <= 1 ? raw * 100 : raw;
    return Math.max(0, Math.min(100, Math.round(v)));
  }
  let n = 0;
  if (String(t.content || '').trim()) n += 40;
  if (String(t.date || '').trim()) n += 30;
  if (String(t.time || '').trim()) n += 20;
  if (String(t.place || '').trim()) n += 10;
  return n;
}

/**
 * 给列表项挂上"来路"角标（阶段四）。
 *
 * 为什么要这一栏：AI 建的、AI 改过的、用户自己敲的，在列表上长得一模一样。
 * 用户判断"这条能不能信"时，唯一的依据就是它出自谁手 ——
 * 没有角标就只能靠回忆。
 *
 * 这里兜一层 try：角标是锦上添花，历史数据形状怪异时不该让整个待办列表打不开。
 */
function decorate(list) {
  return (list || []).map((t) => {
    let provenance = null;
    try {
      provenance = audit.provenanceOf(t);
    } catch (e) {
      console.warn('待办来路标记计算失败', e && e.message);
    }
    return Object.assign({}, t, { provenance: provenance });
  });
}

Page({
  data: {
    selectedDate: '',
    dateLabel: '',
    activeTodos: [],
    doneTodos: [],
    showForm: false,
    form: { content: '', date: '', time: '', source: 'text', focus: false },
    quickPhrases: [],
    // 一句话添加
    aiOpen: false,
    aiMode: 'text', // text | image
    aiText: '',
    aiImagePath: '',
    aiLoading: false,
    aiExamples: ['明天下午3点交实验报告', '下周三上午开组会', '周五晚上8点前交作业'],
    // ---- AI 多事务解析预览 ----
    txOpen: false,          // 预览面板是否展开
    txLoading: false,
    txViews: [],            // buildTxSummaryView 产出的可渲染列表
    txSummary: null,
    txPlans: [],            // 原始 plan（含 confirmed 状态），提交时用
    // 当前这次解析对应的通知 id。落库成功后用它把通知推进到 applied。
    // 为空表示本次没有记录成通知（写入失败，或旧流程未启用）。
    currentNoticeId: '',
    txSource: '',           // ai | rule
    txDegraded: false,
    // 本次上传的原文（阶段四）：用户反馈"识别错了"时要能把原文一起带过去
    txRawText: '',
    // 执行结果（用于展示"已应用 + 可撤销"）
    txApplied: [],
    txHistory: [],
    // 保存中标志：防止快速连点造成重复写入。
    // `db.add()` 每次生成新 _id，没有幂等键，所以两次点击 = 两条待办。
    saving: false,
    // 数据加载失败标志。读失败时 store 返回空数组，若不区分，
    // 页面会把"云环境/网络故障"显示成"这一天没有待办"——
    // 用户会以为待办都已完成而漏掉当天要做的事。
    loadFailed: false,
    loading: false,
    // 从通知中心"继续核对"时带过来的通知 id（见 resumeNotice）
    resumeNoticeId: ''
  },

  onLoad(query) {
    // switchTab 不能带参数，所以通知中心会把 id 放进全局变量，
    // 由 onShow 消费（见 resumeNotice）。
    const id = (query && query.noticeId) || '';
    if (id) this.setData({ resumeNoticeId: id });
  },

  onShow() {
    if (!this.data.selectedDate) {
      this.setData({ selectedDate: dateUtil.today() });
    }
    this.refresh();
    this.resumeNotice();
  },

  /**
   * 从通知中心回到本页时，把那条通知的事务快照重新打开成核对面板。
   *
   * ## 为什么快照必须"重建成 confirmed:false"
   *
   * 快照落库前已被 `noticeUtil.sanitizePlansForStorage` 把 confirmed 归零，
   * 这里再用 `txMatch.planUpdates` **重新跑一遍匹配**（而不是直接用旧快照的
   * target/diff），原因有两个：
   *   1. 用户离开期间待办可能已经变了（新增、删除、被别的通知改过），
   *      旧快照里的 target 可能已失效，直接用会产生指向不存在记录的写入；
   *   2. 重跑才有真实的 `diff`，用户看到的是"当前"的差异，而不是过去的。
   * 所以快照只用它的 `tx`（模型抽出来的语义结果），匹配结果一律重算。
   *
   * ## 找不到事务时怎么办
   *
   * 如实说明（"这条通知没有可继续核对的内容"），并把用户留在待办页，
   * 而不是静默无反应——用户点了"继续核对"却什么都没发生是最糟的结果。
   */
  resumeNotice() {
    // 兼容两种入口：query 参数（navigateTo）与全局变量（switchTab）
    const g = typeof getApp === 'function' ? getApp() : null;
    const fromGlobal = g && g.globalData ? g.globalData.pendingResumeNoticeId : '';
    const id = this.data.resumeNoticeId || fromGlobal || '';
    if (!id) return Promise.resolve();
    // 立刻清掉，避免每次 onShow 都重复打开
    this.setData({ resumeNoticeId: '' });
    if (g && g.globalData) g.globalData.pendingResumeNoticeId = '';

    return store.getNotice(id).then((notice) => {
      const snap = (notice && notice.txSnapshot) || [];
      const txs = snap.map((s) => s && s.tx).filter(Boolean);
      if (!txs.length) {
        wx.showToast({ title: '这条通知没有可继续核对的内容', icon: 'none' });
        return null;
      }
      // 重新匹配：待办可能在用户离开期间变了，旧 target 不能直接用
      return store.getTodos().then((todos) => {
        const plans = txMatch.planUpdates(txs, todos, { noticeAt: null });
        const summary = aiParse.buildTxSummaryView(plans);
        // 载入历史快照不是一次新的上传，所以这里**不**重写 txSnapshot，
        // 但要把 currentNoticeId 接上，用户确认后才能把这条通知推成 applied
        this.setData({
          currentNoticeId: id,
          txOpen: true,
          txPlans: plans,
          txViews: summary.views,
          txSummary: summary,
          txSource: 'resume',
          txDegraded: false,
          txApplied: [],
          txSkipped: []
        });
        // 面板已打开，把状态如实标成"核对中"
        return store.setNoticeStatus(id, 'reviewing').then(
          () => null,
          (err) => {
            console.warn('通知状态推进失败', err && err.message);
            return null;
          }
        );
      });
    }).catch((err) => {
      notifyError(err, { op: 'addTodoFromAi', page: 'todos' });
      return null;
    });
  },

  refresh() {
    const date = this.data.selectedDate || dateUtil.today();
    const label = date + ' ' + dateUtil.timeLabel(date);
    const user = store.getUser() || {};
    const quickPhrases = user.quickPhrases !== undefined ? user.quickPhrases : config.QUICK_PHRASES;
    // 先清掉上次的失败标记，再读；读完后取一次本次是否失败
    store.clearReadError();
    this.setData({ loading: true });
    store.getTodosByDate(date).then((list) => {
      const failed = !!store.takeReadError();
      this.setData({
        selectedDate: date,
        dateLabel: label,
        activeTodos: decorate(list.filter((t) => !t.completed)),
        doneTodos: decorate(list.filter((t) => t.completed)),
        quickPhrases,
        loadFailed: failed,
        loading: false
      });
    }).catch((err) => {
      // 走到这里说明取数链路本身的异常，同样要如实告诉用户
      store.clearReadError();
      this.setData({ loadFailed: true, loading: false });
      notifyError(err, { op: 'loadTodos', page: 'todos' });
    });
  },

  prevDay() {
    this.setData({ selectedDate: dateUtil.addDays(this.data.selectedDate, -1) });
    this.refresh();
  },

  nextDay() {
    this.setData({ selectedDate: dateUtil.addDays(this.data.selectedDate, 1) });
    this.refresh();
  },

  goToday() {
    this.setData({ selectedDate: dateUtil.today() });
    this.refresh();
  },

  goTomorrow() {
    this.setData({ selectedDate: dateUtil.addDays(dateUtil.today(), 1) });
    this.refresh();
  },

  openForm() {
    this.setData({
      showForm: true,
      form: { content: '', date: this.data.selectedDate, time: '', place: '', source: 'text', focus: true }
    });
  },

  closeForm() {
    // 埋点：AI 填好了表单，用户没保存就关掉了。
    // 这是成功率口径看不见的那一类失败——用户看到 AI 的结果后
    // 认为"还不如我自己写"，于是直接关掉。它比"识别失败"更值得关注，
    // 因为用户没有报错、也没有反馈，只是不再用了。
    if (aiFormSnapshot) {
      store.track('a_dismiss', { flow: aiFormSnapshot.flow, stage: 'form' });
      aiFormSnapshot = null;
    }
    this.setData({ showForm: false });
  },

  onContentInput(e) {
    this.setData({ 'form.content': e.detail.value });
  },

  onPlaceInput(e) {
    this.setData({ 'form.place': e.detail.value });
  },

  onQuickPhraseTap(e) {
    const phrase = e.currentTarget.dataset.phrase;
    if (!phrase) return;
    this.setData({ 'form.content': phrase, 'form.focus': true });
  },

  onDateChange(e) {
    this.setData({ 'form.date': e.detail.value });
  },

  onTimeChange(e) {
    this.setData({ 'form.time': e.detail.value });
  },

  saveTodo() {
    // 防重复提交：见 data.saving 的说明。
    // 守卫必须在**任何 await 之前同步执行**，否则连点两次仍能同时穿过。
    if (this.data.saving) return Promise.resolve();
    const content = (this.data.form.content || '').trim();
    if (!content) {
      wx.showToast({ title: '请输入内容', icon: 'none' });
      return Promise.resolve();
    }
    const date = this.data.form.date || this.data.selectedDate || dateUtil.today();
    const form = this.data.form;
    // 埋点要用的快照：AI 填了什么 vs 用户最终存了什么。
    // 必须在 setData({saving:true}) 之前取，因为保存成功后 form 会被重置。
    const before = aiFormSnapshot ? Object.assign({}, form) : null;
    this.setData({ saving: true });
    return store.addTodo({
      content,
      date,
      time: form.time,
      // 地点：订阅消息的"计划地点"字段用它（见 cloudfunctions/*/lib/notify.js）
      place: (form.place || '').trim(),
      source: form.source || 'text'
    }).then(() => {
      if (aiFormSnapshot) {
        // "用户改过几个字段"是 AI 好不好用的直接度量：
        // 改得越多，说明 AI 填的越不能直接用。
        // 这里比的是**用户最终提交的值**和 AI 当时填的值，所以要在 addTodo 之后
        // 用当前 form 快照（form 还未被重置）。
        const edited = trackUtil.changedFields(
          before,
          { content: content, date: date, time: form.time, place: (form.place || '').trim() },
          ['content', 'date', 'time', 'place']
        ).length;
        store.track('p_accept', {
          flow: aiFormSnapshot.flow,
          edited: edited,
          saved: true
        });
        aiFormSnapshot = null;
      }
      this.setData({ showForm: false });
      this.refresh();
      wx.showToast({ title: '已添加', icon: 'success' });
    }).catch((err) => notifyError(err, { op: 'saveTodo', page: 'todos' })).then(() => {
      // 必须放在最后且无论成败都复位——否则一次失败会让保存按钮永久锁死
      this.setData({ saving: false });
    });
  },

  onToggle(e) {
    const id = e.currentTarget.dataset.id;
    const completed = e.currentTarget.dataset.completed === 'true' || e.currentTarget.dataset.completed === true;
    store.toggleTodo(id, completed).then(() => this.refresh())
      .catch((err) => notifyError(err, { op: 'toggleTodo', page: 'todos' }));
  },

  onDelete(e) {
    const id = e.currentTarget.dataset.id;
    wx.showModal({
      title: '删除待办',
      content: '确定删除这条待办吗？',
      success: (res) => {
        if (res.confirm) {
          store.deleteTodo(id).then(() => this.refresh())
            .catch((err) => notifyError(err, { op: 'deleteTodo', page: 'todos' }));
        }
      }
    });
  },

  // ---------- 一句话添加 ----------

  toggleAi() {
    this.setData({ aiOpen: !this.data.aiOpen });
  },

  onAiModeTap(e) {
    const mode = e.currentTarget.dataset.mode;
    if (mode === 'text' || mode === 'image') {
      this.setData({ aiMode: mode });
    }
  },

  onAiInput(e) {
    this.setData({ aiText: e.detail.value });
  },

  onAiExampleTap(e) {
    const text = e.currentTarget.dataset.text;
    if (text) this.setData({ aiText: text });
  },

  onAiClear() {
    this.setData({ aiText: '' });
  },

  onAiClearImage() {
    this.setData({ aiImagePath: '' });
  },

  /**
   * 选图/拍照。
   *
   * 用 sizeType: ['compressed'] 让微信先压一道——原图 base64 动辄好几 MB，
   * 云函数请求体和调用耗时都吃不消。再配合云函数那边的长度上限做双保险。
   */
  onAiPickImage() {
    if (this.data.aiLoading) return;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success: (res) => {
        const file = (res.tempFiles || [])[0];
        if (file && file.tempFilePath) {
          this.setData({ aiImagePath: file.tempFilePath });
        }
      }
    });
  },

  onAiParse() {
    const mode = this.data.aiMode;
    if (this.data.aiLoading) return;

    if (mode === 'image') {
      this.parseImage();
      return;
    }

    const text = (this.data.aiText || '').trim();
    if (!text) return;

    // 埋点：是不是在重试同一段输入。放在设 loading 之前，
    // 因为 retryProbe 会更新"上次输入"，顺序反了会把自己当成重试。
    const isNewInput = retryProbe.mark(text);
    flowStartedAt = Date.now();

    this.setData({ aiLoading: true });
    aiParse.parseNaturalText({ wx, config }, text).then(
      (res) => {
        this.setData({ aiLoading: false });
        const task = (res && res.task) || {};
        store.track('p_text', {
          textLen: text.length,
          ms: Date.now() - flowStartedAt,
          ok: true,
          degraded: !!(res && res.degraded),
          retry: !isNewInput,
          hasDate: !!task.date,
          hasTime: !!task.time,
          hasPlace: !!task.place,
          conf: confidenceOf(task)
        });
        this.applyParsedTask(res, text);
      },
      (err) => {
        this.setData({ aiLoading: false });
        // 额度用尽单记一条：它和"服务出错"是完全不同的两件事，
        // 混在一起会得出"AI 很不稳"的结论，而实际只是今天点得太多。
        if (err && err.quota) {
          store.track('sys_quota', { kind: 'text', fallback: 'none', scope: 'phrase' });
        }
        store.track('p_text', {
          textLen: text.length,
          ms: Date.now() - flowStartedAt,
          ok: false,
          retry: !isNewInput,
          reason: (err && err.message) || '解析失败'
        });
        notifyError(err, { op: 'parseNaturalText', page: 'todos' });
      }
    );
  },

  /**
   * 单条填写模式的图片识别：OCR 读字 -> 单事务文字解析 -> 填进同一个表单。
   *
   * 与「识别全部」（onTxParse）的区别只在**出口**：
   *   这里把一个事务填进表单让用户改；那边把多个事务列进面板让用户勾。
   * 两者现在共用同一条 OCR 前置，不再各写一份图片处理。
   */
  parseImage() {
    const path = this.data.aiImagePath;
    if (!path) {
      wx.showToast({ title: '请先选择图片', icon: 'none' });
      return;
    }

    flowStartedAt = Date.now();
    this.setData({ aiLoading: true });
    // 图片走 OCR（同 onTxParse）：免费版云函数超时 3 秒，视觉模型要约 4.5 秒
    // 且与图片大小无关，必然被掐断。OCR 实测 1.4~1.8 秒。
    //
    // 埋点里的 imageKB 记 0：OCR 这条路拿不到图片字节数（图上云后由云函数读完
    // 即删，客户端不再读一遍图）。**不拿读出的文字长度去凑这个数** ——
    // 那是另一回事，凑出来会让"图片大小分布"这个指标彻底失真。
    ocr.recognizeText(wx, store, path)
      .then((ocrRes) => {
        const text = String((ocrRes && ocrRes.text) || '').trim();
        if (!text) {
          const empty = new Error('图片里没读到文字，换张更清晰的图试试');
          empty.noText = true;
          throw empty;
        }
        return aiParse.parseNaturalText({ wx, config }, text);
      })
      .then(
        (res) => {
          this.setData({ aiLoading: false });
          const task = (res && res.task) || {};
          store.track('p_image', {
            imageKB: 0,
            ms: Date.now() - flowStartedAt,
            ok: true,
            degraded: !!(res && res.degraded),
            hasDate: !!task.date,
            hasTime: !!task.time,
            hasPlace: !!task.place,
            conf: confidenceOf(task)
          });
          this.applyParsedTask(res, '');
        },
        (err) => {
          this.setData({ aiLoading: false });
          if (err && err.quota) {
            store.track('sys_quota', { kind: 'image', fallback: 'none', scope: 'image' });
          }
          store.track('p_image', {
            imageKB: 0,
            ms: Date.now() - flowStartedAt,
            ok: false,
            reason: (err && err.message) || '识别失败'
          });
          notifyError(err, { op: 'parseImage', page: 'todos' });
        }
      );
  },

  /**
   * 把解析结果填进**已有的**表单弹窗，由用户确认后再保存。
   * 之所以复用表单而不是另做一个确认页：用户能看到解析出的日期/时间并直接改，
   * 少一个界面，也不会出现"确认页和表单行为不一致"的问题。
   */
  applyParsedTask(res, originalText) {
    const task = (res && res.task) || {};
    const view = aiParse.buildConfirmView(task, dateUtil.today());
    const content = String(view.content || '').trim() || String(originalText || '').trim();

    if (!content) {
      // 图片路径可能出现"模型给了日期但没给内容"，与其打开一个空表单，不如直接提示重试
      wx.showToast({ title: '没识别到内容，请换张图', icon: 'none' });
      return;
    }

    this.setData({
      showForm: true,
      aiOpen: false,
      aiImagePath: '', // 收起时清掉预览，避免下次误用上一张图
      form: {
        content: content,
        date: view.date || this.data.selectedDate,
        time: view.time,
        // 地点：AI 抽到就直接填进表单，用户还能改
        place: view.place || '',
        source: 'ai',
        focus: false // 日期时间已填好，不自动聚焦，避免键盘挡住确认
      }
    });

    // 埋点：AI 填好了表单，等用户确认。落点在这里而不是在"保存成功"处，
    // 因为这两件事的信号完全不同：这里记不到"用户最终有没有保存"，
    // 保存成功的记录在 onSave 的 p_accept 里。
    // 两者相除就是"AI 填完表单后用户仍放弃"的比例。
    aiFormSnapshot = { flow: this.data.aiMode === 'image' ? 'image' : 'phrase', at: Date.now() };

    if (res && res.degraded) {
      wx.showModal({
        title: 'AI 暂时不可用',
        content: (res.message || '已用本地规则解析') + '\n\n已填好内容，请确认后保存。',
        showCancel: false
      });
      return;
    }

    // 解析过程中如果有需要用户注意的点（模型算错被纠正、时间靠推断），如实告知
    if (view.lines.length) {
      wx.showModal({
        title: 'AI 已填写，请确认',
        content: view.title + '\n\n' + view.lines.join('\n'),
        showCancel: false
      });
    } else {
      wx.showToast({ title: '已填写，请确认', icon: 'none' });
    }
  },

  // ---------- AI 多事务解析预览 ----------
  //
  // 与上面单条流程的区别：
  //   单条流程把识别结果填进"新建待办"表单，一条一条来；
  //   多事务流程把截图/文本里的**所有**事项摊在一张预览页上，
  //   并跟历史待办对齐（新建/更新/补充/取消/重复/冲突），用户逐条确认。
  //
  // 三条硬约束在代码里的落点：
  //   1. 未经确认不写库 -> applyTxPlans 只提交 selected 的项，store.applyPlans
  //      还会再检查一次 confirmed。
  //   2. 不因新通知没提某字段就清空 -> txMatch.diffFields 保证；
  //      预览页把"保留"的字段也显示出来，让用户看得见。
  //   3. 不按导入顺序判优先级 -> txMatch.compareNoticeTime 只看通知自身时间线索，
  //      判不出来就降级为"需要确认"，由用户决定。

  /** 打开/关闭预览面板。 */
  toggleTx() {
    this.setData({ txOpen: !this.data.txOpen });
  },

  /**
   * 触发多事务解析（文字或图片）。
   *
   * 返回 Promise：页面本身不需要它（UI 靠 data 驱动），但测试需要等待
   * "解析 + 与历史待办对齐"全部完成后再断言，否则会拿到中间状态。
   */
  onTxParse() {
    if (this.data.txLoading) return Promise.resolve();
    const mode = this.data.aiMode;
    txStartedAt = Date.now();

    if (mode === 'image') {
      const path = this.data.aiImagePath;
      if (!path) {
        wx.showToast({ title: '请先选择图片', icon: 'none' });
        return Promise.resolve();
      }
      this.setData({ txLoading: true });
      // 先把这次上传记成一条通知（状态 uploaded -> parsing），
      // 再开始耗时的识别。这样即使后面失败或用户中途退出，
      // "我上传过这张图" 也已经留痕，能在通知中心看到并重试。
      // 图片用本地临时路径参与去重；它足够区分"同一张图连点两次"。
      return this.trackNotice({ imageTempPath: path })
        // 图片走 **OCR 读字 + 文字解析**，不是多模态视觉模型。
        // 原因：微信云开发免费版把云函数超时锁死 3 秒，而视觉模型要约 4.5 秒、
        // 且与图片大小无关（见 docs/上线部署清单.md）。OCR 实测 1.4~1.8 秒。
        // 所以这里只把图"读成文字"，时间语义仍交给已验证的文字链路。
        .then(() => ocr.recognizeText(wx, store, path))
        .then((ocrRes) => {
          const text = String((ocrRes && ocrRes.text) || '').trim();
          if (!text) {
            // 图里没有可读文字：如实说"没读到文字"，而不是笼统的"识别失败"——
            // 用户据此知道该换一张有字的图，而不是反复重试同一张
            const empty = new Error('图片里没读到文字，换张更清晰的图试试');
            empty.noText = true;
            throw empty;
          }
          // 留痕：OCR 读出的文字就是这一轮的"原文"，
          // 用户觉得结果不对时，反馈页要能对比原文与抽出的结果
          this.setData({ txRawText: text });
          return aiParse.parseTransactions({ wx, config }, text);
        })
        .then(
          (res) => this.applyTxResult(res),
          (err) => {
            this.setData({ txLoading: false });
            if (err && err.quota) {
              // 降级路径：多事务解析额度用尽时云函数会退化为本地规则，
              // 所以这里记 fallback='rule' 而不是 none —— 用户**仍然拿到了结果**
              store.track('sys_quota', { kind: 'image', fallback: 'rule', scope: 'tx' });
            }
            store.track('n_parse', {
              status: 'failed',
              count: 0,
              reason: (err && err.message) || '识别失败',
              ms: Date.now() - txStartedAt
            });
            // 识别失败也要落状态，否则这条通知永远停在"解析中"，
            // 用户不知道它其实早就失败了、也不会去重试
            this.settleNotice('failed', {
              statusReason: (err && err.message) || '识别失败'
            });
            this.safeNotify(err, 'onTxParseImage');
            // 同上：失败已被如实处理，不该让返回的 Promise 以 reject 收场
            return null;
          }
        );
    }

    const text = (this.data.aiText || '').trim();
    if (!text) {
      wx.showToast({ title: '请先输入内容', icon: 'none' });
      return Promise.resolve();
    }
    this.setData({ txLoading: true });
    // 记下这次上传的原文（阶段四）。用户觉得识别结果不对时，
    // 反馈页要能把"原文"和"AI 抽出来的结果"一起展示出来 —— 否则用户
    // 只能凭记忆描述，反馈的可复盘价值会大打折扣。
    this.setData({ txRawText: text });
    return this.trackNotice({ rawText: text }).then(() =>
      aiParse.parseTransactions({ wx, config }, text).then(
        (res) => this.applyTxResult(res),
        (err) => {
          this.setData({ txLoading: false });
          if (err && err.quota) {
            store.track('sys_quota', { kind: 'text', fallback: 'rule', scope: 'tx' });
          }
          store.track('n_parse', {
            status: 'failed',
            count: 0,
            reason: (err && err.message) || '解析失败',
            ms: Date.now() - txStartedAt
          });
          this.settleNotice('failed', {
            statusReason: (err && err.message) || '解析失败'
          });
          // notifyError 是"告诉用户"的最后一步。它自己出问题（wx.showToast
          // 在异常设备上抛错等）不该再往外冒：那会让本函数返回的 Promise
          // 以 reject 收场——页面并不知道、也没人 catch，微信里就是一个
          // 未捕获的异步异常。**提示失败不等于流程失败。**
          this.safeNotify(err, 'onTxParseText');
          return null;
        }
      )
    );
  },

  /**
   * 安全地提示错误：`notifyError` 自身抛错时只记日志，不再往外冒。
   *
   * 为什么需要：`notifyError` 是"告诉用户"的最后一步，它内部调
   * `wx.showToast` / `wx.showModal`。这类调用在异常环境下会抛错，
   * 而它通常位于 Promise 的 rejection 处理器里——一抛就把整个 Promise 链
   * 变成未捕获的异步异常。**提示失败不等于流程失败**，所以这里兜住。
   *
   * `op` 必须传：线上埋点里 `op` 全是 `unknown` 时，只知道"出错了"、
   * 不知道"哪个操作出错了"，排查要翻代码猜（见 D-34）。
   */
  safeNotify(err, op) {
    try {
      notifyError(err, { op: op || 'unknown', page: 'todos' });
    } catch (e) {
      console.error('提示错误时又出错了', e);
    }
  },

  /**
   * 推进"当前这条通知"的状态。id 为空时（记录写入就失败了）静默跳过，
   * 避免产生悬空的状态写入。返回 Promise 供测试等待。
   */  settleNotice(status, extra) {
    const id = this.data.currentNoticeId;
    if (!id) return Promise.resolve();
    return store.setNoticeStatus(id, status, extra || {}).then(
      (r) => {
        if (!r || !r.ok) console.warn('通知状态未推进', r && r.reason);
        return r;
      },
      (err) => {
        console.warn('通知状态推进失败', err && err.message);
        return null;
      }
    );
  },

  /**
   * 记一条"通知"（用户这次上传的原始输入）并推进它的状态。
   *
   * ## 为什么要在解析时记
   *
   * 升级前，用户上传的原文/截图**完全不留存**：解析结果只活在 `txPlans`
   * 这个页面变量里，关掉面板就没了。于是"我上传过一张图，但它没变成待办"
   * 这件事用户永远无从知道，也无从补做。记成通知之后，通知待核对中心
   * 才能回答"我上传过什么、处理到哪一步"。
   *
   * ## 为什么失败只告警、不打扰用户
   *
   * 记录通知是**旁路可观测性**，不是用户任务本身。它写失败时用户的核心诉求
   * （把消息变成待办）并没有受影响，这时弹一个错误只会让人困惑。
   * 所以降级为 console.warn，并把当前 noticeId 置空——后续状态推进会
   * 因为找不到 id 而静默跳过，不会产生悬空写入。
   *
   * @returns {Promise<string>} 通知 id；记录失败时返回空串
   */
  trackNotice(input) {
    // 埋点：上传一次通知（阶段六）。只记**长度/大小**，不记内容 ——
    // 通知原文和截图里会有隐私信息，埋点不该把它带出设备。
    // 需要看内容时看 `notices`（本来就存在云上、用户知情）。
    const src = input || {};
    store.track('n_up', {
      kind: this.data.aiMode === 'image' ? 'image' : 'text',
      textLen: String(src.rawText || '').length,
      imageKB: 0 // 图片大小由 parseImage 侧算出来后再记，这里拿不到
    });
    return store.addNotice(Object.assign({
      sourceType: this.data.aiMode === 'image' ? 'image' : 'text',
      channel: 'manual'
    }, input)).then(
      (created) => {
        const id = (created && created._id) || '';
        this.setData({ currentNoticeId: id });
        if (!id) return '';
        // 状态推进失败同样不打扰用户：通知已记下，状态稍后可再推
        return store.setNoticeStatus(id, 'parsing').then(
          () => id,
          (err) => {
            console.warn('通知状态推进失败', err && err.message);
            return id;
          }
        );
      },
      (err) => {
        console.warn('通知记录写入失败，本次不记录原始输入', err && err.message);
        this.setData({ currentNoticeId: '' });
        return '';
      }
    );
  },

  /** 解析成功：跟历史待办对齐，生成预览。 */
  applyTxResult(res) {
    const today = dateUtil.today();
    const transactions = (res && res.transactions) || [];

    // 只拿未完成的待办做匹配：已勾掉的旧任务不该被新通知"续上"
    // 同时读一次课表：建待办时要把"关联课程名"换成稳定编号，
    // 否则用户给课程改名之后这条待办就再也找不回来了。
    return Promise.all([store.getTodos(), store.getCourses().catch(() => [])]).then((r) => {
      const todos = r[0];
      const courses = r[1] || [];
      const plans = txMatch.planUpdates(transactions, todos, {
        // 用户没有提供通知发布时间，因此告诉引擎"不知道"
        // ——这样有改动的匹配会降级为"需要确认"，而不是乱猜先后
        noticeAt: null,
        courses: courses
      });
      const summary = aiParse.buildTxSummaryView(plans);

      const views = summary.views || [];
      // 值得用户看一眼的条目：能勾选的，或"两条通知矛盾、需要你裁决"的。
      const worthShowing = views.filter(
        (v) => v.selectable || v.action === 'clarify' || v.action === 'conflict'
      ).length;
      // 真正抽到的**待办条数**。不计 clarify/conflict：那些是"需要用户判断"
      // 而不是已经成形的事务；更不计 ignore。通知中心显示"抽到 N 条待办"
      // 时，N 必须是用户实际能落库的条数，否则数字与待办列表对不上。
      const txCount = views.filter((v) => v.selectable).length;

      // 只有**真正无事可做**时才不打开面板，直接告诉用户。
      //
      // 判据是"有没有值得用户看一眼的条目"，而不是简单看 total 是否为 0。
      // 三种 action 的处置各不相同：
      //   - create/update/supplement/cancel：可勾选，应该打开面板让用户确认；
      //   - clarify/conflict：**不可勾选但要打开面板**——它是"两条通知互相矛盾，
      //     需要你决定"的意思，藏起来用户就永远不知道有冲突；
      //   - ignore/duplicate：无需用户做任何事，只有它们时打开面板毫无意义。
      // 旧代码用 total 判断，于是"只抽到 ignore"也会弹出一个全是灰条、
      // 一个都选不中的面板，用户点提交还被告知"请先勾选要处理的项"。
      if (!summary.total || !worthShowing) {
        this.setData({ txLoading: false });
        wx.showToast({ title: '没发现需要执行的事项', icon: 'none' });
        // 埋点：empty 与 failed 必须分开计数。
        // 两者在"成功率"口径里都是"没成功"，但含义相反：empty 是 AI 正确
        // 判断出"没事可做"，failed 才是服务出问题。合并计数会得出
        // "AI 失败率很高"的错误结论，进而去优化一个本来就正常的东西。
        store.track('n_parse', {
          status: 'empty',
          count: 0,
          source: (res && res.source) || 'ai',
          degraded: !!(res && res.degraded),
          ms: Date.now() - txStartedAt
        });
        // 抽不出事项是**正常结果**，不是失败：要如实记成 empty 而不是 failed，
        // 否则用户会以为"AI 没读出来"而反复重试一张本来就没有待办的图。
        // 必须 return 出去（而不是"发射后不管"），否则调用方 await
        // onTxParse() 会在状态落定之前就返回，通知中心显示的还是旧状态。
        return this.settleNotice('empty', {
          txCount: txCount,
          statusReason: '这次上传里没有需要执行的事项'
        });
      }

      // 埋点：漏斗第一层。抽到几条 + 其中几条可勾选 + 各有几条需要用户裁决。
      // `selectable` 与 `shown` 的差就是"AI 抽出来了但要用户自己判断"的量，
      // 这个比例高说明 AI 的匹配能力不足（而不是抽取能力不足）。
      const actionCount = (name) => views.filter((v) => v.action === name).length;
      store.track('n_panel', {
        shown: views.length,
        selectable: txCount,
        clarify: actionCount('clarify'),
        conflict: actionCount('conflict'),
        duplicate: actionCount('duplicate')
      });
      store.track('n_parse', {
        status: 'parsed',
        count: txCount,
        // 置信度分布：高/低档各几条。用于回答"AI 是不是只知道几条"。
        highConf: views.filter((v) => confLevelOf(v) === 'high').length,
        lowConf: views.filter((v) => confLevelOf(v) === 'low').length,
        source: (res && res.source) || 'ai',
        degraded: !!(res && res.degraded),
        ms: Date.now() - txStartedAt
      });

      // 记录抽到的条数（供通知中心展示"抽到 N 条，已落库 M 条"）
      this.setData({
        txLoading: false,
        txOpen: true,
        txPlans: plans,
        txViews: summary.views,
        txSummary: summary,
        txSource: (res && res.source) || 'ai',
        txDegraded: !!(res && res.degraded),
        txApplied: [],
        txSkipped: []
      });
      return this.settleNotice('parsed', {
        txCount: txCount,
        // 存一份**安全**快照，让用户从通知中心能回来继续核对。
        // sanitizePlansForStorage 会把 confirmed 一律归零（见其文件头说明），
        // 所以"从库里读回来的勾选状态"永远不可能被当成用户已确认。
        txSnapshot: noticeUtil.sanitizePlansForStorage(plans),
        statusReason: ''
      }).then(() => {
        wx.showToast({
          title: '识别到 ' + txCount + ' 条，请确认',
          icon: 'none'
        });
      });
    }).catch((err) => {
      this.setData({ txLoading: false });
      this.safeNotify(err, 'loadTxPreview');
    });
  },

  /** 勾选/取消勾选一条事务。 */
  onTxToggle(e) {
    const id = e.currentTarget.dataset.id;
    const plans = this.data.txPlans.map((p) => (
      p.planId === id ? Object.assign({}, p, { confirmed: !p.confirmed }) : p
    ));
    this.syncTxViews(plans);
  },

  /** 全选 / 全不选可执行的项。 */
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

  /** 把 plans 的确认状态同步回视图（保持两边一致，避免"勾了但没生效"）。 */
  syncTxViews(plans) {
    const summary = aiParse.buildTxSummaryView(plans);
    this.setData({ txPlans: plans, txViews: summary.views, txSummary: summary });
  },

  /**
   * 提交：只写用户勾选的那些。
   * 未勾选的一律不碰——这是"禁止大模型未经校验直接改数据库"的落点。
   *
   * 返回 Promise（同 onTxParse，为的是测试能等待落库完成后再断言）。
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
    // 把课表传下去：`buildPayload` 要用它把"关联课程名"换成稳定课程编号。
    // 读不到课表也要能提交——只是这条待办拿不到编号，退化成按名字关联。
    return store.getCourses().catch(() => [])
      .then((courses) => store.applyPlans(plans, {
        fallbackDate: this.data.selectedDate,
        courses: courses || []
      }))
      .then((r) => {
        const applied = (r.applied || []).length;
        const skipped = (r.skipped || []).length;
        // 埋点：漏斗第二层。三个数字的**差值**各说明一件事：
        //   chosen - applied   -> 校验拦下了几条（拦得多说明 AI 的产出不可直接用）
        //   selectable - chosen-> 用户主动放弃了几条（不信任 AI 的匹配）
        //   两者都算"AI 没帮上忙"，但修法完全不同，所以必须分开记。
        store.track('n_submit', {
          chosen: chosen.length,
          applied: applied,
          skipped: skipped
        });
        this.setData({
          txLoading: false,
          txApplied: r.applied || [],
          // 每条历史记录都带 id，撤销时直接用它
          txHistory: r.history || []
        });
        this.refresh();
        if (applied) {
          wx.showToast({ title: '已处理 ' + applied + ' 条', icon: 'success' });
        }
        if (skipped) {
          // 有没写进去的，如实说明，不能只报成功
          const reasons = (r.skipped || []).map((s) => s.reason).filter(Boolean);
          wx.showModal({
            title: '部分未能处理',
            content: '有 ' + skipped + ' 条没有写入：\n' + reasons.slice(0, 3).join('\n'),
            showCancel: false
          });
        }
        // 通知推进到 applied，并把"实际落库条数"写进去。
        // 注意用的是 applied（真正写进库的），不是 chosen（用户勾选的）：
        // 两者可能因校验失败而不等，通知中心显示的必须是真实结果，
        // 否则会出现"通知说 3 条已处理，待办里只有 2 条"这种自相矛盾。
        //
        // 放在最后并 return：不返回就变成"发射后不管"，调用方 await
        // onTxSubmit() 会在状态落定之前继续往下走；放在最后则是为了确保
        // 它是最后一次状态写入，不会被别的调用覆盖。
        return this.settleNotice('applied', {
          txCount: plans.length,
          appliedCount: applied,
          statusReason: skipped ? ('有 ' + skipped + ' 条未能写入') : ''
        });
      })
      .catch((err) => {
        this.setData({ txLoading: false });
        this.safeNotify(err, 'applyTxPlans');
        return null;
      });
  },

  /**
   * 反馈"这次识别错了"。
   *
   * 带上"原文"和"AI 抽出来的结果"，让用户不用凭记忆描述问题 ——
   * 反馈页会把两者一起显示，用户只需要指出哪里不对。
   * 这是阶段四把用户反馈接进评测体系的关键一环。
   */
  onTxFeedback() {
    const result = (this.data.txViews || []).map((v) => {
      const t = v.tx || v;
      return [t.title, t.date, t.time, t.place].filter(Boolean).join(' / ');
    }).filter(Boolean).join('\n');
    // 原文和结果都截断到 200 字：它们只是给用户看的参考，
    // 不是反馈的必填内容，不值得为完整性把 URL 撑爆。
    const raw = (this.data.txRawText || '').slice(0, 200);
    const resultShort = result.slice(0, 200);
    // 两段都塞进 aiResult（"AI 当时看到什么 / 抽出什么"），
    // 刻意**不**占用 userExpect —— 那一栏必须留给用户自己填，
    // 否则这条反馈就永远转不成可断言的评测用例。
    const snapshot = (raw ? '原文：' + raw + '\n' : '') +
      (resultShort ? 'AI 抽出的结果：\n' + resultShort : '');
    // 埋点：用户点了纠错入口。和 f_submit 分开，因为"点进来又退出去"
    // 说明反馈表单本身有问题（比如要求填太多），而不是 AI 没问题。
    store.track('f_open', { scene: 'txParse', from: 'txPanel' });
    wx.navigateTo({
      url: '/pages/feedback/feedback?scene=txParse&page=pages/todos/todos' +
        (this.data.currentNoticeId ? '&noticeId=' + this.data.currentNoticeId : '') +
        (snapshot ? '&aiResult=' + encodeURIComponent(snapshot) : '')
    });
  },

  /** 撤销刚刚执行的一条操作。 */
  onTxUndo(e) {
    const id = e.currentTarget.dataset.id;
    const rec = (this.data.txHistory || []).find((h) => h.id === id);
    if (!rec) {
      wx.showToast({ title: '找不到可撤销的记录', icon: 'none' });
      return;
    }
    wx.showModal({
      title: '撤销这次修改',
      content: rec.action === 'create'
        ? '将删除刚创建的「' + ((rec.snapshot && rec.snapshot.title) || '') + '」'
        : '将把「' + ((rec.snapshot && rec.snapshot.title) || '') + '」恢复为修改前的状态',
      success: (res) => {
        if (!res.confirm) return;
        store.undoRecord(rec).then(() => {
          // 埋点：撤销成功。stale 由 store 侧在"记录已过期/冲突"时另记一条。
          // 撤销率是 AI 准确度的**间接**度量：用户撤销得多，
          // 说明当时那次批量执行里混进了不该有的改动。
          store.track('n_undo', { scope: 'plan', count: 1 });
          this.setData({
            txHistory: (this.data.txHistory || []).filter((h) => h.id !== id),
            txApplied: (this.data.txApplied || []).filter((a) => a.id !== id)
          });
          this.refresh();
          wx.showToast({ title: '已撤销', icon: 'success' });
        }).catch((err) => {
          // 撤销被拦下（stale-undo）要单独记：它不是"用户操作失败"，
          // 而是"记录已经过期、撤销会覆盖别人的修改"——系统正确拦住了。
          if (err && err.kind === 'stale-undo') {
            store.track('n_undo', { scope: 'plan', count: 0, stale: true });
          }
          notifyError(err, { op: 'undoRecord', page: 'todos' });
        });
      }
    });
  },

  /** 关闭预览并清掉状态（避免下次打开看到上一次的结果）。 */
  onTxClose() {
    this.setData({
      txOpen: false,
      txPlans: [],
      txViews: [],
      txSummary: null,
      txApplied: [],
      txHistory: [],
      // 清掉当前通知 id，避免下一次解析前误推上一条的状态
      currentNoticeId: ''
    });
    // 刻意**不**把通知置为 dismissed：关掉面板只是"先不看"，
    // 通知仍然待核对，用户能从通知中心回来继续。
  },

  onShareAppMessage() {
    return {
      title: 'AI日程提醒 - 课程表 · 待办 · DDL 管理',
      path: '/pages/index/index'
    };
  }
});
