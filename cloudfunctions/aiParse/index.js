/**
 * 自然语言待办解析云函数。
 *
 * 为什么用云函数而不是让小程序直接调大模型：
 *   1. **API Key 绝不能进小程序前端**——小程序包可解包，密钥放前端等于公开。
 *      放云函数环境变量里，只有服务端读得到。
 *   2. 不需要 AppSecret、不需要自建服务器，用微信云开发就能跑。
 *
 * 密钥从哪来（按优先级）：
 *   1. 【云函数配置 -> 环境变量】：LLM_API_KEY / LLM_BASE_URL / LLM_MODEL
 *   2. 同目录的 `config.local.js`（已被 .gitignore 忽略，仅随云函数上传到服务端）
 *   两者都没有时返回明确提示，不会静默失败。
 *   环境变量优先，所以在控制台改了配置立刻生效，不必重新部署。
 *
 * 解析规则（相对日期、时间推断、模型结果纠错）**不在本文件里**，而在
 * `lib/nlTodo.js`——它从 `utils/nlTodo.js`
 * 同步而来，保证云函数与前端用同一套规则，不会各改一份。
 * 修改规则请改 `utils/nlTodo.js`，然后跑同步脚本。
 */
const cloud = require('wx-server-sdk');
const OpenAI = require('openai');
const nlTodo = require('./lib/nlTodo');
const quota = require('./lib/quota');
const codeVersion = require('./lib/codeVersion');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const DEFAULT_BASE_URL = 'https://llmapi.paratera.com/v1';
// 用户指定优先用 DeepSeek；取实测可用的对话模型（不是 OCR、不是 embedding）
const DEFAULT_MODEL = 'DeepSeek-V4.1-Flash-1017-EV';
// 图片走视觉模型。实测 DeepSeek-V4-Flash-Vision-Exp 能从聊天截图里正确
// 读出「周五（12.4）下午4:10」并换算成 2026-12-04 16:10。
const VISION_MODEL = 'DeepSeek-V4-Flash-Vision-Exp';
// 推理模型会先输出推理过程，预算太小会导致正文为空，必须留足
const MAX_TOKENS = 1024;
const TIMEOUT_MS = 20000;
// 图片请求要把整张图作为 prompt 发出去，比纯文本慢得多，单独放宽超时
const IMAGE_TIMEOUT_MS = 45000;
// 小程序端已经压缩过，这里再兜一道：base64 字符串长度上限（约 1.1MB 图片）
const MAX_IMAGE_CHARS = 1500000;

/**
 * 需要存在的集合清单，供 selfCheck 逐个探测。
 *
 * ⚠️ **必须与 `cloudfunctions/initDB/index.js` 的 `COLLECTIONS` 保持一致。**
 * 两处不一致的后果是单向的、而且很隐蔽：initDB 建了但这里没列 → 少查一项
 * （只是漏检）；这里列了但 initDB 没建 → selfCheck 会一直报"缺少集合"，
 * 而无论按提示跑多少次 initDB 都补不上。所以改一处就要改另一处。
 *
 * 为什么不从 initDB 里 require：云函数之间不能相互 require（各自独立打包），
 * 所以只能靠这份注释约束。两处必须保持一致。
 */
const COLLECTIONS = ['users', 'courses', 'todos', 'deadlines', 'ai_quota', 'notices', 'feedback', 'track'];

/**
 * 读取本地密钥配置。
 *
 * 用 try/catch 而不是让它抛：文件不存在是**正常情况**（比如用环境变量部署时），
 * 不该因此让整个云函数崩掉。
 */
function localConfig() {
  try {
    return require('./config.local');
  } catch (e) {
    return {};
  }
}

/**
 * 上线自检。只读，不写任何数据，也不调用付费接口。
 *
 * 每一项都返回 {state, detail}，state 取值：
 *   'ok'      —— 已确认没问题
 *   'manual'  —— 云函数查不到，**必须**人工去控制台确认
 *   'bad'     —— 明确有问题，需要修
 */
