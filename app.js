const store = require('./services/store');
const config = require('./config');

App({
  globalData: {
    mode: 'local',
    user: null,
    version: config.APP_VERSION,
    // 通知中心 -> 待办页的"继续核对"信号。
    // switchTab 不能带参数，而待办页是 tabBar 页，只能这样传。
    // 待办页 onShow 消费后立即清空，避免重复打开同一份核对面板。
    pendingResumeNoticeId: ''
  },

  onLaunch() {
    store.init();
    this.globalData.mode = store.getMode();
    store.login().then((user) => {
      this.globalData.user = user;
    });
  },

  /**
   * 进入后台时把埋点批量写上云（阶段六）。
   *
   * 为什么选 onHide 而不是"每条 event 都写"：一次识别→核对→提交会产生
   * 6~8 个事件，逐个写云就是 8 次网络往返，用户能感觉到卡。
   * 攒到用户离开页面时一次写完，事件数量不变、往返降到 1 次。
   *
   * 为什么也放 onLaunch：上一次 onHide 可能因为进程被杀而没跑完，
   * 缓冲里会留着上次的事件。开屏补一次能把这些补上。
   *
   * 失败不打扰用户：埋点是旁路，写不上去就留在缓冲里下次再试
   * （见 services/store.js 的 flushTrack —— 写失败会把事件放回缓冲）。
   */
  flushAnalytics() {
    store.flushTrack().then((r) => {
      if (!r.ok) {
        console.warn('[埋点] 上云未成功，已留在本机缓冲：', r.reason, '剩余', r.remaining);
      }
    }).catch(() => { /* flushTrack 自己已兜底，这里只是防御 */ });
  },

  onShow() {
    // 开屏补发上一次没发完的埋点
    this.flushAnalytics();
  },

  onHide() {
    this.flushAnalytics();
  }
});
