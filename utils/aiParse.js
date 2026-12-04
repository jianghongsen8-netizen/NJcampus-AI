/**
 * 自然语言待办的「页面侧」逻辑：可测试的部分都放这里，页面只管 UI。
 *
 * 真正解析在云函数 aiParse（API Key 不能进前端）。本模块负责：
 *   - 调用云函数并做结果归一化（云函数可能降级、可能报错）
 *   - 把解析结果翻译成人能看懂的一句话（给确认卡片用）
 *
 * 支持两种输入：文字（text）与图片（image，data URL）。图片走视觉模型，
 * 识别失败时**不降级**，因为规则引擎看不到像素。
 */

// 统一课程结构：课表视图要用它的星期名、周次压缩、字段中文名。
// 复用而不是重写——两处各写一份"周一..周日"迟早会不一致。
const courseStruct = require('./courseStruct.js');

/**
 * 调云函数的公共部分。文本与图片两条路径只差 data 字段，其余完全一致，
 * 所以合并在这里，避免两处校验逻辑跑偏。
 *
 * @param {object} deps
 * @param {object} deps.wx  wx 对象（注入以便测试）
 * @param {object} deps.config  全局配置（需含 AI_PARSE）
 * @param {object} data  传给云函数的业务字段
 * @param {string} emptyMessage 云端没返回 task 时的提示
 * @returns {Promise<{task, degraded: boolean, message: string}>}
 */
function callAiParse(deps, data, emptyMessage) {
  const wxApi = deps && deps.wx;
  const config = (deps && deps.config) || {};
  const name = config.AI_PARSE;
  if (!name) {
    return Promise.reject(new Error('未配置 AI_PARSE 云函数名'));
  }
  if (!wxApi || !wxApi.cloud || typeof wxApi.cloud.callFunction !== 'function') {
    return Promise.reject(new Error('请在微信中打开以使用 AI 功能'));
  }

  return new Promise((resolve, reject) => {
    wxApi.cloud.callFunction({
      name: name,
      data: data,
      success: (res) => {
        const result = res && res.result;
        if (!result) {
          reject(new Error('AI 返回为空'));
          return;
        }
        if (!result.ok) {
          // 额度用尽（云函数返回 `quota: true`）要能被调用方认出来 ——
          // 它不是"AI 坏了"，而是"今天用得太多了"，用户该看到的提示
          // 和处理方式都不一样（阶段六埋点需要把两者分开计数）。
          const e = new Error(result.message || 'AI 解析失败');
          if (result.quota) e.quota = true;
          reject(e);
          return;
        }
        if (!result.task) {
          reject(new Error(emptyMessage));
          return;
        }
        resolve({
          task: result.task,
          degraded: !!result.degraded,
          message: result.message || ''
        });
      },
      fail: (err) => {
        // 云函数本身调不通：未部署 / 参数超限 / 超时 / 无网络。
        // 交给共用翻译函数，避免把"参数超限"说成"网络问题"（见 D-21）。
        reject(new Error(describeCallFunctionError(err)));
      }
    });
  });
}

/**
 * 解析一句话。
 *
 * @param {object} deps
 * @param {string} text  用户输入
 * @returns {Promise<{task, degraded: boolean, message: string}>}
 */
function parseNaturalText(deps, text) {
  const input = String(text || '').trim();
  if (!input) {
    return Promise.reject(new Error('请先输入内容'));
  }
  return callAiParse(deps, { text: input }, 'AI 未返回待办内容');
}

/**
 * 解析一张图片（data URL）。
 *
 * @param {object} deps
 * @param {string} imageUrl data:image/...;base64,...
 * @returns {Promise<{task, degraded: boolean, message: string}>}
 */
function parseImage(deps, imageUrl) {
  const url = String(imageUrl || '').trim();
  if (!url) {
    return Promise.reject(new Error('请先选择图片'));
  }
  if (url.indexOf('data:image/') !== 0) {
    return Promise.reject(new Error('图片格式不支持，请重新选择'));
  }
  return callAiParse(deps, { image: url }, '没能从图片里识别出待办事项');
}

/**
 * 把 `wx.cloud.callFunction` 的 fail 原始错误翻译成用户看得懂的原因。
 *
 * ## 为什么要专门做这件事（缺陷 D-21）
 *
 * 原来三处 `fail` 分支各自写着同一段：
 *
 * ```js
 * if (未部署) return reject(new Error('云函数 aiParse 尚未部署'));
 * reject(new Error('AI 服务连接失败，请检查网络'));   // ← 兜底吃掉一切
 * ```
 *
 * 于是**参数超限**（真实错误 `data exceed maximum size`）被显示成
 * "请检查网络"。用户去查网络、开发者去查云函数，**都没问题** ——
 * 因为它其实根本不是网络问题。D-20 那个"图片识别全都不通"的缺陷
 * 之所以一直没被发现，就是因为这句话把原因盖住了。
 *
 * **规则：分不清原因时，宁可把原始信息一起显示，也不要替换掉它。**
 */
