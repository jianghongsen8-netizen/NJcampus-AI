/**
 * AI 多事务确认面板。
 *
 * 状态全部由页面持有：组件只渲染 + 把用户操作抛出去（见下 events）。
 * 这样"哪些项被勾选"的真相只有一个来源，不会组件与页面各记一份。
 */
Component({
  options: {
    // 样式隔离：组件内的 .tx-* 不会漏到页面，页面样式也不会串进来。
    // 面板的样式原本和待办页其它样式挤在同一个 wxss 里，抽出来后必须隔离，
    // 否则两边都叫 .tx-item 时会互相覆盖。
    styleIsolation: 'isolated'
  },

  properties: {
    /** 是否展示。页面控制，组件不改它。 */
    open: { type: Boolean, value: false },
    /** buildTxSummaryView() 产出的可渲染列表 */
    views: { type: Array, value: [] },
    /** buildTxSummaryView() 产出的统计（共几条 / 可处理 / 重复 / 待确认 / 忽略） */
    summary: { type: Object, value: null },
    /** 是否走了本地规则降级解析（要在面板上明确提示，不能假装是 AI 结果） */
    degraded: { type: Boolean, value: false },
    /** 提交中：按钮置灰并显示"处理中…" */
    loading: { type: Boolean, value: false }
  },

  methods: {
    onTxClose() { this.triggerEvent('close'); },

    onTxToggle(e) {
      // 把 planId 抛回页面，由页面改自己的 txPlans —— 组件不碰状态
      this.triggerEvent('toggle', { planId: e.currentTarget.dataset.id });
    },

    onTxToggleAll() { this.triggerEvent('toggall'); },

    onTxSubmit() { this.triggerEvent('submit'); }
  }
});
