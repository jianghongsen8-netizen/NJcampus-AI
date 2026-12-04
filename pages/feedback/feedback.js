const store = require('../../services/store');
const feedback = require('../../utils/feedback');
const config = require('../../config');
const { notifyError } = require('../../utils/error');

/**
 * 反馈 / 纠错。
 *
 * 这不是"意见箱"，定位是 **AI 评测体系的真实数据来源**：
 * 每条反馈都会带上"AI 当时给出的结果"和"用户认为正确的样子"，
 * 可以经 `feedback.toEvalCase` 直接变成回归用例。
 *
 * 因此表单里"你认为正确的结果是什么"这一栏很重要 —— 没填这条反馈
 * 就只能当定性线索，转不成可断言的用例。
 */
Page({
  data: {
    scenes: [],
    issues: [],
    scene: '',
    issue: '',
    text: '',
    userExpect: '',
    // 来源上下文：从哪个页面、哪条通知/待办点进来的
    sourceNoticeId: '',
    sourceTodoId: '',
    sourcePage: '',
    aiResult: '',
    submitting: false,
    // 提交结果面板
    done: false,
    savedLocally: false,
    // 已有反馈的汇总（"AI 最常错在哪"）
    summary: null
  },

  onLoad(query) {
    const q = query || {};
    const scenes = Object.keys(feedback.SCENES).map((k) => ({
      key: k,
      label: feedback.SCENES[k].label,
      hint: feedback.SCENES[k].hint
    }));
    const issues = Object.keys(feedback.ISSUE_KINDS).map((k) => ({
      key: k,
      label: feedback.ISSUE_KINDS[k].label,
      hint: feedback.ISSUE_KINDS[k].hint
    }));
    this.setData({
      scenes: scenes,
      issues: issues,
      scene: feedback.SCENES[q.scene] ? q.scene : '',
      // 有问题描述时默认选中"其它"，避免用户被逼着选一个不准确的分类
      issue: feedback.ISSUE_KINDS[q.issue] ? q.issue : '',
      sourceNoticeId: q.noticeId || '',
      sourceTodoId: q.todoId || '',
      sourcePage: q.page || '',
      // 调用方可以把 AI 当时的结果直接带进来（例如识别课表的结果）
      aiResult: q.aiResult ? decodeURIComponent(q.aiResult) : ''
    });
    this.loadSummary();
  },

  loadSummary() {
    store.getFeedbackSummary()
      .then((s) => this.setData({ summary: s }))
      .catch(() => this.setData({ summary: null }));
  },

  onSceneTap(e) {
    this.setData({ scene: e.currentTarget.dataset.key });
  },

  onIssueTap(e) {
    this.setData({ issue: e.currentTarget.dataset.key });
  },

  onTextInput(e) {
    this.setData({ text: e.detail.value });
  },

  onExpectInput(e) {
    this.setData({ userExpect: e.detail.value });
  },

  /** 提交。写入失败也不丢反馈（store 会回落本地存储）。 */
  submit() {
    if (this.data.submitting) return;
    if (!this.data.scene) {
      wx.showToast({ title: '请先选择出问题的环节', icon: 'none' });
      return;
    }
    if (!this.data.issue) {
      wx.showToast({ title: '请选择问题的大致类型', icon: 'none' });
      return;
    }
    this.setData({ submitting: true });
    const input = {
      scene: this.data.scene,
      issue: this.data.issue,
      text: this.data.text,
      aiResult: this.data.aiResult,
      userExpect: this.data.userExpect,
      source: {
        noticeId: this.data.sourceNoticeId,
        todoId: this.data.sourceTodoId,
        page: this.data.sourcePage
      },
      appVersion: config.APP_VERSION
    };
    return store.addFeedback(input)
      .then((r) => {
        store.track('f_submit', this.feedbackTrackFields({
          ok: !!(r && r.ok),
          // 区分"真的进云了"和"只落在本机"。只看 ok 会把本地回落也当成成功，
          // 那就是把仅完成代码配置的功能标记成真实上线成功。
          savedLocally: !!(r && r.savedLocally)
        }));
        this.setData({
          submitting: false,
          done: true,
          savedLocally: !!(r && r.savedLocally)
        });
        this.loadSummary();
      })
      .catch((err) => {
        // 走到这里说明连本地回落都失败了，如实告诉用户而不是假装成功
        store.track('f_submit', this.feedbackTrackFields({ ok: false, savedLocally: false }));
        this.setData({ submitting: false });
        notifyError(err, { op: 'addFeedback', page: 'feedback' });
      });
  },

  /**
   * 组装 `f_submit` 的埋点字段（阶段六）。
   *
   * 抽成方法是为了让成功/失败两条路径**用同一份字段表** —— 分头手写的话，
   * 早晚会出现"成功路径记了 scene、失败路径忘了"，而失败路径恰恰是最需要
   * 知道"用户在哪一步失败"的那一半数据。
   *
   * 为什么 `scene` / `issue` 要用条件展开而不是直接传：
   * 它们是**枚举字段**，而 `utils/track.js` 对非法枚举值的处理是**丢掉整条事件**。
   * 从 URL 进来时 `scene` 可能是空串（见 onLoad 的校验），直接传空串会让
   * 这条反馈的埋点整条消失。不传这个字段则事件照常记下，只是少了分类维度。
   * 这一点是实测踩出来的（阶段六初始版本确实整条丢过）。
   */
  feedbackTrackFields(extra) {
    const fields = Object.assign({
      // 有没有填"正确应该是什么"决定了这条反馈**能不能转成评测用例**
      // （见 utils/feedback.js 的 toEvalCase），所以这个比例要能算出来
      hasExpect: !!String(this.data.userExpect || '').trim(),
      hasText: !!String(this.data.text || '').trim()
    }, extra || {});
    if (this.data.scene) fields.scene = this.data.scene;
    if (this.data.issue) fields.issue = this.data.issue;
    return fields;
  },

  /** 再反馈一条。 */
  again() {
    this.setData({ done: false, text: '', userExpect: '', issue: '', savedLocally: false });
  },

  goAudit() {
    wx.navigateTo({ url: '/pages/audit/audit' });
  }
});
