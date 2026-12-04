/**
 * 立即发送一条订阅消息（"测试推送"用）。
 *
 * 这是排查提醒链路最有用的一环：它把「用户是否授权」和「云函数能否发送」
 * 两个问题分离开。定时任务是异步的，出问题时用户只看到"提醒不响"，
 * 而这里能立刻拿到微信返回的真实错误码。
 *
 * 字段组装与发送统一在 lib/notify.js —— 早先这里是手写的一份，
 * 与 deadlineReminder 各改各的，现在真正统一了。
 */
const cloud = require('wx-server-sdk');
const config = require('./config');
const notify = require('./lib/notify');
const codeVersion = require('./lib/codeVersion');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

exports.main = async (event) => {
  // 版本握手（发布收尾）：传 {"ping": true} 返回当前部署代码的版本。
  // 见 lib/codeVersion.js 顶部的说明：没有这个入口就无法确认线上是哪一版。
  if (event && event.ping) {
    return Object.assign({ ok: true, fn: 'sendNow', ping: true }, codeVersion.info());
  }

  if (!config.templateId) {
    return { ok: false, message: '模板未配置，请填写 sendNow/config.js 的 templateId' };
  }

  const { OPENID } = cloud.getWXContext();
  if (!OPENID) {
    return { ok: false, message: '未获取到用户身份，请在小程序内调用' };
  }

  const { title, dueDate, dueTime, note, place } = event || {};

  // 日期字段的取值格式由 config.dateValueType 决定（time / date / datetime），
  // 与 deadlineReminder 用同一套规则，避免两个入口发出来的消息格式不一致。
  let dateValue;
  if (config.dateValueType === 'time') dateValue = dueTime || '23:59';
  else if (config.dateValueType === 'date') dateValue = dueDate || '';
  else dateValue = ((dueDate || '') + ' ' + (dueTime || '')).trim();

  try {
    await notify.send(cloud, {
      touser: OPENID,
      templateId: config.templateId,
      page: 'pages/calendar/calendar',
      dataKeys: config.dataKeys,
      values: {
        title: title || '待办事项',
        date: dateValue,
        note: note || '任务提醒',
        place: place || ''
      }
    });
    return { ok: true };
  } catch (e) {
    // 分类失败原因，让用户看到"该去重新授权"而不是一句系统错误。
    // 完整错误照旧写服务端日志，便于对照微信文档排查。
    const info = notify.describeError(e);
    console.error('sendNow 发送失败', info.kind, info.errCode, info.raw);
    return {
      ok: false,
      message: info.message,
      kind: info.kind,
      errCode: info.errCode
    };
  }
};
