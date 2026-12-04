/**
 * 通知待核对中心：列出用户上传过的每一条通知（文字/截图）及其处理状态。
 *
 * ## 这一页解决什么问题
 *
 * 升级前，「上传的通知」完全没有留存：解析结果只活在待办页的内存里，
 * 关掉面板就没了。于是用户无法回看"我当时上传了什么"，也无从知道
 * "我上传过一张图，但它没变成待办"。
 *
 * 这一页把每条上传变成**有状态、能回看、能继续处理**的记录。
 *
 * ## 为什么要区分"无待办"和"解析失败"
 *
 * 两者在用户眼里都是"没变成待办"，但含义完全相反：
 *   - `empty`  这张图里确实没有待办（AI 判断过了）——不用再试
 *   - `failed` 我们没能读出来（图片模糊/服务不可用）——应该重试
 * 混在一起会让用户以为 AI 判断过了，其实是白跑一趟，也不会去重试。
 */
const store = require('../../services/store');
const noticeUtil = require('../../utils/notice');
const { notifyError } = require('../../utils/error');

/**
 * 一条通知从上传到现在隔了多少小时（阶段六埋点用）。
 *
 * 返回非负整数（埋点数值字段不接受小数与负数）。
 * `createdAt` 可能是 Date（云数据库直出）或 ISO 字符串（本地存储往返后），
 * 两种都要接住。
 */
function ageHoursOf(notice) {
  const t = (notice && notice.createdAt) || 0;
  const ms = t instanceof Date ? t.getTime() : new Date(t).getTime();
  if (!isFinite(ms)) return 0;
  const diff = Date.now() - ms;
  return diff > 0 ? Math.round(diff / 3600000) : 0;
}

// 状态 -> 视觉分类，供 WXML 上色。不直接用状态名当 class，
// 因为状态的取值将来可能增加，而视觉分类只有几个。
const TONE = {
  uploaded: 'todo',
  parsing: 'todo',
  parsed: 'todo',
  reviewing: 'todo',
  failed: 'danger',
  applied: 'done',
  empty: 'muted',
  dismissed: 'muted'
};

Page({
  data: {
    notices: [],
    pendingCount: 0,
    loading: false,
    loadFailed: false,
    // 是否只看待核对
    onlyPending: false
  },

  onShow() {
    this.refresh();
  },

  refresh() {
    store.clearReadError();
    this.setData({ loading: true });
    return store.getNotices()
      .then((list) => {
        const failed = !!store.takeReadError();
        this.setData({
          notices: this.decorate(list),
          pendingCount: (list || []).filter((n) => noticeUtil.isPending(n.status)).length,
          loadFailed: failed,
          loading: false
        });
      })
      .catch((err) => {
        store.clearReadError();
        this.setData({ loadFailed: true, loading: false });
        notifyError(err, { op: 'loadNotices', page: 'notices' });
      });
  },

  /** 给每条通知补上界面需要的展示字段（状态中文、时间、来源描述）。 */
  decorate(list) {
    return (list || []).map((n) => {
      const status = n.status || 'uploaded';
      return Object.assign({}, n, {
        statusLabel: noticeUtil.statusLabel(status),
        tone: TONE[status] || 'muted',
        hint: noticeUtil.nextActionHint(status, n.txCount),
        timeLabel: this.timeLabel(n.createdAt),
        // 图片通知在列表里只显示一句"截图"，不显示本地临时路径
        // （临时路径对用户没有意义，而且失效后是死链）
        previewText: n.sourceType === 'image'
          ? '截图' + (n.txCount ? '（' + n.txCount + ' 条待办）' : '')
          : (n.rawText || '（空内容）')
      });
    });
  },

  /** 相对时间：今天的显示时刻，更早的显示日期。 */
  timeLabel(v) {
    if (!v) return '';
    const d = v instanceof Date ? v : new Date(v);
    const t = d.getTime();
    if (Number.isNaN(t)) return '';
    const p = (x) => (x < 10 ? '0' + x : '' + x);
    const now = new Date();
    const sameDay = d.getFullYear() === now.getFullYear()
      && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    if (sameDay) return '今天 ' + p(d.getHours()) + ':' + p(d.getMinutes());
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 '
      + p(d.getHours()) + ':' + p(d.getMinutes());
  },

  onTogglePending() {
    this.setData({ onlyPending: !this.data.onlyPending });
  },

  onOpen(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    // 埋点：用户在收集箱里点开了某条通知。
    // `ageHours`（这条通知从上传到现在隔了多久）是这一页最该看的数字：
    // 如果它普遍很大，说明"待核对"这件事没有被及时推到用户面前，
    // 而待核对积压会直接让 AI 抽出来的待办烂在收集箱里。
    const row = (this.data.notices || []).filter((n) => n && n._id === id)[0];
    store.track('n_review', { action: 'view', ageHours: ageHoursOf(row) });
    wx.navigateTo({ url: '/pages/noticeDetail/noticeDetail?id=' + id });
  },

  onGoTodos() {
    wx.switchTab({ url: '/pages/todos/todos' });
  }
});