function describeCallFunctionError(err) {
  const raw = (err && (err.errMsg || err.message)) || '';

  if (raw.indexOf('not found') >= 0 || raw.indexOf('FunctionName') >= 0) {
    return '云函数 aiParse 尚未部署';
  }
  // 参数超限。压缩之后正常不该出现；真出现了也要说清是"图太大"，
  // 而不是让用户去查一个本来就正常的网络。
  if (raw.indexOf('exceed') >= 0 || raw.indexOf('maximum size') >= 0) {
    return '图片太大，发送失败。请换一张小一点的图，或先裁剪后再试';
  }
  if (raw.indexOf('timeout') >= 0 || raw.indexOf('time out') >= 0
    || raw.indexOf('timed out') >= 0 || raw.indexOf('-504003') >= 0
    || raw.indexOf('FUNCTIONS_TIME_LIMIT_EXCEEDED') >= 0) {
    // "timed out" 必须单独判：微信云函数超时的原文是
    // `errCode: -504003 | errMsg: Invoking task timed out after 3 seconds`，
    // 里面**没有** "timeout" 这个词，也没有 "time out"（有空格）。
    // 漏判的后果很实在：线上 9 条错误全部落进下面的兜底，被写成
    // "AI 服务连接失败，请检查网络"，害得排查方向跑到网络上（见 D-32 的姊妹项）。
    return '识别超时，请再点一次；若反复超时请换一张小一点的截图';
  }
  if (raw.indexOf('quota') >= 0 || raw.indexOf('limit') >= 0) {
    return 'AI 调用次数已达上限，请稍后再试';
  }
  // 兜底：保留原始错误。它可能不好看，但比一句错误的猜测有用。
  return raw ? 'AI 服务连接失败：' + raw : 'AI 服务连接失败，请检查网络';
}

/**
 * 图片压缩目标（base64 字符数上限，单位 KB）。
 *
 * ## 为什么必须有这一步
 *
 * `wx.cloud.callFunction` 的**参数有大小上限**，而图片是 base64 后
 * 塞进参数里的。实测（真机验收 D-20）：
 *
 * | 参数大小 | 结果 |
 * | --- | --- |
 * | 128KB | 通过 |
 * | 200KB | 失败，报 `data exceed maximum size` |
 *
 * 修好前这里没有压缩，一张普通手机截图（166KB）base64 后约 216KB，
 * **必然超限** —— 于是"AI 识别课表"和"待办图片识别"全都点不通，
 * 而客户端把它显示成"AI 服务连接失败，请检查网络"（见 D-21）。
 *
 * ## 这个数字是怎么定出来的
 *
 * 用 `图片压缩对照实验脚本` 做过对照实验：
 * 把仓库里含大量中文小字的图表压到 `q65 + 最长边 1100px`，
 * base64 约 93~96KB，交给视觉模型逐字读图，**读出内容与压缩前一致**
 * （字符集重叠 99.1%）。所以 110KB 是个既安全又保真的值。
 *
 * 留出余量是因为参数里除了图片还有 `existingCourses` 等字段。
 */
const IMAGE_MAX_B64_KB = 110;

/** 最长边上限（像素）。缩放是压小的主要手段，降质量是辅助。 */
const IMAGE_MAX_SIDE = 1100;

/** JPEG 质量。0.65 是实测出来的：文字仍清晰，体积可控。 */
const IMAGE_JPEG_QUALITY = 0.65;

/**
 * 用 canvas 重新绘制并导出，把图压到指定尺寸与体积。
 *
 * ## 为什么不用 `wx.compressImage`
 *
 * 因为它**不可靠**。实测（开发者工具 3.18.2）：
 * 一张 1206x2622 的文字截图（PNG 382KB）交给 `wx.compressImage(quality:65)`，
 * 产出 **458KB** —— **比原图还大**。它既没有可靠地降质量，也没有按需缩边，
 * 于是"压缩"这一步等于没做，图片识别照样发不出去。
 *
 * 而 canvas 的 `width`/`height`/`quality` 完全由我们决定，
 * 模拟器与真机行为一致，是**可控**的。
 *
 * ## 为什么缩边是主要手段
 *
 * 对文字截图降质量效果很差（文字边缘高频信息本来就多）。
 * 缩边才有效：1206px 宽缩到 1100px 内，像素数降到约 1/6。
 * 实测 1206x2622 → 505x1100 后 JPEG 仅 88KB，而文字仍可读
 * （见 `图片压缩对照实验脚本` 的对照实验，字符集重叠 99.1%）。
 *
 * 任何失败都返回 `null`，由调用方决定退回原图 —— 压缩是"尽量帮忙"，
 * 不该把原本能用的路径弄坏。
 */
function drawToCompressedFile(canvas, wxApi, filePath) {
  if (!canvas || !wxApi || typeof wxApi.getImageInfo !== 'function') {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    wxApi.getImageInfo({
      src: filePath,
      success: (info) => {
        const w = (info && info.width) || 0;
        const h = (info && info.height) || 0;
        if (!w || !h) {
          resolve(null);
          return;
        }
        // 只缩不放：本来就小的图不该被放大，否则白增体积
        const scale = Math.min(1, IMAGE_MAX_SIDE / Math.max(w, h));
        const tw = Math.max(1, Math.round(w * scale));
        const th = Math.max(1, Math.round(h * scale));

        try {
          const ctx = canvas.getContext('2d');
          canvas.width = tw;
          canvas.height = th;
          // 先铺白底：PNG 截图可能带透明通道，导出 JPEG 时透明会变黑
          ctx.setFillStyle('#ffffff');
          ctx.fillRect(0, 0, tw, th);
          const img = canvas.createImage();
          img.onload = () => {
            try {
              ctx.drawImage(img, 0, 0, tw, th);
              wxApi.canvasToTempFilePath({
                canvas: canvas,
                fileType: 'jpg',
                quality: IMAGE_JPEG_QUALITY,
                success: (r) => resolve((r && r.tempFilePath) || null),
                fail: () => resolve(null)
              });
            } catch (e) {
              resolve(null);
            }
          };
          img.onerror = () => resolve(null);
          img.src = filePath;
        } catch (e) {
          resolve(null);
        }
      },
      fail: () => resolve(null)
    });
  });
}

