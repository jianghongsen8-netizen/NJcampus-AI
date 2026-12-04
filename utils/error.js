/**
 * 统一的失败提示。
 *
 * 页面里的写操作（新增/更新/删除）如果只写 .then 不写 .catch，
 * 云端失败时会表现为"点了没反应"，用户完全不知道发生了什么。
 * 统一用这个函数兜住，避免每个调用点重复写一遍 toast。
 *
 * 用法：
 *   store.addTodo(data).then(onDone).catch(notifyError);
 *
 * 注意：只用于**写操作**。读操作失败时 store 已经返回空数组，
 * 调用方按空列表处理即可，不需要弹窗。
 *
 * 阶段六补充：这里**顺带**记一条埋点（`sys_error`）。
 * 为什么放在这里而不是每个调用点各记一次：
 *   `notifyError` 已经是"所有写操作失败的必经之路"，在这里记一次就等于
 *   全站覆盖，且不可能漏。相反，在每个 `.catch` 里手写一遍 `store.track`
 *   一定会漏（这个项目里有 30 多处 `.catch(notifyError)`），
 *   而漏掉的那些恰好会是"最少见的失败"——最需要观测的恰恰是它们。
 * 埋点的采集是旁路的：写失败绝不影响弹窗。
 */

// toast 能完整显示的字数。微信 toast 约 14 个中文字就到宽度上限了，
// 原来的实现硬切到 20 字，结果**关键信息恰好被切掉**：
//   「操作失败：云函数未配置 LLM_API_KEY 环...」
//   「操作失败：没有可用的订阅授权了，请在页面上重...」
// 前者丢了"环境变量"，后者丢了"新点一次授权"——都是用户唯一能照着做的部分。
// 所以：短提示用 toast，长提示改用弹窗，宁可多一次点击也不能给半句话。
const TOAST_MAX = 14;

/**
 * 把错误原文归到一个稳定的 code（阶段六埋点用）。
 *
 * 为什么不在抛出点带 code：云函数、云存储、微信 API 三层的错误形状都不一样，
 * 逐个改造要动很多文件、且容易漏。这里用**文本特征**兜住即可 ——
 * 分类只是为了让"失败原因分布"这张表能看，不追求精确到每个错误。
 *
 * 顺序有讲究：先判最具体的（额度、授权），再判通用的（网络）。
 * 反过来的话，"没有可用的订阅授权"会被网络规则先吃掉。
 */
function classifyError(err) {
  const raw = (err && (err.errMsg || err.message)) || '';
  const text = String(raw);
  if (!text) return 'unknown';
  if (text.indexOf('没有可用的订阅授权') >= 0 || text.indexOf('43101') >= 0) return 'quota';
  if (text.indexOf('未配置') >= 0 || text.indexOf('尚未部署') >= 0) return 'not-found';
  if (text.indexOf('频率') >= 0 || text.indexOf('太频繁') >= 0 || text.indexOf('次数') >= 0) return 'quota';
  if (text.indexOf('权限') >= 0 || text.indexOf('openid') >= 0 || text.indexOf('40003') >= 0) return 'auth';
  // 云函数执行超时必须排在 network 前面。
  // 它的原始报文里同时含 "fail" 和 "errCode"，会被下面的网络规则先吃掉 ——
  // 于是"云函数超时"在埋点里被记成"网络问题"，排查方向直接跑偏（见 D-30）。
  // 线上实测：11 条 sys_error 里 9 条被记成 network，其中含真正的 -504003 超时。
  if (isFunctionTimeout(err)) return 'timeout';
  if (text.indexOf('超时') >= 0 || text.indexOf('timeout') >= 0 || text.indexOf('timed out') >= 0) return 'timeout';
  if (text.indexOf('网络') >= 0 || text.indexOf('连接失败') >= 0
    || text.indexOf('fail') >= 0 || text.indexOf('network') >= 0) return 'network';
  if (text.indexOf('不存在') >= 0 || text.indexOf('not found') >= 0) return 'not-found';
  if (text.indexOf('请先') >= 0 || text.indexOf('请选择') >= 0 || text.indexOf('请输入') >= 0) return 'invalid';
  return 'unknown';
}

/**
 * 是不是"云函数执行超时"（`-504003` / `FUNCTIONS_TIME_LIMIT_EXCEEDED`）。
 *
 * 识别的特征：错误码 `-504003`，或报文里出现 `Invoking task timed out`、
 * `FUNCTIONS_TIME_LIMIT_EXCEEDED`。
 *
 * 只看文本特征而不是看错误码字段：这个错误从云函数返回时会被包装好几层，
 * 有时在 `errCode`、有时只在 `errMsg` 里以文本形式出现。用文本兜住两种形状。
 */
function isFunctionTimeout(err) {
  const text = String((err && (err.errMsg || err.message)) || '');
  if (!text) return false;
  return text.indexOf('-504003') >= 0
    || text.indexOf('FUNCTIONS_TIME_LIMIT_EXCEEDED') >= 0
    || text.indexOf('Invoking task timed out') >= 0
    || text.indexOf('Invoking task timeout') >= 0;
}

/**
 * 云函数超时的用户可读说明。
 *
 * ## 为什么不能把原始报文直接给用户（真实缺陷 D-30）
 *
 * 超时的原始报文有 300 多字，里面是 `errCode: -504003`、一个报错文档链接、
 * 一个 callId 和一段 trace。`notifyError` 超过 14 字就弹 modal，于是用户看到
 * 的是这一整坨 —— 既看不懂，也不知道下一步该干什么（真机截图实证）。
 *
 * 更糟的是它**没有可操作性**：用户唯一能做的就是再点一次，而"再点一次"恰好
 * 是正确的做法（冷启动过后第二次通常就成功了）。
 *
 * 留一句原文（`errCode=...`）是因为排查时需要一个能在日志里搜的锚点；
 * 放在末尾，不挡用户读前两句。
 */
