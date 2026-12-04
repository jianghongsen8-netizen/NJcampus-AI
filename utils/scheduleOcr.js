// 课程表截图 OCR 的几何解析。输入为腾讯云 OCR 的文字框或单元格，
// 输出为可供用户核对的课程候选，不直接写入课程数据。

const WEEK_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const DAY_RE = /(?:周|星期)\s*([一二三四五六日天1-7])/;

function dayFromText(text) {
  const m = String(text || '').replace(/\s/g, '').match(DAY_RE);
  if (!m) return 0;
  const v = m[1];
  if (/^[1-7]$/.test(v)) return Number(v);
  return '一二三四五六日天'.indexOf(v) + 1 > 7 ? 7 : '一二三四五六日天'.indexOf(v) + 1;
}

function center(item, width, height) {
  const x = Number(item.x) || 0;
  const y = Number(item.y) || 0;
  const w = Number(item.w) || 0;
  const h = Number(item.h) || 0;
  return { text: String(item.text || '').trim(), x: (x + w / 2) / width, y: (y + h / 2) / height, w: w / width, h: h / height };
}

function median(values) {
  if (!values.length) return 0;
  const a = values.slice().sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)];
}

function isNoise(text) {
  return /^(我的课表|全部课程|本周|上周|下周|课表|课程表|时间|节次|上午|下午|晚上|星期|周次)$/i.test(text) ||
    /^\d{4}[-/.]\d{1,2}/.test(text) || /第\s*\d+\s*周/.test(text);
}

function textCandidates(items, width, height) {
  const all = (items || []).map((x) => center(x, width, height)).filter((x) => x.text);
  if (!all.length) return [];

  // 星期表头可不在 OCR 返回数组的第一行，按匹配数量选择真正的表头。
  const headers = all.filter((x) => dayFromText(x.text));
  const headerDays = Array.from(new Set(headers.map((x) => dayFromText(x.text))));
  if (headerDays.length < 2) return [];
  const headerY = median(headers.map((x) => x.y));
  const dayX = {};
  headers.forEach((x) => {
    const day = dayFromText(x.text);
    if (dayX[day] === undefined || Math.abs(x.y - headerY) < Math.abs(dayX[day].y - headerY)) dayX[day] = x;
  });
  const knownX = Object.keys(dayX).map((d) => dayX[d].x).sort((a, b) => a - b);
  const spacing = median(knownX.slice(1).map((x, i) => x - knownX[i])) || 1 / 7;
  const left = Math.min.apply(null, knownX) - spacing * 0.55;
  const right = Math.max.apply(null, knownX) + spacing * 0.55;

  // 左侧的 1..12 是节次标签，用其真实坐标恢复行高；识别不到时再均匀切 12 行。
  const sectionMap = {};
  all.forEach((x) => {
    if (!/^(?:[1-9]|1[0-2])$/.test(x.text) || x.x > left || x.y <= headerY) return;
    const n = Number(x.text);
    if (!sectionMap[n] || x.y < sectionMap[n]) sectionMap[n] = x.y;
  });
  const sectionY = {};
  Object.keys(sectionMap).forEach((n) => { sectionY[n] = sectionMap[n]; });
  const ys = Object.keys(sectionY).map((n) => sectionY[n]).sort((a, b) => a - b);
  const rowHeight = median(ys.slice(1).map((y, i) => y - ys[i])) || (1 - headerY) / 12;
  const firstRow = ys.length ? ys[0] : headerY + rowHeight;
  const nearestDay = (x) => {
    let best = 0;
    let dist = Infinity;
    Object.keys(dayX).forEach((d) => {
      const delta = Math.abs(x - dayX[d].x);
      if (delta < dist) { dist = delta; best = Number(d); }
    });
    return dist <= spacing * 0.58 ? best : 0;
  };
  const nearestRow = (y) => {
    let row = Math.round((y - firstRow) / rowHeight) + 1;
    Object.keys(sectionY).forEach((n) => {
      if (Math.abs(y - sectionY[n]) < rowHeight * 0.45) row = Number(n);
    });
    return row >= 1 && row <= 12 ? row : 0;
  };

  const buckets = {};
  all.forEach((x) => {
    if (x.y <= headerY + rowHeight * 0.35 || x.x < left || x.x > right || !nearestDay(x.x) || isNoise(x.text)) return;
    // 表头下方紧邻的日期（如“14”“15”）不是节次内容。
    if (/^\d{1,2}$/.test(x.text) && x.y < firstRow - rowHeight * 0.25) return;
    if (/^(?:[1-9]|1[0-2])$/.test(x.text) && x.x < left + spacing * 0.25) return;
    const day = nearestDay(x.x);
    const row = nearestRow(x.y);
    if (!row) return;
    const key = day + ':' + row;
    (buckets[key] || (buckets[key] = [])).push(x);
  });

  const byDay = {};
  Object.keys(buckets).forEach((key) => {
    const parts = key.split(':');
    const day = Number(parts[0]);
    const row = Number(parts[1]);
    const text = buckets[key].sort((a, b) => a.y - b.y || a.x - b.x).map((x) => x.text).join(' ').replace(/\s+/g, ' ').trim();
    if (text) (byDay[day] || (byDay[day] = {}))[row] = text;
  });

  const result = [];
  Object.keys(byDay).forEach((d) => {
    const rows = byDay[d];
    const used = Object.keys(rows).map(Number).sort((a, b) => a - b);
    let run = [];
    const flush = () => {
      if (!run.length) return;
      const text = run.map((r) => rows[r]).join(' ').replace(/\s+/g, ' ').trim();
      if (text.length >= 2) result.push({ name: text, day: Number(d), dayLabel: WEEK_NAMES[Number(d) - 1], startSection: run[0], endSection: run[run.length - 1] });
      run = [];
    };
    used.forEach((r, i) => {
      if (!run.length || r === used[i - 1] + 1) run.push(r);
      else { flush(); run = [r]; }
    });
    flush();
  });
  return result.sort((a, b) => a.day - b.day || a.startSection - b.startSection);
}

function tableCandidates(cells) {
  const list = (cells || []).filter((c) => c && String(c.text || '').trim());
  const headers = list.filter((c) => dayFromText(c.text));
  const days = Array.from(new Set(headers.map((c) => dayFromText(c.text))));
  if (days.length < 2) return [];
  const headerRow = Math.min.apply(null, headers.map((c) => Number(c.rowTl) || 0));
  const colToDay = {};
  headers.filter((c) => Number(c.rowTl) === headerRow).forEach((c) => { colToDay[c.colTl] = dayFromText(c.text); });
  const seen = new Set();
  return list.filter((c) => Number(c.rowTl) > headerRow && colToDay[c.colTl] && !isNoise(c.text) && !/^(?:[1-9]|1[0-2])$/.test(String(c.text).trim()))
    .filter((c) => { const key = [c.rowTl, c.rowBr, c.colTl, c.colBr, c.text].join(':'); if (seen.has(key)) return false; seen.add(key); return true; })
    .map((c) => ({ name: String(c.text).trim(), day: colToDay[c.colTl], dayLabel: WEEK_NAMES[colToDay[c.colTl] - 1], startSection: Math.max(1, Number(c.rowTl) - headerRow), endSection: Math.min(12, Math.max(1, Number(c.rowBr || c.rowTl) - headerRow)) }))
    .filter((c) => c.name.length >= 2)
    .sort((a, b) => a.day - b.day || a.startSection - b.startSection);
}

module.exports = { dayFromText, textCandidates, tableCandidates };