/**
 * 把一张本地图片压到参数上限以内。
 *
 * 需要调用方传入一个 canvas 节点（页面里用 `wx.createOffscreenCanvas` 建，
 * 或者 `<canvas type="2d">` 的节点）。传不了 canvas 时**原样返回**，
 * 让调用方照旧走原来的路径 —— 压缩失败不该让读图也失败。
 *
 * @param {object} wxApi
 * @param {string} filePath 本地临时文件路径
 * @param {object} canvas 用于重绘的 canvas 对象
 * @returns {Promise<string>} 压缩后的临时文件路径（压不了就是原路径）
 */
function compressImageForUpload(wxApi, filePath, canvas) {
  return drawToCompressedFile(canvas, wxApi, filePath).then((out) => out || filePath);
}

/**
 * 读图并压到上限以内，返回可直接提交的 data URL。
 *
 * 顺序是**先压再读**：压缩产出的是临时文件路径，读成 base64 才有大小，
 * 反过来先读就得把大 base64 读进内存再判断，白费一次 IO。
 */
function readImageAsDataUrl(wxApi, filePath, canvas) {
  return compressImageForUpload(wxApi, filePath, canvas).then((path) => new Promise((resolve, reject) => {
    if (!wxApi || typeof wxApi.getFileSystemManager !== 'function') {
      reject(new Error('当前环境不支持读取图片'));
      return;
    }
    wxApi.getFileSystemManager().readFile({
      filePath: path,
      encoding: 'base64',
      success: (res) => {
        const base64 = res && res.data;
        if (!base64) {
          reject(new Error('读取图片失败'));
          return;
        }
        resolve('data:image/jpeg;base64,' + base64);
      },
      fail: () => reject(new Error('读取图片失败，请重试'))
    });
  }));
}

/**
 * 把待办翻译成一句人话，用于确认卡片。
 * 例：今天 15:30 ·「交实验报告」
 */
function describeTask(task, today) {
  const t = task || {};
  const base = today || '';
  let dateLabel = String(t.date || '');
  if (base && dateLabel === base) dateLabel = '今天';

  const timeLabel = t.allDay || !t.time ? '全天' : t.time;
  const content = String(t.content || '').trim() || '(未识别到内容)';
  return dateLabel + ' ' + timeLabel + ' ·「' + content + '」';
}

/**
 * 供页面展示的确认信息。
 * 返回 { title, lines }，lines 里是"需要注意"的提示（模型算错被纠正、时间靠推断等）。
 */
function buildConfirmView(task, today) {
  const t = task || {};
  const lines = [];
  (t.notes || []).forEach((n) => {
    if (n) lines.push(String(n));
  });
  if (t.source === 'rule') {
    lines.push('本次未使用 AI，日期时间由本地规则解析');
  }
  if (t.allDay) {
    lines.push('未识别到具体时间，按「全天」处理');
  }
  return {
    title: describeTask(t, today),
    lines: lines,
    content: String(t.content || ''),
    date: String(t.date || ''),
    time: t.allDay ? '' : String(t.time || ''),
    // 地点：以前这里没有，导致 nlTodo 抽出的 place 在进入表单时被丢掉
    place: String(t.place || ''),
    source: t.source === 'ai' ? 'ai' : 'rule'
  };
}

/**
 * 轮询间隔（毫秒）。视觉模型本身约 4.5 秒，2 秒一次刚好既不刷屏也不太慢。
 */
const ASYNC_POLL_INTERVAL_MS = 2000;

/**
 * 轮询上限（毫秒）。到点就如实报"服务响应慢"，**不给无限等待** ——
 * 否则一旦后台 worker 异常退出，用户会永远停在"识别中"。
 */
const ASYNC_POLL_TIMEOUT_MS = 60000;

/**
 * 轮询一次异步识别的结果。
 *
 * @returns {Promise<{status:string, result:object|null, message?:string}>}
 *   status: `pending`（排队中）| `running`（已开始识别）| `done` | `failed`。
 *   注意 done / failed 都**不 reject** —— 那属于"查到了结果"，怎么处理由调用方定；
 *   只有"查不动"（网络/云函数故障）才 reject。
 */
function pollImageTask(wxApi, fnName, taskId) {
  return new Promise((resolve, reject) => {
    wxApi.cloud.callFunction({
      name: fnName,
      data: { imageTaskResult: taskId },
      success: (res) => {
        const r = res && res.result;
        if (!r) return reject(new Error('AI 返回为空'));
        // 云函数把"过期/不存在"也放在 ok=false 里，那同样是"查到了结果"
        if (r.ok) return resolve({ status: r.status || 'pending', result: r.result || null });
        resolve({ status: 'failed', result: null, message: r.message || '识别失败' });
      },
      fail: (err) => reject(new Error(describeCallFunctionError(err)))
    });
  });
}