function describeTimeout(err) {
  const text = String((err && (err.errMsg || err.message)) || '');
  const m = /-504003|FUNCTIONS_TIME_LIMIT_EXCEEDED/.exec(text);
  const anchor = m ? '（errCode=' + m[0] + '）' : '';
  return '识别服务响应超时了。常见原因是首次使用需要预热，请再点一次；'
    + '若反复超时，换一张小一点的截图（只截通知那一段，不要整屏）' + anchor;
}

/**
 * 记一条 `sys_error` 埋点。
 *
 * 延迟 require `services/store` 的理由：`utils/error.js` 被几乎所有页面引用，
 * 而 `services/store` 又引用了好几个 utils。放在文件顶部会形成
 * "utils -> services -> utils" 的循环引用链，在某些加载顺序下某一方拿到的是
 * 半成品模块。放到函数里、并且套 try，就不会有这个风险，
 * 也让这个模块在测试沙箱里单独加载时依然可用。
 */
function trackFailure(err, op, page) {
  try {
    const store = require('../services/store');
    if (!store || typeof store.track !== 'function') return;
    const detail = (err && (err.errMsg || err.message)) || '';
    const fields = {
      op: String(op || 'unknown').slice(0, 40),
      code: classifyError(err),
      // reason 是人看的错误原文（已脱敏：错误信息里不会有 Key，
      // 见脱敏用例）
      reason: detail || '无错误信息'
    };
    // 只在真的有页面名时才带上 `page`。
    // 不能写成 `page: page || ''` —— 空串对枚举字段来说是"值存在但不合法"，
    // 会让整条事件被丢掉（阶段六实测踩到过：不传 ctx 的调用点一条都记不上）。
    // 虽然 utils/track.js 现在把空枚举值按"没给"处理了，这里仍然不传空值：
    // 少一个无意义的字段，云文档也小一点。
    if (page) fields.page = String(page);
    store.track('sys_error', fields);
  } catch (e) {
    // 埋点自己出问题不许影响弹窗
  }
}

/**
 * @param {Error|object} err
 * @param {object} [ctx] 可选上下文：`{op, page}`。
 *   给了就在弹提示的同时记一条埋点；不给则行为与阶段五之前完全一致
 *   （这是刻意的：现有 30 多处调用点不需要一起改就能继续工作）。
 */
/**
 * 推断当前页面名，用作埋点里的 `page`。
 *
 * ## 为什么要在这里兜（线上实测驱动）
 *
 * `notifyError` 的 `ctx.page` 一直是**可选**的，于是 38 个 `.catch(notifyError)`
 * 调用点基本都没传。线上实测结果：11 条 `sys_error` 里 `page` 全是 `None`、
 * `op` 全是 `unknown` —— **知道"出错了"，但不知道"在哪出的"**，埋点等于白记。
 *
 * 让 38 个调用点逐个补 `page` 是错的：一定会漏，而漏掉的恰好是最少见的路径
 * （最需要观测的正是它们）。改成在这里**统一推断**，一处生效、不可能漏。
 *
 * 取末位页面（用户在看的那个），去掉前导 `/` 和 query，
 * 得到 `pages/index/index` 这种能直接对应文件的形状。
 * 推断失败返回空串 —— 与"没给"同义，不会被塞进枚举字段（见 trackFailure 的说明）。
 */
function guessPage(wxApi) {
  try {
    const api = wxApi || (typeof wx !== 'undefined' ? wx : null);
    if (!api || typeof api.getCurrentPages !== 'function') return '';
    const stack = api.getCurrentPages();
    if (!stack || !stack.length) return '';
    const cur = stack[stack.length - 1];
    let route = (cur && (cur.route || cur.__route__)) || '';
    if (!route) return '';
    route = String(route).split('?')[0].replace(/^\//, '');
    // 只保留到倒数第二段，`pages/index/index` -> `index`；
    // 埋点里 page 是枚举字段，值越少越容易聚合统计
    const parts = route.split('/').filter(Boolean);
    return parts.length >= 2 ? parts[parts.length - 2] : parts[0] || '';
  } catch (e) {
    // 推断页面名绝不能影响弹窗
    return '';
  }
}

function notifyError(err, ctx) {
  console.error('[操作失败]', err);
  const c = ctx || {};
  // 调用方给了就用调用方的；没给就推断当前页面。
  // 这样新写的调用点即使用 `.catch(notifyError)` 也能带上 page。
  trackFailure(err, c.op, c.page || guessPage());

  // 云函数超时先翻译成人话（见 describeTimeout 的说明）：
  // 原始报文三百多字、无可操作性，直接弹给用户等于没说。
  const shown = isFunctionTimeout(err) ? describeTimeout(err) : err;

  const detail = (shown && (shown.errMsg || shown.message)) || '';
  if (!detail) {
    wx.showToast({ title: '操作失败，请检查网络或云环境', icon: 'none', duration: 2500 });
    return;
  }

  const text = String(detail);
  if (text.length <= TOAST_MAX) {
    wx.showToast({ title: text, icon: 'none', duration: 2500 });
    return;
  }

  // 长错误用 modal：内容能换行、可完整阅读，用户能照着提示操作
  wx.showModal({
    title: '操作失败',
    content: text,
    showCancel: false,
    confirmText: '知道了'
  });
}

module.exports = { notifyError, classifyError, describeTimeout, isFunctionTimeout, guessPage, TOAST_MAX };
