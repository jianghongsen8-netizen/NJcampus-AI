/**
 * 课程表截图 OCR 识别。
 *
 * 前置配置（必须）：
 * 1. 开通腾讯云文字识别（OCR）服务：https://console.cloud.tencent.com/ocr
 * 2. 获取 SecretId / SecretKey：https://console.cloud.tencent.com/cam/capi
 * 3. 在本云函数的【配置 -> 环境变量】中添加：
 *      TENCENT_SECRET_ID、TENCENT_SECRET_KEY
 *    （可选：OCR_REGION，默认 ap-shanghai）
 *
 * 免费额度：表格识别、通用印刷体识别各 1000 次/月。
 *
 * 识别策略：
 * 1. 尝试调用"表格识别"，但只有检测到星期表头和表头下方内容时才返回单元格结果；
 * 2. 课表色块/虚线网格不满足表格结构时，降级为通用印刷体识别，返回文字+坐标，
 *    由前端按星期表头和节次标签恢复 7x12 网格。
 */
const cloud = require('wx-server-sdk');
const tencentcloud = require('tencentcloud-sdk-nodejs');
const codeVersion = require('./lib/codeVersion');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const OcrClient = tencentcloud.ocr.v20181119.Client;

function createOcrClient() {
  const secretId = process.env.TENCENT_SECRET_ID;
  const secretKey = process.env.TENCENT_SECRET_KEY;
  const missing = [];
  if (!secretId) missing.push('TENCENT_SECRET_ID');
  if (!secretKey) missing.push('TENCENT_SECRET_KEY');
  if (missing.length) {
    const err = new Error('未配置环境变量: ' + missing.join(', '));
    err.code = 'ENV_MISSING';
    throw err;
  }
  return new OcrClient({
    credential: { secretId, secretKey },
    region: process.env.OCR_REGION || 'ap-shanghai',
    profile: {
      httpProfile: { endpoint: 'ocr.tencentcloudapi.com' }
    }
  });
}

// 云存储路径前缀：ocr/<openid>/<时间戳>.<ext>
const UPLOAD_PREFIX = 'ocr/';

/**
 * 判断 fileID 是否属于调用者。
 *
 * 为什么不用 `path.indexOf(OPENID) >= 0`：
 *   那是子串匹配——只要 openid 出现在路径的任意位置就算通过，语义不对。
 *   正确语义是「路径里的 owner 段**等于**调用者的 openid」。
 *
 * 为什么删掉了"旧格式放行"：
 *   早期版本上传到 ocr/xxx.jpg（不含 openid），当时的代码为了不破坏老客户端
 *   而选择放行。但那等于**任何登录用户只要拿到别人的 fileID，就能借这个云函数
 *   读取他人的截图并消耗 OCR 额度**。现在客户端（utils/ocr.js:30）已经统一
 *   上传到 ocr/<openid>/xxx.jpg，仓库里不存在会产生旧格式路径的客户端代码，
 *   兼容分支没有存在必要，只会留下一个可利用的口子。
 *
 * @param {string} fileID 云存储文件 ID
 * @param {string} openid 调用者 openid
 * @returns {{ok: boolean, reason?: string, owner?: string}}
 */
function checkFileOwnership(fileID, openid) {
  if (!fileID) return { ok: false, reason: '缺少 fileID' };
  if (!openid) return { ok: false, reason: '未获取到用户身份' };

  let path;
  try {
    path = decodeURIComponent(String(fileID).split('?')[0]);
  } catch (e) {
    // 非法百分号编码会让 decodeURIComponent 抛错，不能让它冒到外层
    return { ok: false, reason: '文件路径不合法' };
  }

  const segments = path.split('/').filter(Boolean);
  const idx = segments.lastIndexOf('ocr');
  if (idx < 0 || idx + 1 >= segments.length) {
    return { ok: false, reason: '文件路径不符合上传约定' };
  }

  const owner = segments[idx + 1];
  // 'anonymous' 是客户端在拿不到 openid 时的兜底值（utils/ocr.js:29）。
  // 这种文件没有归属，任何人都不能读——否则谁先猜到路径谁就能读。
  if (!owner || owner === 'anonymous') {
    return { ok: false, reason: '该文件没有归属信息，无法校验权限', owner: owner };
  }
  if (owner !== openid) {
    return { ok: false, reason: '无权访问该文件', owner: owner };
  }
  return { ok: true, owner: owner };
}