async function selfCheck() {
  const checks = {};
  const local = localConfig();

  // 1. 密钥来源
  const envKey = !!(process.env.LLM_API_KEY);
  const localKey = !!(local.LLM_API_KEY);
  checks.apiKey = {
    state: (envKey || localKey) ? 'ok' : 'bad',
    detail: envKey ? '来自云函数环境变量（推荐）'
      : localKey ? '来自 config.local.js（能用，但建议改环境变量后删文件）'
        : '两处都没配，AI 功能不可用'
  };

  // 2. 模型配置
  checks.model = {
    state: 'ok',
    detail: {
      text: process.env.LLM_MODEL || local.LLM_MODEL || DEFAULT_MODEL,
      vision: process.env.LLM_VISION_MODEL || local.LLM_VISION_MODEL || VISION_MODEL,
      baseURL: process.env.LLM_BASE_URL || local.LLM_BASE_URL || DEFAULT_BASE_URL
    }
  };

  // 3. 配额集合是否真的存在（这是唯一能被云函数**确证**的集合问题）
  const db = cloud.database();
  try {
    const r = await db.collection(quota.COLLECTION).count();
    checks.quotaCollection = {
      state: 'ok',
      detail: '集合 ' + quota.COLLECTION + ' 存在，当前 ' + r.total + ' 条记录，'
        + 'AI 频率限制生效（每用户每天 ' + quota.DAILY_LIMIT + ' 次、'
        + '最小间隔 ' + quota.MIN_INTERVAL_MS + 'ms）'
    };
  } catch (e) {
    const msg = (e && (e.errMsg || e.message)) || '';
    checks.quotaCollection = {
      state: /not exist|不存在|-502005/i.test(msg) ? 'bad' : 'manual',
      detail: /not exist|不存在|-502005/i.test(msg)
        ? '集合 ' + quota.COLLECTION + ' **不存在**，AI 频率限制当前不生效'
          + '（代码会放行并记日志）。请在云开发控制台新建该集合，'
          + '或直接运行一次 initDB 云函数。原始错误：' + msg
        : '无法确认（' + msg + '）'
    };
  }

  // 3b. 其余集合是否存在。
  //
  // 为什么值得单独查：这些集合缺失时的失败**都是静默的** ——
  //   notices / feedback：写入失败会回落到本机存储，页面仍显示"成功"；
  //   track（阶段六埋点）：写失败会把事件放回本地缓冲下次再发，界面上毫无异常；
  //   courses / todos / deadlines：读取失败表现为"列表是空的"，
  //     用户会以为自己没数据，而不是以为系统坏了。
  // 也就是说，缺集合是**最不容易被发现**的一类部署问题，必须主动查出来。
  //
  // 用 count() 而不是"读一条"：云数据库对 count 的权限要求最低，
  // 且空集合也能正常返回 0（不会因为没有文档而报"不存在"）。
  checks.collections = { state: 'ok', detail: {}, missing: [], unknown: [] };
  for (const name of COLLECTIONS) {
    try {
      const r = await db.collection(name).count();
      checks.collections.detail[name] = r.total;
    } catch (e) {
      const msg = (e && (e.errMsg || e.message)) || '';
      if (/not exist|不存在|-502005/i.test(msg)) {
        checks.collections.detail[name] = '不存在';
        checks.collections.missing.push(name);
      } else {
        // 读不到不一定是"不存在"（也可能是权限限制），如实分开报，
        // 不要把"查不了"说成"没有"
        checks.collections.detail[name] = '无法确认';
        checks.collections.unknown.push(name);
      }
    }
  }
  if (checks.collections.missing.length) {
    checks.collections.state = 'bad';
    checks.collections.detail._suggestion =
      '缺少集合：' + checks.collections.missing.join(' / ')
      + '。在云开发控制台 → 云函数 → initDB → 测试，运行一次即可补齐'
      + '（initDB 的 COLLECTIONS 常量就是这份清单，改代码后要重新部署 initDB）。';
  } else if (checks.collections.unknown.length) {
    // 有查不出来但没有确证缺失的：降级为人工确认，而不是判成坏
    checks.collections.state = 'manual';
  }

  // 4. 调用者身份（用来确认 getWXContext 正常，隔离才有前提）
  let openid = '';
  try {
    const ctx = cloud.getWXContext ? cloud.getWXContext() : null;
    openid = (ctx && ctx.OPENID) || '';
  } catch (e) {
    openid = '';
  }
  checks.openid = {
    state: openid ? 'ok' : 'manual',
    detail: openid
      ? '云函数能取到调用者 openid（数据隔离的前提成立）'
      : '取不到 openid。如果在控制台直接测试，这是正常的；'
        + '但从小程序端调用时取不到，就说明登录态有问题'
  };

  // 5. 几个**云函数无论如何查不到**的项，明确列成人工清单。
  //    写在这里而不是留给人自己记，是因为漏掉任何一条都会导致
  //    "功能看起来正常、实际没生效"。
  checks.manual = {
    state: 'manual',
    detail: [
      // ★ 这一条以前写的是"users / courses / todos / deadlines / ai_quota 全部必须是
      //  「仅创建者可读写」"，**是错的**。ai_quota 是服务端额度账本，
      //   客户端不该有任何权限；设成"仅创建者可读写"会让客户端能增删改账本
      //   （V1.0 发布验收已实测到 WRITE_OK / DELETE_OK）。
      //   自检文案是运维照着做的操作指引，指引写错就会把"权限过宽"当成"已配置正确"，
      //   所以这里必须按两档分开写清楚。
      '1) 云开发控制台 → 数据库 → 权限设置（分两档，不要一刀切）：'
        + '① users / courses / todos / deadlines / notices / feedback / track'
        + ' → 「仅创建者可读写」；'
        + '② ' + quota.COLLECTION + ' → 「仅管理端可读写」'
        + '（它是服务端额度账本，客户端不该能读写；云函数走管理端凭据不受影响）。'
        + 'wx-server-sdk 没有权限读写 API，云函数查不到这一项。',
      '2) 云开发控制台 → 云函数 → deadlineReminder / dailySummary：'
        + '确认已配置定时触发器并处于启用状态。云函数读不到自己的触发器配置。',
      '3) 微信公众平台 → 功能 → 订阅消息：申请两个模板，'
        + '把 ID 填进 config.js 与三个发送类云函数的 config.js。'
        + '当前 TEMPLATE_IDS 若仍是原作者的值，消息发不出去（报 40037）。',
      '4) 真机验收：AI 识别课表、多事务确认与撤销、真实订阅消息接收。'
        + '开发机无法替代。'
    ]
  };

  const bad = Object.keys(checks).filter((k) => checks[k].state === 'bad');
  const manual = Object.keys(checks).filter((k) => checks[k].state === 'manual');

  return {
    ok: bad.length === 0,
    selfCheck: true,
    // 自检结果里带上本函数的代码版本，这样"线上是哪一版 + 那一版有什么问题"
    // 能在一次调用里一起拿到，不会出现"自检通过但不是最新代码"的误判。
    fn: 'aiParse',
    code: codeVersion.info(),
    checks: checks,
    summary: bad.length
      ? '发现 ' + bad.length + ' 项明确问题：' + bad.join('、')
      : '自动可查的项目全部正常。',
    next: manual.length
      ? '仍有 ' + manual.length + ' 项必须人工确认（见 checks.manual.detail）'
      : '',
    note: '本自检不写数据、不调用付费模型接口。'
  };
}

