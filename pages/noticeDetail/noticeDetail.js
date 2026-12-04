/**
 * 通知详情：回看一次上传的原文/截图，看它的处理状态，并继续处理。
 *
 * 这一页的定位是"核对"而不是"编辑"：它显示原始输入与状态，
 * 让用户确认 AI 有没有抽错。真正的字段修改仍然在待办页的核对面板里做，
 * 因为那里有完整的差异对比与撤销链路。
 */
const store = require('../../services/store');
const noticeUtil = require('../../utils/notice');
const { notifyError } = require('../../utils/error');

/**
 * 一条通知从创建到现在过了多少小时（埋点用）。
 *
 * 返回整数（埋点字段只接受非负整数，小数会被 store.track 截断）。
 * 时间字段是 Date 或 ISO 字符串两种情况都会出现 —— 云数据库返回 Date，
 * 经本地存储往返后变成字符串，所以这里两种都接。
 */
function ageOf(notice) {
  const t = (notice && notice.createdAt) || 0;
  const ms = t instanceof Date ? t.getTime() : new Date(t).getTime();
  if (!isFinite(ms)) return 0;
  const diff = Date.now() - ms;
  return diff > 0 ? Math.round(diff / 3600000) : 0;
}

const TONE = {
  uploaded: 'todo', parsing: 'todo', parsed: 'todo', reviewing: 'todo',
  failed: 'danger', applied: 'done', empty: 'muted', dismissed: 'muted'
};

