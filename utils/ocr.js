/**
 * 截图识别（OCR）的完整流程：上传 -> 调云函数 -> 返回课程候选。
 *
 * 抽出来的原因：`pages/schedule/schedule.js` 原本把上传、云函数调用、
 * 两种识别结果的解析、以及加载提示全塞在一个 60 多行的 runOcr 里，
 * 页面既管 UI 又管业务流程。这里把**业务流程**独立出来，页面只负责 UI。
 *
 * 依赖注入说明：通过参数接收 `wx`，是为了能在 Node 里用桩测试，
 * 不必真的跑在小程序环境里。页面调用时传全局 wx 即可。
 *
 * 注意：云函数在识别完成后会删除云存储里的原图（隐私考虑），
 * 所以重试必须重新上传，不能复用旧的 fileID。
 */
const scheduleOcr = require('./scheduleOcr');
const imagePrep = require('./imagePrep');

/** 识别模式说明（供 UI 提示用）。 */
const MODE_LABEL = {
  table: '表格识别',
  text: '文字识别'
};

/** 云开发是否可用：本地模式下无法使用截图识别。 */
function isReady(store, wxApi) {
  return !!(store && store.getMode && store.getMode() === 'cloud' && wxApi && wxApi.cloud);
}

/**
 * 拼上传路径。带 openid 便于云函数据此校验文件归属。
 *
 * 拿不到 openid 时返回空串——**不能**退化成 'anonymous'：
 * 那种路径没有归属信息，云函数无法校验权限，只能整体拒绝。
 * 与其上传成功后被拒，不如在本地就明确失败，省一次无效上传。
 */
function buildCloudPath(openid, ext) {
  if (!openid) return '';
  return 'ocr/' + openid + '/' + Date.now() + '.' + (ext || 'jpg');
}

/** 从临时文件路径推断扩展名（云函数按图片内容识别，扩展名仅用于命名）。 */
function extFromPath(filePath) {
  const m = /\.([a-zA-Z0-9]+)$/.exec(String(filePath || ''));
  const ext = m ? m[1].toLowerCase() : 'jpg';
  return ext === 'png' || ext === 'jpg' || ext === 'jpeg' ? ext : 'jpg';
}

/**
 * 把 OCR 的文字块按**阅读顺序**还原成纯文本。
 *
 * 为什么不能直接把 items 里的 text 用空格连起来：
 *   通用印刷体识别返回的数组顺序**不保证是阅读顺序**（实测会按识别置信度或
 *   内部扫描顺序打乱），直接拼接会得到"实验报告点前提交请于明天下午3"这种
 *   碎句。后续要交给 AI 做时间语义解析，语序错了就解析不出时间——
 *   而"时间"恰恰是这个产品的核心，错了用户还看不出来（会存成今天）。
 *   所以必须先按坐标分行、行内再按 x 排序。
 *
 * 行高用中位数而不是平均值：OCR 偶尔会把两行并成一块（bbox 高度翻倍），
 * 平均值会被这种异常值拉大，导致相邻两行被并成一行。
 *
 * @param {Array} items [{text, x, y, w, h}] 云函数返回的文字块（像素坐标）
 * @returns {string} 按行拼接的文本
 */
function itemsToText(items) {
  const list = (items || [])
    .map((it) => {
      const t = it || {};
      return {
        text: String(t.text || '').trim(),
        x: Number(t.x) || 0,
        y: Number(t.y) || 0,
        h: Number(t.h) || 0
      };
    })
    .filter((it) => it.text);
  if (!list.length) return '';

  // 行高取中位数；全为 0（缺坐标）时退化为固定值，保证仍能按 y 分行。
  const heights = list.map((it) => it.h).filter((h) => h > 0).sort((a, b) => a - b);
  const lineH = heights.length ? heights[Math.floor(heights.length / 2)] : 10;
  // 阈值取 0.6 倍行高：同一行的文字块中心 y 通常相差很小；
  // 取太小会把一行拆成两行，取太大（>1）会把相邻行并起来。
  const tol = Math.max(lineH * 0.6, 1);

  const rows = [];
  list
    .slice()
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .forEach((it) => {
      const last = rows[rows.length - 1];
      if (last && Math.abs(it.y - last.y) <= tol) {
        last.items.push(it);
        // 行基准 y 跟着走，避免同行的块逐个把基准拖偏
        last.y = (last.y * (last.items.length - 1) + it.y) / last.items.length;
      } else {
        rows.push({ y: it.y, items: [it] });
      }
    });

  return rows
    .map((row) => row.items.sort((a, b) => a.x - b.x).map((it) => it.text).join(''))
    .filter((line) => line)
    .join('\n');
}

/**
 * 把云函数返回结果转成纯文本（兼容表格 / 文字两种模式）。
 *
 * 表格模式返回的是单元格，notice 类截图一般走不到这里（云函数只在识别到
 * 星期表头时才返回 table），但课表截图会——那时把单元格文字拼起来仍比
 * 整体失败有用。
 */
function resultToText(result) {
  if (!result || !result.ok) return '';
  if (result.mode === 'table') {
    return (result.cells || []).map((c) => String((c && c.text) || '').trim()).filter(Boolean).join(' ');
  }
  return itemsToText(result.items || []);
}

/**
 * 上传一张图并做 OCR，返回**纯文本**（不解析成课程，也不建待办）。
 *
 * 与 recognize() 的分工：
 *   recognize()      面向「课表」—— 要的是 7x12 网格里的课程候选；
 *   recognizeText()  面向「任意含文字的图」—— 要的只是图上的字，
 *                    拿到后交给 AI 做时间语义解析（见 pages/index）。
 *   两条路复用同一个云函数与同一次上传，不重复部署。
 *
 * @returns {Promise<{text: string, mode: string, count: number}>}
 */