/**
 * 发起图片识别并等待结果（异步）。返回云函数的**最终结果对象**。
 *
 * 抽成独立函数是因为**课表识别也走图片**，两条路的前半段完全一样：
 * 都是"毫秒级拿到 taskId → 客户端轮询"。重复实现必然漂移。
 *
 * ## 为什么图片必须异步（实测结论，不是设计偏好）
 *
 * 云函数被平台卡在 **3 秒**（函数级超时，改代码没用），而视觉模型本身
 * 要约 **4.5 秒** —— 实测 4.4KB 的极小图都要 4989ms，大图更慢。
 * 所以"把图压小"解决不了（详见云函数 aiParse 里 startImageTask 的注释）。
 *
 * 客户端看到的是：第一次调用毫秒级返回 taskId，然后**在客户端这边**等。
 *
 * @param {object} deps {wx, config}
 * @param {object} data {image, ...} 其余字段原样透传（如 multi / courseTable）
 */
function callImageParseAsync(deps, data, opt) {
  const wxApi = deps && deps.wx;
  const config = (deps && deps.config) || {};
  const name = config.AI_PARSE;
  // opt.taskId：调用方**已经**发起了任务时直接复用。
  // 这个入参不是可选的优化 —— 少了它就会把同样的 data 再发一遍，
  // 于是又建了一个多余的任务、白扣一次配额，而且第二次的"发起响应"
  // 会被误当成"轮询结果"（表现为"识别失败"，极难排查）。
  const existingTaskId = opt && opt.taskId;
  // 时钟可注入：只为了能测"轮询到上限"这条分支。
  // 不给全局 Date.now 打补丁 —— 测试是并发跑的，改全局会把别人的时间逻辑一起搅乱
  //（试过，直接把整个测试跑挂）。
  const nowFn = (opt && opt.now) || Date.now;
  if (!name) return Promise.reject(new Error('未配置 AI_PARSE 云函数名'));
  if (!wxApi || !wxApi.cloud || typeof wxApi.cloud.callFunction !== 'function') {
    return Promise.reject(new Error('请在微信中打开以使用 AI 功能'));
  }

  return Promise.resolve()
    .then(() => {
      // 已经有 taskId 就不再发一次请求
      if (existingTaskId) return { ok: true, async: true, taskId: existingTaskId };
      return new Promise((resolve, reject) => {
        wxApi.cloud.callFunction({
          name: name,
          data: data,
          success: (res) => {
            const r = res && res.result;
            if (!r) return reject(new Error('AI 返回为空'));
            if (!r.ok) {
              const e = new Error(r.message || 'AI 解析失败');
              if (r.quota) e.quota = true;
              return reject(e);
            }
            resolve(r);
          },
          fail: (err) => reject(new Error(describeCallFunctionError(err)))
        });
      });
    })
    .then((started) => {
    // 云端没走异步分支（例如还没部署新版云函数）—— 已经直接给了结果。
    // 客户端不依赖云函数版本，发布期间就少一种"必须同时更新"的坑。
    if (!started || !started.taskId) return started;

    const deadline = nowFn() + ASYNC_POLL_TIMEOUT_MS;
    // 为什么在**客户端**做延迟：after-delay 是纯等待（sleep），
    // 它不消耗云端时间，所以不受云函数 3 秒限制。真正耗时的是后台那次
    // worker 调用（没有客户端在等它）。
    //
    // 注意：延迟必须让出事件循环、让上面的 deadline 判断有机会跑；
    // 用真实 setTimeout 保证这一点（测试里靠注入时钟来缩短，不改全局）。
    const delay = (opt && opt.delay) || ((ms) => new Promise((ok) => setTimeout(ok, ms)));

    const tick = () => {
      if (nowFn() > deadline) {
        const e = new Error('AI 服务响应较慢，请稍后重试');
        e.timeout = true;
        return Promise.reject(e);
      }
      return pollImageTask(wxApi, name, started.taskId).then((r) => {
        if (r.status === 'done') return r.result;
        if (r.status === 'failed') {
          // taskFailed 标记的用途：调用方要区分"识别本身失败（可重试）"
          // 和"网络/服务故障"，两者给用户的提示与动作都不一样。
          const e = new Error(r.message || '图片识别失败，请换一张更清晰的图片重试');
          e.taskFailed = true;
          return Promise.reject(e);
        }
        // pending / running：还没好，等下一轮
        return delay(ASYNC_POLL_INTERVAL_MS).then(tick);
      });
    };
    return tick();
  });
}

/**
 * 多事务解析：调云函数拿 transactions（0/1/N 条）。
 *
 * 与 parseNaturalText/parseImage 的区别：
 *   - 契约不同：那两条返回 **一条** task；这条返回 **数组**，允许为空。
 *   - 空数组是**合法结果**（图/文本里确实没有待办），不当作错误。
 *     只有"云端连结构化结构都没给出来"才算失败。
 *
 * @param {object} deps
 * @param {object} data {text} 或 {image}
 * @returns {Promise<{transactions:Array, summary:object, source:string, recognized:boolean}>}
 */