/**
 * 异步图片识别的任务集合。
 *
 * 只存"一次识别的进度与结果"，不存业务数据。用户可以删它，
 * 删掉的后果只是"正在进行的识别查不到结果"，不会有数据损坏。
 */
const TASK_COLLECTION = 'ai_tasks';

/** 任务多久算过期（毫秒）。过期的任务客户端直接当失败，不再无限等。 */
const TASK_TTL_MS = 5 * 60 * 1000;

/**
 * 校验识别入参，顺便决定这次跑哪个模式。
 *
 * @returns {{ok:boolean, message?:string, mode?:string, fail?:object}}
 *   mode 取值：`course`（课表）| `multi`（多事务）| `single`（单条待办）
 */
function resolveImageMode(event, image) {
  const courseTable = !!(event && event.courseTable);
  const multi = !!(event && event.multi);
  if (image.length > MAX_IMAGE_CHARS) {
    return { ok: false, message: '图片太大了，请重新选择' };
  }
  if (image.indexOf('data:image/') !== 0) {
    return { ok: false, message: '图片格式不支持' };
  }
  return { ok: true, mode: courseTable ? 'course' : (multi ? 'multi' : 'single') };
}

/**
 * 读 API Key，并检查配额。返回 `{ok:false, res}` 时 res 就是该直接返回给客户端的响应。
 *
 * @param {boolean} skipQuota 跳过配额扣减。
 *   异步图片识别必须传 true：starter 和 worker 都会走到这里，而
 *   `quota.consume` 是 `count: _.inc(1)` 的**计数**（不是幂等判断），
 *   两边都调就会把一次识别记成两次，日限 50 会实际变成只有 25 次可用。
 *   所以只在 starter 扣一次，worker 只读 Key、不扣。
 */
