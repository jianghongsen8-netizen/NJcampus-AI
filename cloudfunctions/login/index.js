const cloud = require('wx-server-sdk');
const codeVersion = require('./lib/codeVersion');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

exports.main = async (event) => {
  // 版本握手（发布收尾）：传 {"ping": true} 返回当前部署代码的版本。
  // 见 lib/codeVersion.js 顶部的说明：没有这个入口就无法确认线上是哪一版。
  if (event && event.ping) {
    return Object.assign({ ok: true, fn: 'login', ping: true }, codeVersion.info());
  }

  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { openid: '', user: null };

  const col = db.collection('users');
  const res = await col.where({ _openid: OPENID }).limit(1).get();
  let user = res.data[0];

  if (!user) {
    const doc = {
      _openid: OPENID,
      nickname: '',
      avatarUrl: '',
      dailySummaryEnabled: false,
      semesterStart: '',
      totalWeeks: 20,
      createdAt: db.serverDate()
    };
    try {
      // 用 openid 作为 _id 兜底唯一性：并发首次登录（例如多个页面同时 login）时，
      // 第二个请求会因主键冲突失败，而不是插入第二条用户记录。
      // 原实现是"先查再插"，两次并发查询都会判定为新用户。
      const add = await col.add({ data: Object.assign({ _id: OPENID }, doc) });
      user = Object.assign({ _id: add._id || OPENID }, doc);
    } catch (e) {
      // 冲突说明另一个请求刚插入成功，读回现有记录即可。
      // 这里用 add 而不是 set：set 会整体覆盖已有文档，可能抹掉用户设置。
      const again = await col.where({ _openid: OPENID }).limit(1).get();
      if (!again.data[0]) throw e; // 不是并发冲突，是真的失败
      user = again.data[0];
    }
  }

  return { openid: OPENID, user };
};
