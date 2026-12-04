const store = require('../../services/store');
const subscribe = require('../../utils/subscribe');
const config = require('../../config');
const courseUtil = require('../../utils/course');
const { notifyError } = require('../../utils/error');

Page({
  data: {
    user: {},
    modeLabel: '本地演示模式',
    envId: '',
    semesterStart: '',
    totalWeeks: 20,
    dailyEnabled: false,
    dailyTime: '08:00',
    quickPhrases: [],
    newPhrase: '',
    version: config.APP_VERSION
  },

  onShow() {
    this.refresh();
  },

  refresh() {
    const user = store.getUser() || {};
    const semester = store.getSemester();
    this.setData({
      user,
      modeLabel: store.getMode() === 'cloud' ? '云开发模式' : '本地演示模式',
      envId: config.CLOUD_ENV,
      semesterStart: semester.startDate,
      totalWeeks: semester.totalWeeks,
      dailyEnabled: !!user.dailySummaryEnabled,
      dailyTime: user.dailyRemindTime || '08:00',
      quickPhrases: user.quickPhrases !== undefined ? user.quickPhrases : config.QUICK_PHRASES
    });
  },

  onChooseAvatar(e) {
    const tempPath = e.detail.avatarUrl;
    if (!tempPath) return;
    const finish = (url) => {
    store.saveUser({ avatarUrl: url }).then(() => this.refresh())
      .catch((err) => notifyError(err, { op: 'saveAvatar', page: 'mine' }));
    };
    if (store.getMode() === 'cloud' && wx.cloud) {
      const ext = tempPath.indexOf('.png') >= 0 ? 'png' : 'jpg';
      const cloudPath = 'avatars/' + Date.now() + '.' + ext;
      wx.cloud.uploadFile({ cloudPath, filePath: tempPath })
        .then((res) => finish(res.fileID))
        .catch(() => finish(tempPath));
    } else {
      finish(tempPath);
    }
  },

  // 昵称允许清空：原实现 `if (nickname)` 会让用户删不掉旧昵称。
  onNicknameInput(e) {
    store.saveUser({ nickname: (e.detail.value || '').trim() })
      .catch((err) => notifyError(err, { op: 'saveNickname', page: 'mine' }));
  },

  onSemesterChange(e) {
    store.saveSemester({ startDate: e.detail.value });
    this.refresh();
  },

  onWeeksInput(e) {
    let weeks = Number(e.detail.value);
    if (!weeks || weeks < 4) weeks = 4;
    if (weeks > 52) weeks = 52;
    store.saveSemester({ totalWeeks: weeks });
    this.refresh();
  },

  onDailySwitch(e) {
    const enabled = e.detail.value;
    if (enabled) {
      if (!config.TEMPLATE_IDS.daily) {
        wx.showModal({
          title: '未配置模板',
          content: '请先在小程序后台申请订阅消息模板，并填入 config.js 的 TEMPLATE_IDS.daily',
          showCancel: false
        });
        this.refresh();
        return;
      }
      // 必须检查授权结果：用户点"拒绝"时 requestSubscribe 也会 resolve，
      // 原实现不看结果就把开关置为已开启，导致"显示已开启却永远收不到消息"。
      subscribe.requestSubscribe(config.TEMPLATE_IDS.daily).then((sub) => {
        if (!sub || !sub.accepted) {
          this.refresh();
          wx.showToast({ title: '未授权，每日摘要无法发送', icon: 'none', duration: 2500 });
          return;
        }
        store.saveUser({ dailySummaryEnabled: true }).then(() => {
          this.refresh();
          wx.showToast({
            title: '已开启，注意订阅消息为一次性授权',
            icon: 'none',
            duration: 2500
          });
      }).catch((err) => notifyError(err, { op: 'enableDailySummary', page: 'mine' }));
      });
    } else {
      store.saveUser({ dailySummaryEnabled: false }).then(() => this.refresh())
        .catch((err) => notifyError(err, { op: 'disableDailySummary', page: 'mine' }));
    }
  },

  onDailyTimeChange(e) {
    const time = e.detail.value;
    store.saveUser({ dailyRemindTime: time }).then(() => {
      this.refresh();
      wx.showToast({ title: '已保存提醒时间', icon: 'success' });
      }).catch((err) => notifyError(err, { op: 'saveDailyTime', page: 'mine' }));
  },

  // ---------- 常用短语管理 ----------
  onPhraseInput(e) {
    this.setData({ newPhrase: e.detail.value });
  },

  addPhrase() {
    const phrase = (this.data.newPhrase || '').trim();
    if (!phrase) {
      wx.showToast({ title: '请输入短语', icon: 'none' });
      return;
    }
    if (phrase.length > 12) {
      wx.showToast({ title: '最多 12 个字', icon: 'none' });
      return;
    }
    const list = (this.data.quickPhrases || []).slice();
    if (list.indexOf(phrase) >= 0) {
      wx.showToast({ title: '该短语已存在', icon: 'none' });
      return;
    }
    if (list.length >= 20) {
      wx.showToast({ title: '最多 20 个短语', icon: 'none' });
      return;
    }
    list.push(phrase);
    store.saveUser({ quickPhrases: list }).then(() => {
      this.setData({ newPhrase: '', quickPhrases: list });
      wx.showToast({ title: '已添加', icon: 'success' });
      }).catch((err) => notifyError(err, { op: 'addPhrase', page: 'mine' }));
  },

  removePhrase(e) {
    const idx = e.currentTarget.dataset.index;
    const list = (this.data.quickPhrases || []).slice();
    list.splice(idx, 1);
    store.saveUser({ quickPhrases: list }).then(() => {
      this.setData({ quickPhrases: list });
      }).catch((err) => notifyError(err, { op: 'removePhrase', page: 'mine' }));
  },

  copyTemplate() {
    wx.setClipboardData({
      data: courseUtil.CSV_TEMPLATE,
      success: () => wx.showToast({ title: '模板已复制', icon: 'success' })
    });
  },

  reloadUser() {
    store.login().then(() => {
      this.refresh();
      wx.showToast({ title: '已刷新', icon: 'success' });
    });
  },

  goLegal() {
    wx.navigateTo({ url: '/pages/legal/legal' });
  },

  /** 操作记录：AI 改过什么、依据是什么、能不能撤销（阶段四）。 */
  goAudit() {
    wx.navigateTo({ url: '/pages/audit/audit' });
  },

  /**
   * 重新授权提醒：补充 1 条订阅消息额度。
   *
   * 为什么需要这个入口
   * ----------------
   * 微信「一次性订阅消息」是**授权一次只能发一条**，而且更严的是：
   * **一次用户点击手势只能成功调用一次 `wx.requestSubscribeMessage`**
   * （第二次会 fail: "can only be invoked by user TAP gesture."）。
   *
   * 两者叠加 → **一次点击最多补 1 条额度。**
   *
   * 真机实测（2026-12-04）：原来这里传 3 想一次补 3 条，实际只弹了 1 次窗、
   * 只补到 1 条 —— 循环的第 2、3 次被微信静默拒绝。
   *
   * 所以现在的做法是：**一次点击补 1 条，并明确告诉用户可以连点。**
   * 不假装能一次补 3 条（那只会让用户以为额度够了，到期却收不到提醒）。
   *
   * ⚠️ 微信要求 requestSubscribeMessage 必须在用户点击后**立即**调用，
   *    中间不能 await 任何异步操作，否则弹窗会被拦截。
   */
  renewRemindAuth() {
    if (!config.TEMPLATE_IDS.deadline) {
      wx.showModal({
        title: '未配置模板',
        content: '请先在小程序后台申请订阅消息模板，并填入 config.js 的 TEMPLATE_IDS.deadline',
        showCancel: false
      });
      return;
    }
    if (store.getMode() !== 'cloud') {
      wx.showToast({ title: '未连接云环境，无法授权', icon: 'none' });
      return;
    }

    subscribe.requestSubscribe(config.TEMPLATE_IDS.deadline).then((sub) => {
      // 关键：用户点"拒绝"时 requestSubscribe 也会 resolve，必须看结果
      if (!sub || !sub.granted) {
        wx.showToast({ title: '未获得授权，提醒仍无法发送', icon: 'none', duration: 2500 });
        return;
      }
      wx.showModal({
        title: '已补充 1 条提醒额度',
        content: '微信规定一次点击只能授权 1 条提醒。\n'
          + '还需要更多的话，再点几次「补充额度」即可。',
        showCancel: false
      });
    }).catch((err) => notifyError(err, { op: 'renewRemindAuth', page: 'mine' }));
  },

  /** 反馈纠错：识别结果不对时告诉我们在哪一步错了（阶段四）。 */
  goFeedback() {
    wx.navigateTo({ url: '/pages/feedback/feedback' });
  },

  runEnvCheck() {
    const steps = [];
    const push = (ok, msg) => steps.push((ok ? '✓ ' : '✗ ') + msg);

    if (!config.CLOUD_ENV) {
      push(false, 'config.js 未配置 CLOUD_ENV，当前为本地演示模式，数据不上云');
      wx.showModal({ title: '环境自检结果', content: steps.join('\n'), showCancel: false });
      return;
    }

    push(true, 'CLOUD_ENV 已配置：' + config.CLOUD_ENV);
    wx.showLoading({ title: '检测中…', mask: true });

    wx.cloud.callFunction({ name: 'login' })
      .then(() => {
        push(true, '提醒服务连接正常');
        const db = wx.cloud.database();
        // 这里只列**客户端真正会读写的**集合。
        //
        // ⚠️ `ai_quota` 曾经在这个列表里，**已经移出**。原因是它的正确权限是
        //   「仅管理端可读写」——它是服务端额度账本，客户端不该有任何权限。
        //   而 `count()` 是客户端读，权限设对之后这一项**必然失败**，
        //   于是自检会一直显示"数据集合 ai_quota 异常"，把**权限配对了**误报成故障。
        //   这是"检查手段依赖被检查对象"的典型错误。
        //
        //   `ai_quota` 的存在性由**云函数侧**的 aiParse 自检负责
        //   （它走管理端凭据，不受集合权限影响），那才是正确的位置。
        //
        // 新加的 notices / feedback / track 是客户端会写的集合（埋点、通知、反馈）。
        //   把它们列进来是有意义的：它们的正确权限是「仅创建者可读写」，
        //   而**权限配错时写入会静默失败**（flushTrack 会把事件放回缓冲重试，
        //   界面完全看不出异常）。自检是唯一能提前发现这件事的地方。
        const names = ['users', 'courses', 'todos', 'deadlines', 'notices', 'feedback', 'track'];
        return Promise.all(names.map((n) =>
          db.collection(n).count().then(() => true).catch(() => false)
        )).then((oks) => {
          oks.forEach((ok, i) => push(ok, '数据集合 ' + names[i] + (ok ? ' 正常' : ' 异常，请稍后再试')));
        });
      })
      .catch((err) => push(false, '提醒服务连接失败：' + (err.errMsg || err.message)))
      .then(() => {
        wx.hideLoading();
        wx.showModal({ title: '环境自检结果', content: steps.join('\n'), showCancel: false });
      });
  },

  onShareAppMessage() {
    return {
      title: 'AI日程提醒 - 课程表 · 待办 · DDL 管理',
      path: '/pages/index/index'
    };
  }
});