async function checkKeyAndQuota(skipQuota) {
  const local = localConfig();
  const apiKey = process.env.LLM_API_KEY || local.LLM_API_KEY;
  if (!apiKey) {
    return { ok: false, res: { ok: false, message: '云函数未配置 LLM_API_KEY（环境变量或 config.local.js）' } };
  }
  if (skipQuota) return { ok: true, apiKey: apiKey, local: local };

  // 频率限制：配额放在服务端，客户端绕不过去。
  // 计数系统本身故障时 quota.consume 会返回 ok=true（放行），不影响正常使用。
  let openid = '';
  try {
    const ctx = cloud.getWXContext ? cloud.getWXContext() : null;
    openid = (ctx && ctx.OPENID) || '';
  } catch (e) {
    console.warn('aiParse 取不到 openid，跳过配额检查', e && (e.errMsg || e.message));
  }
  try {
    const gate = await quota.consume(cloud.database(), openid, Date.now());
    if (!gate.ok) return { ok: false, res: { ok: false, message: gate.message, quota: true } };
  } catch (e) {
    // consume 内部已经吞掉了绝大多数异常；这里再兜一层，确保配额逻辑
    // **永远不会**让功能整体不可用
    console.warn('aiParse 配额检查异常，本次放行', e && (e.errMsg || e.message));
  }
  return { ok: true, apiKey: apiKey, local: local };
}

/**
 * 跑一次图片识别，返回**与主入口完全一致**的响应结构。
 *
 * 抽出来是为了让"同步路径"和"异步 worker"用**同一份代码**。
 * 两处各写一份必然会漂移：改了 prompt 或返回字段后只改了一边，
 * 表现为"同一种图有时候能识别、有时候不能"，极难排查。
 *
 * @param {object} opt {image, mode, existingCourses}
 */
async function recognizeImage(opt) {
  const image = opt.image;
  const mode = opt.mode;

  // worker 调用时 skipQuota 为 true —— 配额已经在 starter 扣过了
  const guard = await checkKeyAndQuota(!!opt.skipQuota);
  if (!guard.ok) return guard.res;

  // 图片必须走视觉模型：纯文本模型会"看图"失败但不报错，
  // 而是返回一个空内容的对象，最终表现成"识别不出待办"，很难排查。
  const model = process.env.LLM_VISION_MODEL || guard.local.LLM_VISION_MODEL || VISION_MODEL;

  try {
    const client = new OpenAI({
      apiKey: guard.apiKey,
      baseURL: process.env.LLM_BASE_URL || guard.local.LLM_BASE_URL || DEFAULT_BASE_URL,
      timeout: IMAGE_TIMEOUT_MS,
      maxRetries: 1
    });
    // 注意：nlTodo.* 的第一个参数是 **deps 对象**，必须带 chatWithTools 字段。
    // 早期版本这里直接传了一个裸回调函数，导致 deps.chatWithTools 为 undefined，
    // 每次调用都抛错 -> 静默降级为纯规则。模型实际上从未被调用过。
    const deps = {
      chatWithTools: (messages, tools) => client.chat.completions.create({
        model: model,
        messages: messages,
        tools: tools,
        tool_choice: 'auto',
        max_tokens: MAX_TOKENS
      })
    };

    if (mode === 'course') {
      const res = await nlTodo.parseCoursesFromImage(deps, image, {
        existingCourses: opt.existingCourses || []
      });
      return {
        ok: true,
        courses: res.courses,
        rejected: res.rejected,
        notes: res.notes,
        missingCount: res.missingCount,
        recognized: res.recognized !== false,
        model: model
      };
    }

    if (mode === 'multi') {
      const res = await nlTodo.parseTransactionsFromImage(deps, image);
      return {
        ok: true,
        transactions: res.transactions,
        summary: res.summary,
        source: res.source,
        recognized: res.recognized !== false,
        model: model,
        degraded: res.source === 'rule'
      };
    }

    const task = await nlTodo.parseImage(deps, image);
    return { ok: true, task: task, model: model, degraded: false };
  } catch (e) {
    const reason = (e && e.message) || String(e);
    // 图片没有规则兜底可用——规则引擎看不到像素，硬降级只会得到一条
    // 日期是"今天"、内容为空的假待办。如实报错，让用户换张图重试。
    console.error('aiParse 图片识别失败', '(' + mode + ')', reason);
    return {
      ok: false,
      message: reason.indexOf('换张更清晰') >= 0
        ? reason : '图片识别失败，请换一张更清晰的图片重试'
    };
  }
}