/**
 * 判断一个**已经翻译过**的错误是不是云函数执行超时。
 *
 * 为什么要在客户端专门认这件事：云开发个人版把云函数执行超时**硬锁在 3 秒**
 * （控制台字段只读，改不了），而文本解析要调一次外部 LLM —— 线上实测三次
 * 耗时 3522 / 2509 / 531 ms，**中位数 2509 ms，余量只剩约 0.5 秒**。
 * 也就是说偶发超时不是 bug，是这套约束下的常态。
 *
 * 既然超时是常态，正确的产品行为就不是"弹个错误让用户自己再点一次"，
 * 而是**自动再试一次**：第一次调用已经把云函数和模型连接都预热了，
 * 重试通常只要 1.5~2 秒就能返回。用户几乎察觉不到，比看到错误好得多。
 *
 * 注意 `describeCallFunctionError` 已经把这个错误翻译成了
 * "识别超时，请再点一次；……"，所以这里**按翻译后的文案**匹配，
 * 而不是去匹配原始报文 —— 翻译层是唯一负责解释报文的地方。
 */
function isTimeoutError(err) {
  const text = String((err && (err.message || err.errMsg)) || '');
  return text.indexOf('识别超时') >= 0
    || text.indexOf('-504003') >= 0
    || text.indexOf('timed out') >= 0
    || text.indexOf('FUNCTIONS_TIME_LIMIT_EXCEEDED') >= 0;
}

/**
 * 调一次多事务解析。文本与图片共用，差别只在 data 字段。
 *
 * @param {object} deps
 * @param {object} data {text} 或 {image}
 * @returns {Promise<Object>} 云函数返回体（成功时）
 */
function callMultiParseOnce(deps, data) {
  const wxApi = deps && deps.wx;
  const config = (deps && deps.config) || {};
  const name = config.AI_PARSE;
  if (!name) return Promise.reject(new Error('未配置 AI_PARSE 云函数名'));
  if (!wxApi || !wxApi.cloud || typeof wxApi.cloud.callFunction !== 'function') {
    return Promise.reject(new Error('请在微信中打开以使用 AI 功能'));
  }

  return new Promise((resolve, reject) => {
    wxApi.cloud.callFunction({
      name: name,
      data: Object.assign({ multi: true }, data),
      success: (res) => {
        const result = res && res.result;
        if (!result) return reject(new Error('AI 返回为空'));
        if (!result.ok) {
          // 同 callAiParse：额度用尽要让调用方能认出来
          const e = new Error(result.message || 'AI 解析失败');
          if (result.quota) e.quota = true;
          return reject(e);
        }
        resolve(result);
      },
      fail: (err) => {
        reject(new Error(describeCallFunctionError(err)));
      }
    });
  });
}

/**
 * 带一次自动重试的多事务解析。
 *
 * **只对「纯文本 + 超时」重试**，三条边界都是有意的：
 *   1. 不重试图片 —— 图片走异步任务，本来就不会同步超时；而且重试会重复
 *      发起一次视觉模型调用（真实花费）。
 *   2. 不重试额度用尽 —— 重试也不会变，只会多烧一次配额检查。
 *   3. 只重试一次 —— 连续两次超时说明服务确实有问题，继续重试只会让用户
 *      对着转圈等更久，此时如实报错更有用。
 *
 * `deps.retryDelay` 可注入（测试里传 0 免得白等）；生产默认 1 秒。
 *
 * ## 已知代价：重试会让配额多扣一次（想清楚了，接受）
 *
 * 云端 `checkKeyAndQuota` 在**入口就扣配额**（`quota.consume` 是原子条件自增），
 * 所以一次"超时 + 重试"会扣 2 次，而不是 1 次。
 *
 * 考虑过做"同一请求不重复扣"的幂等方案（客户端生成 requestId，云端记已扣过的
 * id），**决定不做**，因为代价比收益大：
 *
 *   1. 把扣减移到模型调用之后，等于让脚本在扣减前无限触发 LLM 花费 ——
 *      那是**安全性倒退**，而"入口即扣"正是防滥用能成立的原因。
 *   2. 幂等要新增存储、TTL 清理和一个新集合，还要重新验证一遍
 *      "并发下不会漏扣" —— 这是配额的**核心安全性质**，动它风险不小。
 *   3. 收益很小：日限 50 是按用户的（`_id = openid`），超时本身是偶发，
 *      用户手动重试也不常见。
 *
 * 这个取舍是**明确选定的**，不是遗漏。若将来发现重试率很高（埋点里
 * `aiParseRetry` 频繁出现），再回头做幂等不迟。
 */
