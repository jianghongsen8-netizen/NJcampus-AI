const cloud = require('wx-server-sdk');
const config = require('./config');
const notify = require('./lib/notify');
const codeVersion = require('./lib/codeVersion');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

// 各提醒节点相对于截止时间的偏移（毫秒）
const NODE_OFFSETS = {
  due: 0,
  '1hour': 60 * 60 * 1000,
  '1day': 24 * 60 * 60 * 1000
};

const NODE_LABELS = {
  due: '任务已到截止时间',
  '1hour': '距离截止还有 1 小时',
  '1day': '距离截止还有 1 天'
};

// 有效发送窗口。必须显著大于扫描周期（1 分钟），否则部署/超时期间会漏发；
// 但也不宜过长，否则"发送成功但标记失败"会反复重发。取 5 分钟。
const WINDOW = 5 * 60 * 1000;

function dueTimestamp(d) {
  return new Date((d.dueDate || '') + 'T' + (d.dueTime || '23:59') + ':00+08:00').getTime();
}

function formatDueValue(d, type) {
  if (type === 'time') return d.dueTime || '23:59';
  if (type === 'date') return d.dueDate || '';
  return (d.dueDate || '') + ' ' + (d.dueTime || '23:59');
}

// 消息字段组装与发送已统一到 lib/notify.js。
// 这个函数是重构前的遗留，当前**没有任何调用点**（发送走 notify.send）。
// 保留它只是为了不改变文件结构；内容转发到共享实现，
// 这样万一将来有人重新调用它，也不会得到与真实发送不一致的结果。
function buildMessageData(d, node) {
  return notify.buildData(config.dataKeys, {
    title: d.title || '待办事项',
    date: formatDueValue(d, config.dateValueType || 'datetime'),
    note: NODE_LABELS[node],
    place: d.place || ''
  });
}

exports.main = async (event) => {
  // 版本握手（发布收尾）：传 {"ping": true} 返回当前部署代码的版本。
  // 见 lib/codeVersion.js 顶部的说明：没有这个入口就无法确认线上是哪一版。
  if (event && event.ping) {
    return Object.assign({ ok: true, fn: 'deadlineReminder', ping: true }, codeVersion.info());
  }

  if (!config.templateId) {
    return { sent: 0, skipped: '模板未配置，请填写 deadlineReminder/config.js 的 templateId' };
  }

  const now = Date.now();
  let res;
  try {
    res = await db.collection('deadlines')
      .where({ completed: _.neq(true) })
      .limit(1000)
      .get();
  } catch (e) {
    console.error('deadlineReminder 查询失败', e);
    return { sent: 0, error: '查询 deadlines 失败' };
  }

  console.log('deadlineReminder 执行', new Date().toISOString(), '待处理 DDL 数量:', res.data.length);

  let sent = 0;
  let failed = 0;
  const failures = [];
  for (const d of res.data) {
    const due = dueTimestamp(d);
    // 时间非法时给出日志，否则用户只会看到"提醒不响"却无从排查
    if (Number.isNaN(due)) {
      console.warn('deadlineReminder 跳过：截止时间无法解析', d._id, d.dueDate, d.dueTime);
      continue;
    }

    const nodes = d.remindNodes || [];
    const notified = d.notifiedNodes || [];

    for (const node of nodes) {
      // 去重键绑定"节点 + 截止时间戳"。这样用户改了截止日期后，
      // 新时间点会得到新的键，不会被旧记录挡住（另外日期改回原值时也不会重复发）。
      const nodeKey = node + '@' + due;
      if (notified.indexOf(nodeKey) >= 0) continue;
      const offset = NODE_OFFSETS[node];
      if (offset === undefined) continue;

      const remindAt = due - offset;
      if (now < remindAt || now >= remindAt + WINDOW) continue;

      if (!d._openid) {
        console.warn('deadlineReminder 跳过：记录缺少 _openid', d._id);
        continue;
      }

      // 先抢占"已通知"标记，再发送。用条件更新（notifiedNodes 中不含该键）
      // 保证并发/重叠执行时只有一个实例能抢到，从根上避免重复推送。
      let claimed = false;
      try {
        const up = await db.collection('deadlines')
          .where({ _id: d._id, notifiedNodes: _.nin([nodeKey]) })
          .update({ data: { notifiedNodes: _.push([nodeKey]) } });
        claimed = !!(up.stats && up.stats.updated > 0);
      } catch (e) {
        console.error('deadlineReminder 抢锁失败', d._id, nodeKey, e);
        continue;
      }
      if (!claimed) {
        // 已被本轮或上一轮处理过，或该文档缺 notifiedNodes 字段
        console.warn('deadlineReminder 未能取得发送权，跳过', d._id, nodeKey);
        continue;
      }

      try {
        // 走公共的 notify.send，而不是在这里内联 cloud.openapi.subscribeMessage.send。
        // 之前只把"字段组装"抽到了 lib/notify.js，发送调用还留了一份内联的——
        // 等于抽了一半，两处仍可能各改各的。现在真正统一了。
        await notify.send(cloud, {
          touser: d._openid,
          templateId: config.templateId,
          page: 'pages/calendar/calendar',
          dataKeys: config.dataKeys,
          values: {
            title: d.title || '待办事项',
            date: formatDueValue(d, config.dateValueType || 'datetime'),
            note: NODE_LABELS[node],
            // 地点：用户填了才发（见 lib/notify.js buildData 的说明）
            place: d.place || ''
          }
        });
        sent++;
      } catch (e) {
        // 分类失败原因。"没有授权额度"是正常状态（一次性订阅，一次授权只能发一条），
        // 需要引导用户重新授权；而"模板字段不对"是配置问题。两者处理方式完全不同，
        // 所以不能只记一句"发送失败"。
        const info = notify.describeError(e);
        failed++;
        failures.push({ id: d._id, node: node, kind: info.kind, errCode: info.errCode });
        console.error('DDL 提醒发送失败', d._id, nodeKey, info.kind, info.errCode, info.raw);

        // 只有"值得重试"的失败才回滚标记。
        // 额度不足回滚是有意义的：用户重新授权后，同一个时间点还能补发。
        // 模板配错回滚则毫无意义，只会每轮扫描重复失败、刷满日志。
        if (notify.isRetryable(info) || info.kind === 'no-quota') {
          try {
            await db.collection('deadlines').doc(d._id).update({
              data: { notifiedNodes: _.pull(nodeKey) }
            });
          } catch (e2) {
            console.error('deadlineReminder 回滚标记失败', d._id, nodeKey, e2);
          }
        }
      }
    }
  }

  // 不返回逐条 _id：该函数可被任意登录用户直接调用，
  // 返回他人文档 _id 会变成信息泄露（配合集合权限误配可放大）。
  // 因此汇总里只保留失败**分类**，不带 id。
  const summary = { sent: sent, failed: failed };
  if (failures.length) {
    const kinds = {};
    failures.forEach((f) => { kinds[f.kind] = (kinds[f.kind] || 0) + 1; });
    summary.failureKinds = kinds;
  }
  console.log('deadlineReminder 完成', JSON.stringify(summary));
  return summary;
};