exports.main = async (event) => {
  // 版本握手（发布收尾）：传 {"ping": true} 返回当前部署代码的版本。
  // 见 lib/codeVersion.js 顶部的说明：没有这个入口就无法确认线上是哪一版。
  if (event && event.ping) {
    return Object.assign({ ok: true, fn: 'ocrSchedule', ping: true }, codeVersion.info());
  }

  const fileID = event && event.fileID;
  if (!fileID) {
    return { ok: false, message: '缺少 fileID' };
  }

  // 必须校验调用者：否则任何人只要猜到/拿到一个 fileID，
  // 就能借这个云函数读取云存储里的任意文件并消耗 OCR 额度。
  const { OPENID } = cloud.getWXContext();
  const ownership = checkFileOwnership(fileID, OPENID);
  if (!ownership.ok) {
    console.warn('ocrSchedule 归属校验未通过', ownership.reason, '调用者:', OPENID || '(无)', '文件:', fileID);
    return { ok: false, message: ownership.reason === '无权访问该文件' ? '无权访问该文件' : ownership.reason };
  }

  // 分段计时：3 秒上限下，"哪一段吃掉了预算"必须可观测。
  // 真机截图比测试图重得多（1206x2622、两千多字），没有这个只能靠猜。
  // 放在 try 外面是为了 finally 里也能读到。
  const t = { t0: Date.now() };

  try {
    const dl = await cloud.downloadFile({ fileID });
    t.download = Date.now() - t.t0;
    const base64 = dl.fileContent.toString('base64');
    t.encode = Date.now() - t.t0 - t.download;
    t.bytes = dl.fileContent.length;

    const client = createOcrClient();
    t.client = Date.now() - t.t0 - t.download - t.encode;

    let result;
    // 表格识别只在**客户端明确说是课表**时才跑。
    //
    // 为什么必须这样：表格识别和通用识别是**串行**的（先试表格、不是课表再降级），
    // 两次 OCR 加起来在 3 秒预算下必然超时（真机实测 -504003）。
    // 而"随手拍的通知截图"根本不可能是课表 —— 为它先跑一次注定被丢弃的表格识别，
    // 是纯浪费预算。客户端用 `table` 字段说明意图：只有课表页会传 true。
    // 不传（老客户端）时按 false 处理：宁可偶尔漏掉表格路径，也不能让所有图都超时。
    const wantTable = !!(event && event.table === true);

    if (wantTable) {
      try {
        const tableStart = Date.now();
        const tableResp = await client.RecognizeTableOCR({ ImageBase64: base64 });
        t.tableOcr = Date.now() - tableStart;
        const cells = normalizeTableCells(tableResp.TableDetections);
        // 表格接口有时会把手机状态栏/标题当成普通单元格；只有具备
        // 至少两个星期表头且存在表头下方内容时，才把结果交给表格解析器。
        if (looksLikeScheduleTable(cells)) {
          result = { ok: true, mode: 'table', count: cells.length, cells };
        } else {
          t.tableRejected = true;
        }
      } catch (tableErr) {
        t.tableOcr = Date.now() - t.t0 - t.download - t.encode - t.client;
        t.tableError = String(tableErr.errMsg || tableErr.message || tableErr).slice(0, 120);
        console.warn('表格识别不可用，降级为通用文字识别', t.tableError);
      }
    } else {
      t.tableSkipped = true;
    }

    if (!result) {
      // 兜底：通用印刷体识别 + 坐标
      const textStart = Date.now();
      const resp = await client.GeneralBasicOCR({ ImageBase64: base64 });
      t.textOcr = Date.now() - textStart;
      const items = (resp.TextDetections || [])
        .map((it) => ({
          text: (it.DetectedText || '').trim(),
          x: it.ItemPolygon ? it.ItemPolygon.X : 0,
          y: it.ItemPolygon ? it.ItemPolygon.Y : 0,
          w: it.ItemPolygon ? it.ItemPolygon.Width : 0,
          h: it.ItemPolygon ? it.ItemPolygon.Height : 0,
          confidence: it.Confidence || 0
        }))
        .filter((i) => i.text);
      result = { ok: true, mode: 'text', count: items.length, items };
    }

    result.timings = Object.assign({}, t, { total: Date.now() - t.t0 });
    delete result.timings.t0;
    return result;
  } catch (e) {
    console.error('ocrSchedule 调用失败', e.errMsg || e.message || e);
    return { ok: false, message: e.errMsg || e.message || String(e), timings: Object.assign({}, t, { total: Date.now() - t.t0 }) };
  } finally {
    // 课表截图属于个人隐私，识别完立即删除，避免长期留在云存储里。
    // 放在 finally 里：无论识别成功还是抛异常都会走到，不会把图片留在云上。
    //
    // 已知残余风险：若云函数"超时被杀"，finally 不会执行，图片会留下。
    // 云函数无法自建定时清理，需要在【云开发控制台 → 云存储】定期人工清理，
    // 或后续单独做一个"清理孤儿文件"的定时云函数。
    try {
      await cloud.deleteFile({ fileList: [fileID] });
    } catch (e) {
      // 这条日志要能被检索到——删除失败意味着用户隐私图片仍留在云存储，
      // 不是"可忽略"。日志里带上 fileID 便于人工清理。
      console.error('ocrSchedule 清理临时图片失败，需人工清理', fileID, e.errMsg || e.message || e);
    }
  }
};

// 把表格识别的单元格结果归一化（支持合并单元格的行列范围）
function normalizeTableCells(tables) {
  const all = [];
  (tables || []).forEach((t) => {
    (t.Cells || []).forEach((cell) => {
      const text = (cell.Text || '').trim();
      if (!text) return;
      all.push({
        text,
        rowTl: cell.RowTl || 0,
        rowBr: cell.RowBr || cell.RowTl || 0,
        colTl: cell.ColTl || 0,
        colBr: cell.ColBr || cell.ColTl || 0
      });
    });
  });
  return all;
}

function looksLikeScheduleTable(cells) {
  const names = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  const headers = (cells || []).filter((c) => names.some((n) => c.text.indexOf(n) >= 0));
  const days = new Set();
  headers.forEach((c) => names.forEach((n, i) => { if (c.text.indexOf(n) >= 0) days.add(i + 1); }));
  if (days.size < 2) return false;
  const headerRow = Math.min.apply(null, headers.map((c) => c.rowTl));
  return (cells || []).some((c) => c.rowTl > headerRow && c.colTl >= 0 && c.text.length >= 2);
}