function callMultiParse(deps, data) {
  const isText = !!(data && data.text && !data.image);
  const retryDelay = (deps && typeof deps.retryDelay === 'number') ? deps.retryDelay : 1000;

  return callMultiParseOnce(deps, data).catch((err) => {
    if (!isText || !isTimeoutError(err)) throw err;
    // 记一笔：重试率能反映"余量是否真的不够"，是后续要不要改异步的判据
    try {
      const wxApi = deps && deps.wx;
      if (wxApi && typeof wxApi.reportEvent === 'function') {
        wxApi.reportEvent('sys_error', { code: 'timeout', op: 'aiParseRetry', retried: 1 });
      }
    } catch (e) { /* 埋点失败绝不影响重试 */ }
    return new Promise((resolve) => {
      setTimeout(resolve, retryDelay);
    }).then(() => callMultiParseOnce(deps, data));
  }).then((result) => {
    // 图片走的是**异步**识别（云函数 3 秒超时 vs 视觉模型约 4.5 秒，
    // 同步等必然超时）。这里把两步合成一步，调用方拿到的仍是最终结果。
    if (result && result.taskId) {
      // 时钟从 deps 取（测试注入用），**不能挂在 data 上** ——
      // data 会整体发给云函数，多带字段等于污染调用参数
      return callImageParseAsync(deps, Object.assign({ multi: true }, data), {
        taskId: result.taskId,
        now: (deps && deps.now) || Date.now,
        delay: deps && deps.delay
      });
    }
    if (!Array.isArray(result.transactions)) {
      // 云端没走多事务分支（例如旧版本云函数未部署）——明确报错，
      // 而不是把 undefined 当空数组，让用户以为"图里没有待办"
      throw new Error('AI 未返回事务列表，请重新部署 aiParse 云函数');
    }
    return {
      transactions: result.transactions,
      summary: result.summary || {},
      source: result.source || 'ai',
      // 文本路径可能降级为纯规则，需要让 UI 知道并提示
      degraded: !!result.degraded,
      message: result.message || ''
    };
  });
}

/** 多事务解析（文字）。 */
function parseTransactions(deps, text) {
  const input = String(text || '').trim();
  if (!input) return Promise.reject(new Error('请先输入内容'));
  return callMultiParse(deps, { text: input });
}

/** 多事务解析（图片，多模态）。 */
function parseTransactionsFromImage(deps, imageUrl) {
  const url = String(imageUrl || '').trim();
  if (!url) return Promise.reject(new Error('请先选择图片'));
  if (url.indexOf('data:image/') !== 0) {
    return Promise.reject(new Error('图片格式不支持，请重新选择'));
  }
  return callMultiParse(deps, { image: url });
}

/** 事务类型 -> 界面上的小标签配色 class（与 app.wxss 的 tag 体系对齐）。 */
const TYPE_TAG_CLASS = {
  homework: 'tx-tag-work',
  exam: 'tx-tag-exam',
  meeting: 'tx-tag-meet',
  activity: 'tx-tag-act',
  course: 'tx-tag-course',
  payment: 'tx-tag-pay',
  other: 'tx-tag-other'
};

/** 动作 -> 标签配色。取消/冲突是警示色，忽略是灰色。 */
const ACTION_TAG_CLASS = {
  create: 'act-create',
  update: 'act-update',
  supplement: 'act-supplement',
  cancel: 'act-cancel',
  duplicate: 'act-duplicate',
  conflict: 'act-conflict',
  clarify: 'act-clarify',
  ignore: 'act-ignore'
};

/**
 * 缺字段的**内部代号 → 用户能看懂的话 + 怎么补**。
 *
 * 为什么必须有这张表：`nlTodo` 记的缺失字段是内部代号（`title` / `date` / `time`），
 * 界面原来直接把数组渲染出来（`缺少信息：time`）—— 用户看到英文单词，也不知道该做什么。
 *
 * 产品决策（2026-12）：**用「缺什么 + 怎么补」替代「置信度」**。
 * 依据是评测结论：高/低置信档的日期正确率都是 100%（差值 0.0pp），
 * 置信度没有分辨力，展示它只会让用户产生虚假的放心；
 * 而"缺日期"是**可验证的事实**，用户看到就知道下一步做什么。
 * 详见 docs/产品决策记录.md。
 */
const MISSING_GUIDE = {
  title: { label: '要做什么', hint: '补一句这件事是什么，例如「交实验报告」' },
  // nlTodo 在"日期和钟点都没有"时记的是 time（见 nlTodo.js 的 missing 分支）。
  // 这时要一起补，所以提示里两个都提到。
  time: { label: '日期和时间', hint: '补一句什么时候，例如「下周三下午 3 点」' },
  date: { label: '日期', hint: '这一天已经知道，还缺是哪一天，例如「明天」' }
};

/** 把缺失代号数组转成可读文案。未知代号**原样保留**，不静默丢掉。 */
function describeMissing(missing) {
  const list = Array.isArray(missing) ? missing : [];
  return list.map((code) => {
    const g = MISSING_GUIDE[code];
    return g ? { code: String(code), label: g.label, hint: g.hint } : { code: String(code), label: String(code), hint: '' };
  });
}

/**
 * 一条事务当前"卡在哪、需要用户做什么"。
 *
 * 这是**业务状态**，不是置信度：它由 action 与缺失字段推导，完全可复现。
 * 触发条件里刻意**没有** confidence —— 这一条由测试锁住
 * ：置信度不参与任何执行判断。
 *
 * @returns {{tone:string, text:string, missing:Array, ask:string}}
 *   tone: 'conflict' | 'duplicate' | 'ask' | ''（'' = 正常，不需要额外提示）
 */