/**
 * 把一次识别跑在**后台**，并立刻返回 taskId。
 *
 * ## 为什么必须异步（实测依据）
 *
 * 2026-12 真实调用测量的结果：
 *   - 4.4KB 的极小图 → **4989ms**，勉强成功；
 *   - 17KB 图 → 失败；510KB 图 → 失败。
 *
 * 也就是说 **慢的是视觉模型本身（约 4.5 秒），与图片大小几乎无关** ——
 * 把图压到 1/100 照样要 5 秒。所以"压缩图片"解决不了这个问题。
 *
 * 而云函数被平台卡在 3 秒（函数级超时，代码里把它调大也没用）。
 * 唯一的结构性解法：**让"客户端在等的那次调用"变成毫秒级**，
 * 真正的重活交给"没有客户端在等"的后台调用去跑。
 *
 * ## 为什么把图存进数据库，而不是再传一次
 *
 * 680KB 的 base64 再传一遍要多付一次传输开销，而存库后 worker
 * 只收几十字节的 taskId、自己去读图，路径更短也更可控。
 *
 * ## 为什么顺序是"先写库、再调 worker"
 *
 * 反过来的话，worker 可能先跑完并写入结果，随后被这里的
 * `status: 'pending'` 初始化覆盖掉，客户端就永远等不到结果了。
 * 这个顺序不能换。
 */
async function startImageTask(db, image, mode, existingCourses) {
  const taskId = 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  try {
    await db.collection(TASK_COLLECTION).add({
      data: {
        _id: taskId,
        status: 'pending',
        mode: mode,
        existingCourses: existingCourses || [],
        image: image,
        result: null,
        error: '',
        createdAt: Date.now()
      }
    });
  } catch (e) {
    // 存不下就如实报错。不能返回一个"永远查不到结果"的 taskId ——
    // 那会让用户在"识别中"上白等，比直接失败更糟。
    return {
      ok: false,
      message: '识别任务创建失败，请稍后重试（' + ((e && e.message) || '未知原因') + '）'
    };
  }

  // 不 await：云端调用是异步的，这里返回后 worker 继续在后台跑。
  // worker 有自己的执行预算，且**没有客户端在等它** ——
  // 那 3 秒限制落在"调用方等待"这件事上，不落在真正耗时的工作上。
  // 写成 async 立即执行函数，并把「发起调用」这件事的结果如实落库：
  // 若这次调用根本没发出去（如函数提前被回收），必须能看到原因，
  // 否则任务永远停在 pending，用户只会白等。
  (async () => {
    try {
      const r = await cloud.callFunction({ name: 'aiParse', data: { imageTaskId: taskId } });
      // 正常情况下 worker 已经把结果写好了；这里只在上面的写回失败时兜底。
      const inner = (r && r.result) || {};
      if (!inner || inner.ok !== true) {
        await db.collection(TASK_COLLECTION).doc(taskId).update({
          data: { status: 'failed', image: '', error: (inner && inner.message) || '识别失败' }
        }).catch(() => {});
      }
    } catch (e) {
      console.error('aiParse worker 调用失败', taskId, (e && (e.errMsg || e.message)) || e);
      await db.collection(TASK_COLLECTION).doc(taskId).update({
        data: {
          status: 'failed', image: '',
          error: '识别服务未启动：' + String((e && (e.errMsg || e.message)) || e).slice(0, 120)
        }
      }).catch(() => {});
    }
  })();

  return { ok: true, async: true, taskId: taskId };
}

