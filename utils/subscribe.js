const config = require('../config');

/**
 * 请求订阅消息授权。
 *
 * ⚠️ 核心约束（这是本文件存在的原因，也是曾经踩过的坑）
 * ---------------------------------------------------
 * 微信规定：**一次用户点击手势，只能成功调用一次 `wx.requestSubscribeMessage`。**
 * 第二次及以后的调用会直接失败：
 *
 *     requestSubscribeMessage:fail can only be invoked by user TAP gesture.
 *
 * 而「一次性订阅消息」又是"授权一次 = 只能发一条"。两者叠加的后果是：
 *
 *   **一次点击最多只能拿到 1 条发送额度。**
 *
 * 之前这里写的是一个 while 循环，连续调用 N 次想拿 N 个额度。
 * 真机实测（2026-12-04，用户截图）：点了「补充额度」只弹了 1 次窗、
 * 只补到 1 条额度 —— 循环的第 2、3 次被微信静默拒绝。
 *
 * 更严重的是它在保存 DDL 时的表现：用户勾选"提前1天 + 提前1小时 + 到期时"
 * 三个提醒节点，代码申请 3 次，**实际只有第 1 个节点授权成功**，
 * 另外两个到点因 no-quota 发不出去，而且**用户完全看不出来**。
 *
 * 所以现在**只调用一次**，并如实返回结果，由调用方按"实际拿到 1 条"
 * 来组织文案。要补多条额度，唯一可行的办法是**让用户多点几次按钮**
 * （每次点击各算一次手势），界面必须把这件事说清楚。
 *
 * 复用同一个模板 ID 能不能一次拿多条？**不能。** `tmplIds` 里放重复 ID
 * 会按模板去重计费，实测就是 1 条。要一次弹窗拿多条，必须申请多个
 * **不同的**模板 ID（见订阅配额语义的说明）。
 *
 * @param {string} templateId 模板 ID
 * @returns {Promise<{granted:number, accepted:boolean, raw:object|null}>}
 *          granted  实际拿到的额度条数（0 或 1）
 *          accepted 用户是否点了"允许"
 *          raw      微信原始返回，便于排查
 */
function requestSubscribe(templateId) {
  return new Promise((resolve) => {
    const result = { granted: 0, accepted: false, raw: null };

    if (!templateId || !wx.requestSubscribeMessage) {
      resolve(result);
      return;
    }

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    wx.requestSubscribeMessage({
      tmplIds: [templateId],
      success: (res) => {
        result.raw = res || null;
        // 用户点"拒绝"时也会走 success，值不是 'accept'，必须判值不能只判是否成功
        result.accepted = !!(res && res[templateId] === 'accept');
        result.granted = result.accepted ? 1 : 0;
        finish();
      },
      fail: () => finish()
    });
  });
}

module.exports = { requestSubscribe };
