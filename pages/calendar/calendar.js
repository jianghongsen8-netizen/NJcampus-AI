const store = require('../../services/store');
const dateUtil = require('../../utils/date');
const subscribe = require('../../utils/subscribe');
const config = require('../../config');
const { notifyError } = require('../../utils/error');

const REMIND_OPTIONS = [
  { key: 'due', label: '到期时' },
  { key: '1hour', label: '提前 1 小时' },
  { key: '1day', label: '提前 1 天' }
];

Page({
  data: {
    year: 0,
    month: 0,
    monthLabel: '',
    weekdayHead: ['日', '一', '二', '三', '四', '五', '六'],
    cells: [],
    selectedDate: '',
    deadlines: [],
    allDeadlines: [],
    showForm: false,
    isEdit: false,
    form: { id: '', title: '', date: '', time: '', note: '', place: '', remindNodes: [], remindMap: {} },
    remindOptions: REMIND_OPTIONS,
    // 保存中标志：防快速连点造成重复 DDL 与重复授权，见 saveDeadline
    saving: false,
    // 数据加载失败标志。读失败时 store 返回空数组，若不区分，
    // 页面会把"云环境/网络故障"显示成"这一天没有 DDL"——
    // 对提醒类工具这是最危险的误导：用户会以为提醒已生效而错过截止时间。
    loadFailed: false,
    loading: false
  },

  onShow() {
    if (!this.data.selectedDate) {
      const now = new Date();
      this.setData({
        selectedDate: dateUtil.today(),
        year: now.getFullYear(),
        month: now.getMonth()
      });
    }
    this.refresh();
  },

  refresh() {
    // 先清掉上次的失败标记，再读；读完后取一次本次是否失败
    store.clearReadError();
    this.setData({ loading: true });
    store.getDeadlines().then((list) => {
      const failed = !!store.takeReadError();
      this.setData({ allDeadlines: list, loadFailed: failed, loading: false });
      this.buildCalendar();
      this.loadSelected();
    }).catch((err) => {
      // 走到这里说明取数链路本身的异常，同样要如实告诉用户
      store.clearReadError();
      this.setData({ loadFailed: true, loading: false });
        notifyError(err, { op: 'loadDeadlines', page: 'calendar' });
    });
  },

  prevMonth() {
    let m = this.data.month - 1;
    let y = this.data.year;
    if (m < 0) {
      m = 11;
      y--;
    }
    this.setData({ year: y, month: m });
    this.buildCalendar();
  },

  nextMonth() {
    let m = this.data.month + 1;
    let y = this.data.year;
    if (m > 11) {
      m = 0;
      y++;
    }
    this.setData({ year: y, month: m });
    this.buildCalendar();
  },

  buildCalendar() {
    const countMap = {};
    this.data.allDeadlines.forEach((d) => {
      if (!d.completed && d.dueDate) {
        countMap[d.dueDate] = (countMap[d.dueDate] || 0) + 1;
      }
    });
    const cells = dateUtil.monthGrid(this.data.year, this.data.month).map((c) => {
      if (!c) return null;
      const n = countMap[c.date] || 0;
      const dots = [];
      for (let i = 0; i < Math.min(n, 3); i++) dots.push(i);
      return {
        date: c.date,
        day: c.day,
        isToday: c.date === dateUtil.today(),
        isSelected: c.date === this.data.selectedDate,
        dots
      };
    });
    this.setData({ monthLabel: this.data.year + '年' + (this.data.month + 1) + '月', cells });
  },

  onSelectDay(e) {
    // 空值守卫：日期是整页的上下文（标题、列表过滤都靠它），
    // 一旦被设成 undefined，页面会显示" 的 DDL（0）"且列表清空。
    // WXML 侧已经用 wx:if 不渲染空格子，这里再兜一道，
    // 防止其它入口（例如将来的快捷跳转）传进空值。
    const date = e.currentTarget.dataset.date;
    if (!date) return;
    this.setData({ selectedDate: date });
    this.buildCalendar();
    this.loadSelected();
  },

  loadSelected() {
    const date = this.data.selectedDate;
    const list = this.data.allDeadlines
      .filter((d) => d.dueDate === date)
      .map((d) => Object.assign({}, d, {
        daysLabel: dateUtil.daysLabel(d.dueDate),
        overdue: d.dueDate < dateUtil.today(),
        remindLabel: (d.remindNodes || []).map((k) => this.remindLabel(k)).join(' / ')
      }));
    this.setData({ deadlines: list });
  },

  remindLabel(key) {
    const o = REMIND_OPTIONS.find((x) => x.key === key);
    return o ? o.label : '';
  },

  openAdd() {
    this.setData({
      showForm: true,
      isEdit: false,
      form: {
        id: '',
        title: '',
        date: this.data.selectedDate || dateUtil.today(),
        time: '',
        note: '',
        place: '',
        remindNodes: ['due'],
        remindMap: { due: true }
      }
    });
  },

  onEdit(e) {
    const d = this.data.deadlines.find((x) => x._id === e.currentTarget.dataset.id);
    if (!d) return;
    const map = {};
    (d.remindNodes || []).forEach((k) => { map[k] = true; });
    this.setData({
      showForm: true,
      isEdit: true,
      form: {
        id: d._id,
        title: d.title,
        date: d.dueDate,
        time: d.dueTime || '',
        note: d.note || '',
        place: d.place || '',
        remindNodes: d.remindNodes || [],
        remindMap: map
      }
    });
  },

  noop() {},

  closeForm() {
    this.setData({ showForm: false });
  },

  onFormInput(e) {
    const field = e.currentTarget.dataset.field;
    this.setData({ ['form.' + field]: e.detail.value });
  },

  onDateChange(e) {
    this.setData({ 'form.date': e.detail.value });
  },

  onTimeChange(e) {
    this.setData({ 'form.time': e.detail.value });
  },

  onRemindTap(e) {
    const key = e.currentTarget.dataset.key;
    const map = Object.assign({}, this.data.form.remindMap);
    const nodes = this.data.form.remindNodes.slice();
    if (map[key]) {
      delete map[key];
      const idx = nodes.indexOf(key);
      if (idx >= 0) nodes.splice(idx, 1);
    } else {
      map[key] = true;
      nodes.push(key);
    }
    this.setData({ 'form.remindNodes': nodes, 'form.remindMap': map });
  },

  saveDeadline() {
    const f = this.data.form;
    // 防重复提交：守卫在任何 await / 授权弹窗之前同步执行。
    // 不这么做的话，快速连点两次会走两次 `store.addDeadline`（`db.add()` 无幂等键）
    // 建出两条相同 DDL，而且会**多消耗一次微信一次性订阅授权**（每次点击都会弹授权）。
    if (this.data.saving) return;
    if (!f.title.trim()) {
      wx.showToast({ title: '请输入标题', icon: 'none' });
      return;
    }
    if (!f.date) {
      wx.showToast({ title: '请选择日期', icon: 'none' });
      return;
    }
    this.setData({ saving: true });
    const payload = {
      title: f.title.trim(),
      dueDate: f.date,
      dueTime: f.time,
      note: f.note.trim(),
      // 地点：订阅消息的"计划地点"字段用它
      place: (f.place || '').trim(),
      remindNodes: f.remindNodes
    };
    // 无论成败都要复位 saving，否则一次失败会让保存按钮永久锁死
    const done = () => this.setData({ saving: false });
    const afterSave = () => {
      this.setData({ showForm: false });
      this.refresh();
      wx.showToast({ title: '已保存', icon: 'success' });
    };
    if (f.id) {
      const old = this.data.deadlines.find((x) => x._id === f.id) || {};
      const changedSchedule =
        old.dueDate !== payload.dueDate ||
        (old.dueTime || '') !== (payload.dueTime || '') ||
        String(old.remindNodes || '') !== String(payload.remindNodes || '');

      // 改了截止时间或提醒节点后，旧的"已通知"记录必须清空，
      // 否则云函数会认为该节点早已提醒过，新时间点后不再发送。
      payload.notifiedNodes = [];

      // 关键：一次性订阅"授权一次只能发一条"。用户改时间后，之前那次授权
      // 很可能已经消耗掉了，此时清空 notifiedNodes 只是让云函数**愿意**再发，
      // 但微信那边没有额度，发送会以 43101 失败——表现仍是"提醒不响"。
      // 所以在用户改完时间的这一次点击里，顺便把授权补上（弹窗必须由用户
      // 点击同步触发，不能等 save 异步完成后才弹，否则微信会拦截）。
      //
      // ⚠️ 一次点击**最多只能拿到 1 条额度**（微信限制：一次手势只能成功调用
      //    一次 requestSubscribeMessage）。所以 need > 1 时如实告知用户
      //    "只授权成功 1 条，其余节点需要去「我的」再补"，不能假装都授权了。
      const need = changedSchedule ? payload.remindNodes.length : 0;
      const subRequest = need > 0 && config.TEMPLATE_IDS.deadline
        ? subscribe.requestSubscribe(config.TEMPLATE_IDS.deadline)
        : Promise.resolve({ granted: 0, accepted: false });

      subRequest.then((sub) => {
        const granted = (sub && sub.granted) || 0;
        if (need > 0 && !granted) {
          // 完全没授权：新时间点不会响
          wx.showModal({
            title: '未获得提醒授权',
            content: '改动已保存，但你没有授权订阅消息，新时间点不会推送提醒。\n' +
              '可在「我的 → 重新授权提醒」补充提醒额度。',
            showCancel: false
          });
        } else if (need > granted) {
          // 授权了但不够：说清楚缺几条，并给出自助入口
          wx.showModal({
            title: '提醒额度不足',
            content: '你设了 ' + need + ' 个提醒，但微信一次点击只能授权 1 条，'
              + '所以当前只保证 1 个提醒能收到。\n'
              + '剩下的可在「我的 → 重新授权提醒」多点几次补齐。',
            showCancel: false
          });
        }
        return store.updateDeadline(f.id, payload);
        }).then(afterSave)
          .catch((err) => notifyError(err, { op: 'updateDeadline', page: 'calendar' })).then(done);
    } else {
      const count = payload.remindNodes.length;
      if (count > 0 && !config.TEMPLATE_IDS.deadline) {
        wx.showToast({ title: '未配置订阅模板，无法授权', icon: 'none' });
      }
      // 微信要求授权弹窗必须在用户点击后立即调用，
      // 不能等数据库保存完成后再弹（异步后弹会被微信拦截，导致不显示）
      //
      // ⚠️ 一次点击最多只能拿到 1 条额度（微信限制：一次手势只能成功调用一次
      //    requestSubscribeMessage）。原来这里传 count 想拿 count 条，
      //    真机实测只弹 1 次 —— 用户勾了 3 个提醒节点，实际只有 1 个能收到，
      //    另外 2 个静默失败。所以这里不再假装能一次拿多条，而是**如实告知**。
      const subRequest = count > 0 && config.TEMPLATE_IDS.deadline
        ? subscribe.requestSubscribe(config.TEMPLATE_IDS.deadline)
        : Promise.resolve({ granted: 0, accepted: false });
      subRequest.then((sub) => {
        const granted = (sub && sub.granted) || 0;
        if (count > 0 && granted && count > granted) {
          wx.showModal({
            title: '提醒额度不足',
            content: '你设了 ' + count + ' 个提醒，但微信一次点击只能授权 1 条，'
              + '所以当前只保证 1 个提醒能收到。\n'
              + '剩下的可在「我的 → 重新授权提醒」多点几次补齐。',
            showCancel: false
          });
        }
        return store.addDeadline(payload);
      }).then(afterSave)
        .catch((err) => notifyError(err, { op: 'addDeadline', page: 'calendar' })).then(done);
    }
  },

  onToggle(e) {
    const id = e.currentTarget.dataset.id;
    const completed = e.currentTarget.dataset.completed === 'true' || e.currentTarget.dataset.completed === true;
      store.updateDeadline(id, { completed }).then(() => this.refresh())
        .catch((err) => notifyError(err, { op: 'toggleDeadline', page: 'calendar' }));
  },

  onDelete(e) {
    const id = e.currentTarget.dataset.id;
    wx.showModal({
      title: '删除 DDL',
      content: '删除后提醒将不再发送，确定吗？',
      success: (res) => {
          if (res.confirm) {
            store.deleteDeadline(id).then(() => this.refresh())
              .catch((err) => notifyError(err, { op: 'deleteDeadline', page: 'calendar' }));
          }
      }
    });
  },

  // 原来这里有一个 onTestPush（列表里每条 DDL 的「测试推送」按钮）。
  //
  // 移除原因是它**制造漏提醒**：它申请 1 次订阅授权、然后立刻用这次授权发一条
  // "测试推送"。而一次性订阅是"授权一次 = 只能发一条"，所以用户每点一次，
  // 就少一条真实提醒的额度 —— 用户看到测试通知到了、以为提醒没问题，
  // 到真正的截止时间却因 no-quota(43101) 发不出去。
  //
  // 授权入口已移到「我的 → 重新授权提醒」（pages/mine），语义也从"测试"
  // 改成"补充提醒额度"，并且一次申请多个名额而不是用掉一个。

  onShareAppMessage() {
    return {
      title: 'AI日程提醒 - 课程表 · 待办 · DDL 管理',
      path: '/pages/index/index'
    };
  }
});