/**
 * 查询一次异步识别的结果。客户端每隔约 2 秒来问一次。
 *
 * 超过 TTL 直接判过期，**不给无限等待** —— 否则 worker 一旦异常退出，
 * 用户会一直看着"识别中"，比明确报错更糟。
 */
async function getImageTask(db, taskId) {
  const id = String(taskId || '').trim();
  if (!/^t[a-z0-9]{6,40}$/.test(id)) return { ok: false, message: '任务号无效' };

  let doc = null;
  try {
    const r = await db.collection(TASK_COLLECTION).doc(id).get();
    doc = r && r.data;
  } catch (e) {
    // 查不到（不存在 / 权限 / 集合缺失）统一按"过期"处理：
    // 对用户来说这三者的正确动作都是"重新识别"。
    return { ok: false, message: '任务不存在或已过期，请重新识别' };
  }
  if (!doc) return { ok: false, message: '任务不存在或已过期，请重新识别' };

  if (Date.now() - (doc.createdAt || 0) > TASK_TTL_MS) {
    return { ok: false, expired: true, message: '识别超时，请重新试一次' };
  }
  if (doc.status === 'done') {
    return { ok: true, status: 'done', result: doc.result || null };
  }
  if (doc.status === 'failed') {
    return { ok: false, status: 'failed', message: doc.error || '图片识别失败，请换一张更清晰的图片重试' };
  }
  return { ok: true, status: doc.status || 'pending' };
}

/** 真正跑识别的 worker，由 `startImageTask` 在云端再调一次本函数触发。 */
async function runImageTask(db, taskId) {
  const id = String(taskId || '').trim();
  if (!/^t[a-z0-9]{6,40}$/.test(id)) return { ok: false, message: '任务号无效' };

  let doc = null;
  try {
    const r = await db.collection(TASK_COLLECTION).doc(id).get();
    doc = r && r.data;
  } catch (e) {
    return { ok: false, message: '任务不存在' };
  }
  if (!doc) return { ok: false, message: '任务不存在' };

  // 幂等守卫：已经跑完的任务**直接返回已有结果**，不再跑一次。
  // 为什么必须加：结果写回时会把 image 清空（''），重跑就会拿空图去问模型，
  // 必然报错并把这个任务从 done 覆盖成 failed —— 用户看到"识别失败"，
  // 但结果其实早就拿到过。重试可能发生在网络抖动或人工排查时。
  if (doc.status === 'done' || doc.status === 'failed') {
    return doc.status === 'done'
      ? { ok: true, status: 'done', result: doc.result || null }
      : { ok: false, status: 'failed', message: doc.error || '图片识别失败，请换一张更清晰的图片重试' };
  }

  // 记下"worker 确实启动了"。诊断时靠它区分
  // 「调用没发出去」和「调用了但识别失败」—— 这两种原因的修法完全不同。
  try {
    await db.collection(TASK_COLLECTION).doc(id).update({ data: { status: 'running' } });
  } catch (e) { /* 标记失败不影响主流程 */ }

  const result = await recognizeImage({
    image: doc.image,
    mode: doc.mode || 'single',
    existingCourses: doc.existingCourses || [],
    // 配额已由 starter 扣过，这里不能再扣一次（见 checkKeyAndQuota 注释）
    skipQuota: true
  });

  // 结果写回后**清掉图**：识别已经完成，再留着 base64 白占空间与费用。
  const patch = result.ok
    ? { status: 'done', result: result, image: '' }
    : { status: 'failed', image: '', error: result.message || '识别失败' };
  try {
    await db.collection(TASK_COLLECTION).doc(id).update({ data: patch });
  } catch (e) {
    console.error('aiParse 异步结果写回失败', id, (e && e.message) || e);
  }
  return result;
}

