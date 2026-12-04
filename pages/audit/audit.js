const store = require('../../services/store');
const audit = require('../../utils/audit');
const { notifyError } = require('../../utils/error');

/**
 * 操作记录：AI 到底改过什么。
 *
 * 数据来源是 `todos.history`（每次 AI 改动都会追加一条，见 utils/txMatch.js
 * 的 makeHistoryEntry）。在此之前这份数据只有一个转瞬即逝的撤销按钮在用，
 * 关掉面板就再也看不见了 —— 用户没法回答"这条待办怎么变成现在这样的"。
 */
Page({
  data: {
    // 视图模式：'log' 最近改动列表 / 'detail' 某条任务的完整时间线
    mode: 'log',
    changeLog: [],
    total: 0,
    undoable: 0,
    timeline: null,
    detailTitle: '',
    detailTodo: null,
    loading: true,
    // 读失败与"真的没有记录"必须区分开：否则环境故障会被显示成
    // "还没有 AI 改动记录"，用户会以为数据丢了
    loadFailed: false,
    undoing: false
  },

  onLoad() {
    this.refresh();
  },

  onShow() {
    // 从待办页返回时可能又产生了新的改动，重新拉一次
    if (!this.data.loading) this.refresh();
  },

  refresh() {
    store.clearReadError();
    this.setData({ loading: true });
    return store.getTodos()
      .then((todos) => {
        const failed = !!store.takeReadError();
        const log = audit.buildChangeLog(todos || []);
        this.setData({
          changeLog: log.items,
          total: log.total,
          undoable: log.undoable,
          loading: false,
          loadFailed: failed
        });
      })
      .catch((err) => {
        store.clearReadError();
        this.setData({ loading: false, loadFailed: true });
        notifyError(err, { op: 'loadAudit', page: 'audit' });
      });
  },

  /** 点开一条改动，看它的完整时间线。 */
  openDetail(e) {
    const todoId = e.currentTarget.dataset.id;
    const item = this.data.changeLog.filter((x) => x.todoId === todoId)[0];
    if (!item || !item.todo) return;
    const timeline = audit.buildTimeline(item.todo);
    this.setData({
      mode: 'detail',
      detailTodo: item.todo,
      detailTitle: item.title,
      timeline: timeline
    });
  },

  backToLog() {
    this.setData({ mode: 'log', timeline: null, detailTodo: null });
  },

  /**
   * 撤销某一步。
   *
   * 只有最新一步可撤销（`audit.buildTimeline` 已经判过），这里再确认一次意图：
   * 撤销会改数据，不该因为一次误触就发生。
   */
  onUndo(e) {
    const stepIndex = Number(e.currentTarget.dataset.index);
    const todo = this.data.detailTodo;
    const timeline = this.data.timeline;
    if (!todo || !timeline || this.data.undoing) return;
    const step = timeline.events.filter((x) => x.index === stepIndex)[0];
    if (!step) return;
    if (!step.undoable) {
      wx.showToast({ title: step.undoReason || '这一步不能撤销', icon: 'none' });
      return;
    }
    wx.showModal({
      title: '撤销这一步',
      content: '将把这条待办恢复成这一步之前的样子。',
      success: (res) => {
        if (!res.confirm) return;
        this.doUndo(todo, step);
      }
    });
  },

  doUndo(todo, step) {
    this.setData({ undoing: true });
    const history = (todo.history || []).slice(0, step.index + 1);
    return store.undoRecord({ id: todo._id, history: history })
      .then(() => {
        this.setData({ undoing: false });
        wx.showToast({ title: '已撤销', icon: 'success' });
        // 撤销本身也是一次变更，历史里会多一条；重新拉取才能看到真实结果
        return this.refresh().then(() => this.backToLog());
      })
      .catch((err) => {
        this.setData({ undoing: false });
        // stale-undo 是可预期的"已经被改过"，说清楚而不是笼统报错
        if (err && err.kind === 'stale-undo') {
          wx.showToast({ title: err.message || '这一步已被覆盖', icon: 'none' });
          return null;
        }
        notifyError(err, { op: 'undoStep', page: 'audit' });
        return null;
      });
  },

  goTodos() {
    wx.switchTab({ url: '/pages/todos/todos' });
  }
});