function buildTxStatusView(item) {
  const it = item || {};
  const action = String(it.action || '');
  const missing = describeMissing(it.tx ? it.tx.missing : it.missing);

  if (action === 'conflict') {
    return {
      tone: 'conflict',
      text: '这条和已有安排冲突，需要你决定留哪一个',
      missing: missing,
      ask: ''
    };
  }
  if (action === 'duplicate') {
    return {
      tone: 'duplicate',
      text: '这条看起来已经存在了，不需要重复建',
      missing: missing,
      ask: ''
    };
  }
  if (action === 'clarify') {
    // action=clarify 的唯一产品含义：**信息不够，建不出可信的日程**。
    // 所以这里必须具体说要补什么，而不是只说"需要确认"。
    const labels = missing.map((m) => m.label).filter(Boolean);
    const ask = labels.length
      ? '还缺：' + labels.join('、')
      : '关键信息不足';
    const hints = missing.map((m) => m.hint).filter(Boolean);
    return {
      tone: 'ask',
      text: ask,
      missing: missing,
      // 只给第一条补法，避免三条提示堆在一起变成噪音
      ask: hints.length ? hints[0] : '请把这条补完整，或直接手动新建'
    };
  }
  if (missing.length) {
    // create/update 也能缺字段（例如缺地点不影响建，但用户该知道）
    return { tone: '', text: '', missing: missing, ask: '' };
  }
  return { tone: '', text: '', missing: [], ask: '' };
}

/**
 * 把一条事务（含匹配结果）转成界面直接可渲染的视图对象。
 * 页面只负责摆放，不负责推导文案——这样文案能被测试覆盖。
 */
function buildTxView(item, today) {
  const it = item || {};
  const tx = it.tx || {};
  const target = it.target || null;
  const diff = it.diff || null;

  const dateLabel = tx.time && tx.time.date
    ? (today && tx.time.date === today ? '今天' : tx.time.date)
    : '';
  const timeLabel = tx.time && tx.time.time ? tx.time.time : '';
  const when = dateLabel ? (timeLabel ? dateLabel + ' ' + timeLabel : dateLabel + '（未指定时间）')
                         : '时间待确认';

  const changes = ((diff && diff.changes) || []).map((c) => ({
    label: c.label,
    from: c.from || '（空）',
    to: c.to
  }));
  const kept = ((diff && diff.missing) || []).map((x) => ({
    label: x.label,
    value: x.kept
  }));

  // 只有这几种动作允许用户勾选后执行
  const selectable = ['create', 'update', 'supplement', 'cancel'].indexOf(it.action) >= 0;
  // 默认勾选状态**只从 plan.confirmed 读**，不在这里另算一遍。
  // 之前这里用 it.action 重算，跟 txMatch.planUpdates 的初始值可能不一致，
  // 结果就是"界面显示已勾选、提交时什么都没发生"。
  const selected = it.confirmed === true && selectable;

  // 业务状态提示（替代置信度）。见 buildTxStatusView 的说明。
  const status = buildTxStatusView(it);

  return {
    planId: it.planId,
    action: it.action,
    actionLabel: it.actionLabel,
    actionClass: ACTION_TAG_CLASS[it.action] || 'act-other',
    typeLabel: tx.typeLabel || '',
    typeClass: TYPE_TAG_CLASS[tx.type] || 'tx-tag-other',
    title: tx.title || '(未识别到标题)',
    when: when,
    date: (tx.time && tx.time.date) || '',
    time: (tx.time && tx.time.time) || '',
    place: tx.place || '',
    relatedCourse: tx.relatedCourse || '',
    evidence: tx.evidence || '',
    corrections: (tx.corrections || []).slice(0, 4),
    missing: (tx.missing || []).slice(),
    // 缺失字段的可读版（label/hint）。界面用这个，不要直接渲染上面的代号数组。
    missingGuide: status.missing,
    // 状态提示：tone 决定配色，text 是"N 缺了哪些"，ask 是"怎么补"
    statusTone: status.tone,
    statusText: status.text,
    statusAsk: status.ask,
    // 匹配到的旧任务，展示给用户看"要改哪一条"
    targetTitle: target ? (target.title || target.content || '') : '',
    targetWhen: target ? [target.date || target.dueDate || '',
      target.time || target.dueTime || ''].filter(Boolean).join(' ') : '',
    changes: changes,
    kept: kept,
    reason: it.reason || '',
    selectable: selectable,
    selected: selected
  };
}

/** 汇总视图：给预览页顶部的统计条用。 */
function buildTxSummaryView(plans, today) {
  const list = Array.isArray(plans) ? plans : [];
  // 必须把整个 plan 传进去：buildTxView 要从 plan.confirmed 读勾选状态。
  // （只传 plan.tx 会让 confirmed 永远读不到 -> 界面永远显示未勾选。）
  const views = list.map((p) => buildTxView(p, today));
  const count = (a) => views.filter((v) => v.action === a).length;
  return {
    total: views.length,
    creatable: count('create') + count('update') + count('supplement'),
    cancelled: count('cancel'),
    duplicates: count('duplicate'),
    conflicts: count('conflict') + count('clarify'),
    ignored: count('ignore'),
    needAttention: count('conflict') + count('clarify'),
    withEvidence: views.filter((v) => v.evidence).length,
    views: views
  };
}

/**
 * 课表识别：把课表截图转成统一课程结构。
 *
 * 与 ocrSchedule（腾讯云 OCR）是两条**独立**路线：
 *   - 这条走多模态模型，不依赖腾讯云账号，装好就能用；
 *   - OCR 那条保持不动（见 pages/schedule 里原有的 OCR 入口）。
 * 先让用户有多模态可用，不必为了试功能先去开通付费服务。
 *
 * @returns {Promise<{courses, rejected, notes, missingCount, recognized}>}
 */