Page({
  data: {
    id: '',
    notice: null,
    statusLabel: '',
    tone: 'muted',
    hint: '',
    timeLabel: '',
    // 用户能不能重新解析（失败或已忽略的通知可以）
    canRetry: false,
    loading: false,
    loadFailed: false,
    notFound: false,
    // 终态的通知不能重试
    isTerminal: false
  },

  onLoad(query) {
    const id = (query && query.id) || '';
    this.setData({ id: id });
    this.refresh();
  },

  refresh() {
    const id = this.data.id;
    if (!id) {
      // 没有 id 说明是从错误入口进来的。如实告诉用户，而不是转圈或报错。
      this.setData({ notFound: true, loadFailed: false, loading: false });
      return Promise.resolve();
    }
    store.clearReadError();
    this.setData({ loading: true });
    return store.getNotice(id)
      .then((n) => {
        const failed = !!store.takeReadError();
        if (!n) {
          this.setData({ notFound: true, notice: null, loadFailed: false, loading: false });
          return;
        }
        const status = n.status || 'uploaded';
        this.setData({
          notice: n,
          statusLabel: noticeUtil.statusLabel(status),
          tone: TONE[status] || 'muted',
          hint: noticeUtil.nextActionHint(status, n.txCount),
          timeLabel: this.timeLabel(n.createdAt),
          canRetry: status === 'failed' || status === 'dismissed' || status === 'empty',
          isTerminal: noticeUtil.isTerminal(status),
          notFound: false,
          loadFailed: failed,
          loading: false
        });
      })
      .catch((err) => {
        store.clearReadError();
        this.setData({ loadFailed: true, loading: false });
        notifyError(err, { op: 'loadNotice', page: 'noticeDetail' });
      });
  },

  timeLabel(v) {
    if (!v) return '';
    const d = v instanceof Date ? v : new Date(v);
    const t = d.getTime();
    if (Number.isNaN(t)) return '';
    const p = (x) => (x < 10 ? '0' + x : '' + x);
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
      + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  },

  /**
   * 重新解析。
   *
   * 这里只把状态推回 `parsing` 并跳回待办页——**实际的重新解析必须由用户在
   * 待办页触发**，因为那条链路要经过"预览 → 逐条确认 → confirmed 硬闸"三层
   * 校验才能落库。在这一页直接调 AI 并写库会绕开那三层，违反
   * "大模型不得未经校验直接修改数据库"的约束。
   */
  onRetry() {
    const n = this.data.notice;
    if (!n) return;
    wx.showModal({
      title: '重新解析',
      content: '将回到待办页，重新上传同样的一段内容来解析。\n'
        + '为保证安全，AI 的结果必须由你逐条核对后才会写入待办。',
      confirmText: '去待办页',
      success: (res) => {
        if (!res.confirm) return;
        // 把原文带回待办页，并让待办页把这条通知接上（currentNoticeId），
        // 这样用户重新解析后，状态推进落在**同一条**通知上，
        // 而不是又生出一条新的待核对记录。
        const g = typeof getApp === 'function' ? getApp() : null;
        if (g && g.globalData) g.globalData.pendingResumeNoticeId = n._id;
        // 先如实把状态推回"待解析"，让通知中心反映"用户又要处理它了"。
        // 状态推进失败不阻断跳转——用户的目的地是待办页。
        store.setNoticeStatus(n._id, 'parsing').then((r) => {
          if (!r.ok) console.warn('通知状态推进被拒绝', r.reason);
          // 埋点：用户从收集箱里选择"重试"。和"忽略"分开计 ——
          // 重试率衡量的是"AI 第一次没抽对"的严重程度（用户愿意再试一次），
          // 忽略率衡量的是"这条根本不值得处理"。两者相加才是这个入口的真实使用情况。
          store.track('n_review', { action: 'retry', ageHours: ageOf(n) });
          wx.switchTab({ url: '/pages/todos/todos' });
        }).catch(() => {
          store.track('n_review', { action: 'retry', ageHours: ageOf(n) });
          wx.switchTab({ url: '/pages/todos/todos' });
        });
      }
    });
  },

  /** 忽略这条通知（终态，不再计入待核对）。 */
  onDismiss() {
    const n = this.data.notice;
    if (!n) return;
    wx.showModal({
      title: '忽略这条通知',
      content: '忽略后它不再出现在待核对里。已经生成的待办不受影响。',
      success: (res) => {
        if (!res.confirm) return;
        store.setNoticeStatus(n._id, 'dismissed').then((r) => {
          if (!r.ok) {
          notifyError(new Error(r.reason || '忽略失败'), { op: 'dismissNotice', page: 'noticeDetail' });
            return;
          }
          // 埋点：忽略。ageHours 说明"用户隔了多久才来看这条" ——
          // 如果这个数普遍很大，说明待核对中心的通知没有及时推到用户面前。
          store.track('n_review', { action: 'ignore', ageHours: ageOf(n) });
          wx.showToast({ title: '已忽略', icon: 'success' });
          this.refresh();
        }).catch((err) => notifyError(err, { op: 'dismissNotice', page: 'noticeDetail' }));
      }
    });
  },

  /**
   * 继续核对：把这条通知的事务快照重新打开成待办页的核对面板。
   *
   * switchTab 无法携带参数，所以把 id 放进 globalData，由待办页的
   * `onShow` -> `resumeNotice` 消费。这是本页能真正做到"接着上次继续"的
   * 唯一路径——否则用户点进来只能看到一个状态，核对工作等于从头再来。
   */
  onGoTodos() {
    const n = this.data.notice;
    if (n && n._id) {
      const g = typeof getApp === 'function' ? getApp() : null;
      if (g && g.globalData) g.globalData.pendingResumeNoticeId = n._id;
    }
    wx.switchTab({ url: '/pages/todos/todos' });
  },

  onPreviewImage() {
    const n = this.data.notice;
    if (!n) return;
    // 优先用云存储 fileID（长期有效）；只有本地临时路径时也试一次，
    // 失效会静默失败——所以文案里不承诺"一定能看"
    const src = n.imageFileID || n.imageTempPath;
    if (!src) {
      wx.showToast({ title: '这条通知没有附图片', icon: 'none' });
      return;
    }
    wx.previewImage({ urls: [src], current: src });
  }
});