/**
 * 文本路径的识别。**保持同步**：文本输入本来就小、也不慢，
 * 而且失败时还能降级为本地规则解析——不需要异步。
 *
 * 逻辑与原主入口完全一致，只是搬了个位置（图片路径抽走后才看得清）。
 */
async function recognizeText(opt) {
  const guard = await checkKeyAndQuota();
  if (!guard.ok) return guard.res;

  const multi = opt.multi;
  const courseTable = opt.courseTable;
  const model = process.env.LLM_MODEL || guard.local.LLM_MODEL || DEFAULT_MODEL;

  try {
    const client = new OpenAI({
      apiKey: guard.apiKey,
      baseURL: process.env.LLM_BASE_URL || guard.local.LLM_BASE_URL || DEFAULT_BASE_URL,
      timeout: TIMEOUT_MS,
      maxRetries: 1
    });
    // 注意：nlTodo.* 的第一个参数是 **deps 对象**，必须带 chatWithTools 字段。
    // 早期版本这里直接传了一个裸回调函数，导致 deps.chatWithTools 为 undefined，
    // 每次调用都抛错 -> 静默降级为纯规则。模型实际上从未被调用过。
    const deps = {
      chatWithTools: (messages, tools) => client.chat.completions.create({
        model: model,
        messages: messages,
        tools: tools,
        tool_choice: 'auto',
        max_tokens: MAX_TOKENS
      })
    };

    if (courseTable) {
      // 课表识别。文本走普通模型。
      const res = await nlTodo.parseCoursesFromText(deps, opt.text, {
        existingCourses: opt.existingCourses || []
      });
      return {
        ok: true,
        courses: res.courses,
        rejected: res.rejected,
        notes: res.notes,
        missingCount: res.missingCount,
        recognized: res.recognized !== false,
        model: model
      };
    }

    if (multi) {
      // 多事务模式：文本用本地规则裁决日期
      const res = await nlTodo.parseTransactions(deps, opt.text);
      return {
        ok: true,
        transactions: res.transactions,
        summary: res.summary,
        source: res.source,
        recognized: res.recognized !== false,
        model: model,
        degraded: res.source === 'rule'
      };
    }

    const task = await nlTodo.parse(deps, opt.text);
    return { ok: true, task: task, model: model, degraded: false };
  } catch (e) {
    const reason = (e && e.message) || String(e);

    if (multi) {
      // 多事务的文本路径**不在这里降级**：nlTodo.parseTransactions 内部
      // 已经处理了"模型没给结构化结果"的情况（退回单条规则解析并标注 source=rule）。
      // 能走到这里说明是网络/鉴权这类硬失败，再降级一次会掩盖真实故障。
      console.error('aiParse 多事务调用失败', reason);
      return { ok: false, message: 'AI 服务暂时不可用，请稍后重试' };
    }

    // 关键：失败原因只进日志，**不放进返回值**。
    // 云函数的返回值会跨到客户端，把内部错误（可能含 URL、模型名等）带出去没必要。
    // 排查请到【云开发控制台 -> 云函数 -> 日志】看这一行。
    console.error('aiParse 模型调用失败，已降级为规则解析', reason);
    // 文本路径降级为纯规则解析——"能用但不够聪明"好过"直接报错"。
    return {
      ok: true,
      task: nlTodo.parseByRules(opt.text),
      degraded: true,
      message: '模型暂时不可用，已用本地规则解析'
    };
  }
}