function parseCourseTableFromImage(deps, imageUrl, existingCourses) {
  const url = String(imageUrl || '').trim();
  if (!url) return Promise.reject(new Error('请先选择图片'));
  if (url.indexOf('data:image/') !== 0) {
    return Promise.reject(new Error('图片格式不支持，请重新选择'));
  }
  return callCourseParse(deps, { image: url, existingCourses: existingCourses });
}

/** 课表识别（粘贴课表文字）。 */
function parseCourseTableFromText(deps, text, existingCourses) {
  const input = String(text || '').trim();
  if (!input) return Promise.reject(new Error('请先输入课表内容'));
  return callCourseParse(deps, { text: input, existingCourses: existingCourses });
}

/** 两条路径共用的调用与结果归一化。 */
function callCourseParse(deps, data) {
  const wxApi = deps && deps.wx;
  const config = (deps && deps.config) || {};
  const name = config.AI_PARSE;
  if (!name) return Promise.reject(new Error('未配置 AI_PARSE 云函数名'));
  if (!wxApi || !wxApi.cloud || typeof wxApi.cloud.callFunction !== 'function') {
    return Promise.reject(new Error('请在微信中打开以使用 AI 功能'));
  }

  return new Promise((resolve, reject) => {
    wxApi.cloud.callFunction({
      name: name,
      data: Object.assign({ courseTable: true }, data),
      success: (res) => {
        const r = res && res.result;
        if (!r) return reject(new Error('AI 返回为空'));
        if (!r.ok) return reject(new Error(r.message || '课表识别失败'));
        resolve(r);
      },
      fail: (err) => {
        reject(new Error(describeCallFunctionError(err)));
      }
    });
  }).then((result) => {
    // 课表图片同样走异步（云函数 3 秒超时 vs 视觉模型约 4.5 秒）。
    // 文本路径不会带 taskId，直接进下面的转换。
    if (result && result.taskId) {
      return callImageParseAsync(deps, Object.assign({ courseTable: true }, data), {
        taskId: result.taskId,
        now: (deps && deps.now) || Date.now,
        delay: deps && deps.delay
      });
    }
    if (!Array.isArray(result.courses)) {
      // 云端没走课表分支（旧版云函数未部署）——明确报错，
      // 否则会把"没识别到课"误报成"这张图里没有课"
      throw new Error('AI 未返回课程列表，请重新部署 aiParse 云函数');
    }
    return {
      courses: result.courses,
      rejected: result.rejected || [],
      notes: result.notes || [],
      missingCount: result.missingCount || 0,
      recognized: result.recognized !== false
    };
  });
}

/**
 * 把识别出的课程转成界面可渲染的视图。
 * 与 buildTxView 同样的思路：文案在这里生成，页面只摆放。
 */
function buildCourseViews(courses) {
  const list = Array.isArray(courses) ? courses : [];
  return list.map((c, i) => ({
    idx: i,
    name: c.name || '',
    day: c.dayOfWeek || 0,
    dayLabel: c.dayOfWeek ? (courseStruct.DAY_NAMES[c.dayOfWeek] || '') : '',
    startSection: c.startSection || 0,
    endSection: c.endSection || 0,
    weeks: (c.weeks || []).slice(),
    weeksText: courseStruct.weeksToText(c.weeks),
    location: c.location || '',
    teacher: c.teacher || '',
    // 缺字段的课要在界面上标出来，让用户补，而不是默默存一条残缺记录
    missing: (c._missing || []).slice(),
    missingLabels: (c._missing || []).map((f) => courseStruct.FIELD_LABELS[f] || f),
    notes: (c._notes || []).slice(),
    duplicate: c.duplicate === true,
    summary: courseStruct.describeCourse(c)
  }));
}

module.exports = {
  parseNaturalText,
  parseImage,
  parseTransactions,
  parseTransactionsFromImage,
  parseCourseTableFromImage,
  parseCourseTableFromText,
  callMultiParse,
  // 超时自动重试的两个零件单独导出：重试是"用户几乎察觉不到"的隐式行为，
  // 正因为它不可见，才更需要能被断言钉住（否则哪天被改坏了也没人知道）。
  callMultiParseOnce,
  isTimeoutError,
  callCourseParse,
  readImageAsDataUrl,
  describeCallFunctionError,
  // 异步图片识别：云函数被平台卡在 3 秒、视觉模型要约 4.5 秒，
  // 图片只能"发起任务 + 客户端轮询"。这两个单独导出便于断言状态机。
  callImageParseAsync,
  pollImageTask,
  ASYNC_POLL_INTERVAL_MS,
  ASYNC_POLL_TIMEOUT_MS,
  // 图片压缩（D-20 修复）：单独导出，便于断言"压不了就原样返回"这条兜底契约
  compressImageForUpload,
  drawToCompressedFile,
  IMAGE_MAX_B64_KB,
  IMAGE_MAX_SIDE,
  IMAGE_JPEG_QUALITY,
  describeTask,
  buildConfirmView,
  buildTxView,
  buildTxSummaryView,
  // 业务状态提示（替代置信度）：可单独测试，也供其它页面复用
  buildTxStatusView,
  describeMissing,
  MISSING_GUIDE,
  buildCourseViews,
  TYPE_TAG_CLASS,
  ACTION_TAG_CLASS
};