function recognizeText(wxApi, store, tempFilePath) {
  if (!tempFilePath) return Promise.reject(new Error('没有拿到图片'));
  if (!isReady(store, wxApi)) return Promise.reject(new Error('图片识别需先接入云开发'));

  return new Promise((resolve, reject) => {
    wxApi.getImageInfo({
      src: tempFilePath,
      success: (info) => resolve(info),
      fail: () => reject(new Error('读取图片失败，请重新选择'))
    });
  }).then((info) => {
    const me = store.getUser() || {};
    // 先缩图再上传。
    //
    // 为什么这一步对 OCR 有用（而对视觉模型没用）：OCR 是逐像素找字，耗时
    // **随像素量下降**；视觉模型要"看懂画面"，耗时不随像素下降。真机截图
    // 1206x2622，缩到长边 1600 能砍掉约六成像素，而印刷体正文仍清晰可读。
    // 这直接决定能不能塞进云函数的 3 秒预算。
    return imagePrep.downscaleForUpload(wxApi, tempFilePath).then((prep) => {
      const sendPath = prep.path || tempFilePath;
      const sendW = prep.width || info.width;
      const sendH = prep.height || info.height;
      const cloudPath = buildCloudPath(me._openid, extFromPath(sendPath));
      if (!cloudPath) throw new Error('登录状态异常，请重新进入小程序后再试');
      return wxApi.cloud.uploadFile({ cloudPath, filePath: sendPath })
        .then((up) => {
          if (!up || !up.fileID) throw new Error('图片上传失败');
          return wxApi.cloud.callFunction({
            name: 'ocrSchedule',
            data: {
              fileID: up.fileID,
              width: sendW,
              height: sendH,
              // 明确说明"这张图不是课表"。
              //
              // 云函数默认会先试一次表格识别、不是课表再降级跑通用识别 ——
              // 那是**串行两次 OCR**，在 3 秒预算下等于必然超时（真机实测
              // -504003）。这个入口拿到的永远是"随手拍的通知截图"，
              // 直接告诉云函数跳过表格那一步。
              table: false
            }
          });
        })
        .then((res) => {
          const result = (res && res.result) || {};
          if (!result.ok) {
            // 云函数把"为什么失败"放在 message 里（未配密钥 / 超时 / 无权访问）。
            // 原样抛出而不是统一成"识别失败"—— 否则用户和排查者都看不出原因（见 D-21）。
            throw new Error(result.message || '识别失败');
          }
          return {
            text: resultToText(result),
            mode: result.mode || 'text',
            count: result.count || 0
          };
        });
    });
  });
}

/** 把云函数返回的原始结果转成课程候选列表（兼容表格/文字两种模式）。 */
function candidatesFromResult(result, width, height) {
  if (!result || !result.ok) return [];
  if (result.mode === 'table') return scheduleOcr.tableCandidates(result.cells || []);
  return scheduleOcr.textCandidates(result.items || [], width, height);
}

/**
 * 上传并识别一张课表截图。
 *
 * @param {object} wxApi  全局 wx（注入以便测试）
 * @param {object} store  services/store
 * @param {string} tempFilePath 本地临时图片路径
 * @returns {Promise<{candidates: Array, mode: string, width: number, height: number}>}
 *          失败时 reject，错误信息可直接展示给用户
 */
function recognize(wxApi, store, tempFilePath) {
  if (!tempFilePath) return Promise.reject(new Error('没有拿到图片'));
  if (!isReady(store, wxApi)) return Promise.reject(new Error('截图识别需先接入云开发'));

  return new Promise((resolve, reject) => {
    wxApi.getImageInfo({
      src: tempFilePath,
      success: (info) => resolve(info),
      // 原实现这里只弹"读取图片失败"，不告诉调用方原因；改为 reject 统一处理
      fail: () => reject(new Error('读取图片失败，请重新选择'))
    });
  }).then((info) => {
    const me = store.getUser() || {};
    const cloudPath = buildCloudPath(me._openid, extFromPath(tempFilePath));
    // 拿不到 openid 就没有归属信息，云函数必然拒绝。在本地先说清楚，
    // 而不是上传完再收到一个"无权访问"。
    if (!cloudPath) {
      throw new Error('登录状态异常，请重新进入小程序后再试');
    }
    return wxApi.cloud.uploadFile({ cloudPath, filePath: tempFilePath })
      .then((up) => {
        if (!up || !up.fileID) throw new Error('图片上传失败');
        return wxApi.cloud.callFunction({
          name: 'ocrSchedule',
          data: {
            fileID: up.fileID,
            width: info.width,
            height: info.height,
            // 这个入口就是"识别课表"，表格识别那一步可能真的用得上，保留。
            // 注意这里**不做降采样**：表格识别靠行列网格还原课程，
            // 缩图会削弱网格线条，得不偿失。
            table: true
          }
        });
      })
      .then((res) => {
        const result = (res && res.result) || {};
        if (!result.ok) {
          throw new Error(result.message || '识别失败');
        }
        return {
          candidates: candidatesFromResult(result, info.width, info.height),
          mode: result.mode || 'text',
          width: info.width,
          height: info.height
        };
      });
  });
}

module.exports = { MODE_LABEL, isReady, buildCloudPath, extFromPath, candidatesFromResult, recognize, itemsToText, resultToText, recognizeText };