exports.main = async (event) => {
  // 版本握手（发布收尾）：传 {"ping": true} 返回本函数**当前部署代码**的版本。
  //
  // 为什么必须有这个入口：收尾复核时发现线上跑的是旧代码，而当时**无法确认**
  // 这件事 —— 没有任何入口能问出"你这份代码是什么时候的"。
  // 有了 ping，部署是否生效可以被直接读出来，而不是靠"我点过上传了"。
  //
  // 放在最前面：它不读库、不调模型、不花配额，应该在任何校验之前返回。
  if (event && event.ping) {
    return Object.assign({ ok: true, fn: 'aiParse', ping: true }, codeVersion.info());
  }

  // 上线自检：在云开发控制台的"云函数 → 测试"里传 {"selfCheck": true} 即可。
  // 存在的理由：集合是否存在、权限是否配好、触发器是否启用，这些**云函数
  // 自己都读不到**（wx-server-sdk 没有权限 API，也拿不到腾讯云临时密钥），
  // 只能靠人眼看控制台。这里把手能自动查的部分一次查完并打印明确结论，
  // 让人只需要确认剩下的、真正必须人工看的那几项。
  if (event && event.selfCheck) return selfCheck();

  // 异步图片识别：立刻返回 taskId，真正的识别在后台跑。
  // 客户端拿 taskId 轮询 ai_tasks（见 getImageTask）。
  // 为什么要异步：视觉模型本身要约 4.5 秒，而云函数被平台卡在 3 秒，
  // 同步等必然超时（实测 4.4KB 的图都要 4989ms）。详见 startImageTask 注释。
  // 注意用 != null 而不是真值判断：任务号是空串时也必须进分支，
  // 否则会掉到下面的"请先输入内容"，提示与真实问题（任务号非法）对不上。
  if (event && event.imageTaskId != null) {
    return runImageTask(cloud.database(), event.imageTaskId);
  }

  // 轮询一次异步识别的结果。客户端每隔约 2 秒来问一次，直到
  // status 为 done / failed，或超过 TTL（见 getImageTask）。
  if (event && event.imageTaskResult != null) {
    return getImageTask(cloud.database(), event.imageTaskResult);
  }

  const text = String((event && event.text) || '').trim();
  const image = String((event && event.image) || '').trim();
  const isImage = !!image;
  // 多事务模式：返回 0..N 条事务（新界面用）。单条模式保留给旧入口，
  // 两者共用同一套模型配置与配额，只差 prompt 与返回结构。
  const multi = !!(event && event.multi);
  // 课表识别模式：把课表截图转成统一课程结构（任务3）。
  // 与多事务模式互斥；同样是"模型只读字面内容，归一化交给代码"。
  const courseTable = !!(event && event.courseTable);
  // 客户端传上来的"已有课程"只用于**标记疑似重复**，不参与任何写入。
  // 仍然限制条数与字段，避免被当成免费的存储通道。
  const existingCourses = (Array.isArray(event && event.existingCourses)
    ? event.existingCourses.slice(0, 200) : [])
    .map((c) => ({
      name: String((c && c.name) || '').slice(0, 60),
      dayOfWeek: Number((c && c.dayOfWeek) || 0),
      startSection: Number((c && c.startSection) || 0),
      endSection: Number((c && c.endSection) || 0)
    }));

  // 文本路径：同步返回，本来就有规则兜底、也不慢，不需要异步。
  if (!isImage) {
    if (!text) return { ok: false, message: '请先输入内容' };
    // 多事务模式下输入可能是一整段聊天记录，上限放宽到 300 字
    // （与 utils/nlTodo.js 的 parseTransactions 校验保持一致）
    const limit = multi ? 300 : 100;
    if (text.length > limit) {
      return { ok: false, message: '内容太长了，请精简到 ' + limit + ' 字以内' };
    }
    return recognizeText({ text: text, multi: multi, courseTable: courseTable, existingCourses: existingCourses });
  }

  // 图片路径：异步。理由见 startImageTask 的注释（视觉模型本身约 4.5 秒，
  // 而云函数被平台卡在 3 秒，同步等必然超时）。
  const mode = resolveImageMode(event, image);
  if (!mode.ok) return { ok: false, message: mode.message };

  // 入参有问题要在**建任务之前**就报出来，否则用户会先拿到 taskId、
  // 等几秒后才看到"图片太大"这种本该立刻知道的事。
  const guard = await checkKeyAndQuota();
  if (!guard.ok) return guard.res;

  return startImageTask(cloud.database(), image, mode.mode, existingCourses);
};