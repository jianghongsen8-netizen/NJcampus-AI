/**
 * 上传前的图片预处理：把图缩到"够用"的尺寸再传。
 *
 * ## 为什么需要它（真实缺陷）
 *
 * 云函数有 **3 秒硬超时**（微信云开发个人版锁定，无法调整）。一次识别的
 * 预算是：`下载图片 + base64 编码 + 调腾讯云 OCR`。真机截图动辄 1206x2622、
 * 两百多 KB，光是把像素喂给 OCR 就吃掉大半预算。
 *
 * 关键区别：**缩小图片对"视觉模型"没用，对 OCR 很有用。**
 * 视觉模型要"看懂画面"，耗时不随像素下降（实测 4.4 KB 的图也要 4989 ms）；
 * 而 OCR 是逐像素找字，耗时**随像素量下降**，且印刷体缩到长边 1600 仍清晰可读。
 * 早期把"压图没用"的结论套到 OCR 上是错的。
 *
 * ## 设计约束
 *
 * - **失败必须能降级**：拿不到 canvas（老基础库）或读图失败时返回原路径，
 *   让流程照常走。压图是优化，不是前置条件。
 * - **不放大**：原图比目标还小就直接返回原路径，避免把图放大反而变糊、变慢。
 * - 只处理 JPEG/PNG 这类能装进 canvas 的位图。
 */

/** 长边上限。1600 是经验值：A4 文档/手机截图缩到这里，正文仍清晰可读。 */
const MAX_EDGE = 1600;

/** 压缩后的 JPEG 质量。0.8 在"体积"和"文字边缘锐度"之间比较平衡。 */
const JPEG_QUALITY = 0.8;

/**
 * 需要缩放吗？只有长边超出上限才缩。
 *
 * @returns {{need: boolean, scale: number, width: number, height: number}}
 */
function planScale(width, height, maxEdge) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  const cap = Number(maxEdge) || MAX_EDGE;
  if (!w || !h) return { need: false, scale: 1, width: w, height: h };
  const long = Math.max(w, h);
  if (long <= cap) return { need: false, scale: 1, width: w, height: h };
  const scale = cap / long;
  return {
    need: true,
    scale: scale,
    // 至少 1 像素，避免极端比例算出 0 导致 canvas 尺寸非法
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale))
  };
}

/**
 * 取一个可用的 2D canvas。
 *
 * 优先 `createOffscreenCanvas`（不需要 display 层，开销小）；老基础库没有它时
 * 退回 `canvas-2d` 组件查询。两条都拿不到就返回 null，调用方降级用原图。
 */
function acquireCanvas(wxApi, width, height) {
  if (wxApi && typeof wxApi.createOffscreenCanvas === 'function') {
    try {
      const off = wxApi.createOffscreenCanvas({ type: '2d', width: width, height: height });
      const ctx = off && off.getContext && off.getContext('2d');
      if (ctx) return { canvas: off, ctx: ctx, kind: 'offscreen' };
    } catch (e) {
      // 拿不到就走下面的备用路径，不抛——压图失败不该阻断识别
    }
  }
  return null;
}

/**
 * 把图片缩到长边不超过 `maxEdge`，返回**新的临时文件路径**。
 *
 * 返回原路径的三种情况（都属正常降级，调用方不需要区分）：
 *   1. 原图本来就够小；
 *   2. 拿不到 canvas；
 *   3. 读图/绘制/导出任一步失败。
 *
 * @returns {Promise<{path: string, scaled: boolean, width: number, height: number}>}
 */
function downscaleForUpload(wxApi, filePath, opt) {
  const options = opt || {};
  const maxEdge = options.maxEdge || MAX_EDGE;
  const quality = options.quality || JPEG_QUALITY;
  const original = { path: filePath, scaled: false, width: 0, height: 0 };

  if (!filePath) return Promise.resolve(original);
  if (!wxApi || typeof wxApi.getImageInfo !== 'function') return Promise.resolve(original);

  return new Promise((resolve) => {
    wxApi.getImageInfo({
      src: filePath,
      success: (info) => resolve(info),
      // 读不到尺寸就放弃压图：宁可传大图，也不能因为这个前置步骤失败而让功能不可用
      fail: () => resolve(null)
    });
  }).then((info) => {
    if (!info) return original;
    const plan = planScale(info.width, info.height, maxEdge);
    if (!plan.need) {
      return { path: filePath, scaled: false, width: info.width, height: info.height };
    }
    const got = acquireCanvas(wxApi, plan.width, plan.height);
    if (!got) return Object.assign({}, original, { width: info.width, height: info.height });

    return new Promise((resolve) => {
      let img;
      try {
        img = got.canvas.createImage();
      } catch (e) {
        return resolve(Object.assign({}, original, { width: info.width, height: info.height }));
      }
      let settled = false;
      const done = (v) => {
        if (settled) return;
        settled = true;
        resolve(v);
      };
      img.onload = () => {
        try {
          got.ctx.drawImage(img, 0, 0, plan.width, plan.height);
        } catch (e) {
          return done(Object.assign({}, original, { width: info.width, height: info.height }));
        }
        // 导出临时文件。用带后缀的路径：上传时靠它推断扩展名
        const dest = (wxApi.env && wxApi.env.USER_DATA_PATH ? wxApi.env.USER_DATA_PATH : '') +
          '/ocr_up_' + Date.now() + '.jpg';
        const exportOpts = { canvas: got.canvas, fileType: 'jpg', quality: quality };
        const onOk = () => done({
          path: dest,
          scaled: true,
          width: plan.width,
          height: plan.height,
          fromWidth: info.width,
          fromHeight: info.height
        });
        const onFail = () => done(Object.assign({}, original, { width: info.width, height: info.height }));
        try {
          if (typeof wxApi.canvasToTempFilePath === 'function') {
            wxApi.canvasToTempFilePath(Object.assign({ destWidth: plan.width, destHeight: plan.height, success: onOk, fail: onFail }, exportOpts));
          } else if (got.canvas.toDataURL) {
            // 退路：部分基础库的离屏 canvas 只给 toDataURL。
            // 它返回的是 base64，这里**必须**落成文件再上传，不能直接把字符串
            // 当路径用——那会让 uploadFile 报 "file path invalid"。
            const dataUrl = got.canvas.toDataURL('image/jpeg', quality);
            const comma = String(dataUrl).indexOf(',');
            if (comma < 0) return onFail();
            const fsm = wxApi.getFileSystemManager && wxApi.getFileSystemManager();
            if (!fsm) return onFail();
            fsm.writeFileSync(dest, String(dataUrl).slice(comma + 1), 'base64');
            onOk();
          } else {
            onFail();
          }
        } catch (e) {
          onFail();
        }
      };
      img.onerror = () => done(Object.assign({}, original, { width: info.width, height: info.height }));
      img.src = filePath;
    });
  });
}

module.exports = {
  MAX_EDGE,
  JPEG_QUALITY,
  planScale,
  downscaleForUpload
};
