const cloud = require('wx-server-sdk');
const codeVersion = require('./lib/codeVersion');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

/**
 * 需要存在的集合。
 *
 * `ai_quota` 是 AI 调用频率计数集合（见 aiParse/lib/quota.js）。
 * 少了它不会报错——配额逻辑会"放行并记日志"——但也就等于没有频率限制，
 * 任何人都能刷光账号下的 LLM 额度。所以必须建。
 *
 * `notices` 是「通知」实体：一次用户上传的原始输入（文字/截图）及其处理状态，
 * 供「通知待核对中心」回看与核对（见 utils/notice.js）。
 * 少了它不会报错——写入会失败并记日志——但"我上传过什么"就永远查不回来了。
 *
 * `track`（阶段六）是埋点事件：AI 准不准、用户信不信、出错时能不能复盘。
 * 加进来是必须的——埋点的上云失败是**静默**的（见 services/store.js 的
 * flushTrack：写失败会把事件放回本地缓冲下次再发），集合不存在时
 * 界面上完全看不出异常，只是永远看不到数据。
 */
// 只允许调用者建集合，不接受调用方传入集合名——否则这个函数会变成
// "任意用户可创建任意集合"的入口。
const COLLECTIONS = ['users', 'courses', 'todos', 'deadlines', 'ai_quota', 'notices', 'feedback', 'track'];

exports.main = async (event) => {
  // 版本握手（发布收尾）：传 {"ping": true} 返回当前部署代码的版本。
  // 见 lib/codeVersion.js 顶部的说明：没有这个入口就无法确认线上是哪一版。
  if (event && event.ping) {
    return Object.assign({ ok: true, fn: 'initDB', ping: true }, codeVersion.info());
  }

  const results = [];
  for (const name of COLLECTIONS) {
    try {
      await db.createCollection(name);
      results.push({ name, created: true });
    } catch (e) {
      const msg = (e && (e.errMsg || e.message)) || '';
      // 集合已存在是**正常情况**（重复运行 initDB），不该报成失败
      const existed = /exist|already/i.test(msg);
      results.push({ name, created: false, existed: existed, message: msg });
    }
  }

  // 顺手报一下每个集合当前能不能读，方便一次看清初始化是否真的成功
  const readable = {};
  for (const name of COLLECTIONS) {
    try {
      const r = await db.collection(name).count();
      readable[name] = r.total;
    } catch (e) {
      readable[name] = '读取失败：' + ((e && (e.errMsg || e.message)) || '');
    }
  }

  return {
    results,
    readable,
    // 按两档说明。以前这里写的是"逐个确认为「仅创建者可读写」"，对 ai_quota 是错的：
    // 它是服务端额度账本，必须「仅管理端可读写」，否则客户端能改自己的调用额度。
    hint: '集合权限仍需在「云开发控制台 → 数据库 → 集合 → 权限设置」里逐项确认：'
        + '业务集合（users / courses / todos / deadlines / notices / feedback / track）'
        + '设为「仅创建者可读写」；ai_quota 设为「仅管理端可读写」。'
        + '云函数无法读取或修改该设置。'
  };
};

