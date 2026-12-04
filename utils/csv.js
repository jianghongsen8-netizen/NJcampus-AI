// 简单 CSV 解析：支持引号包裹的字段（含逗号、换行）
function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const src = (text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const WEEK_DAY_NAMES = {
  周一: 1, 周二: 2, 周三: 3, 周四: 4, 周五: 5, 周六: 6, 周日: 7
};

function normalizeDay(value) {
  const s = String(value || '').trim();
  if (/^[1-7]$/.test(s)) return Number(s);
  if (WEEK_DAY_NAMES[s]) return WEEK_DAY_NAMES[s];
  return null;
}

// 支持一门课一周多次：'周二、周四' / '1,3' / '1，3' / '周二,周四'
function parseDays(value) {
  const s = String(value || '').trim();
  if (!s) return [];
  const out = [];
  s.split(/[,，、;；/\s]+/).forEach((part) => {
    const d = normalizeDay(part);
    if (d) out.push(d);
  });
  return Array.from(new Set(out)).sort((a, b) => a - b);
}

// "1-16" / "1-16,18" / "3,5,7" → 数字数组
function parseWeeks(value) {
  const s = String(value || '').trim();
  if (!s) return [];
  const out = [];
  s.split(/[,，;；、\s]+/).forEach((part) => {
    const m = part.match(/^(\d+)\s*[-~至]\s*(\d+)$/);
    if (m) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      const lo = a <= b ? a : b;
      const hi = a <= b ? b : a;
      for (let i = lo; i <= hi; i++) out.push(i);
    } else if (/^\d+$/.test(part)) {
      out.push(Number(part));
    }
  });
  return Array.from(new Set(out)).sort((a, b) => a - b);
}

function parseOddEven(value) {
  const s = String(value || '').trim();
  if (s.indexOf('单') >= 0) return 1;
  if (s.indexOf('双') >= 0) return 2;
  return 0;
}

// 表头：课程名,星期,开始节次,结束节次,周次,单双周,地点,教师
// 星期支持多个（如 '周二、周四' 或 '1,3'），会拆成多条课程记录返回
function courseFromRow(row) {
  const cells = row.map((c) => String(c || '').trim());
  const name = cells[0] || '';
  const days = parseDays(cells[1]);
  const start = Number(cells[2]) || 1;
  const end = Number(cells[3]) || start;
  const weeks = parseWeeks(cells[4] || '1-16');
  const oddEven = parseOddEven(cells[5]);
  const location = cells[6] || '';
  const teacher = cells[7] || '';
  if (!name || !days.length) return [];
  return days.map((day) => ({
    name,
    dayOfWeek: day,
    startSection: start,
    endSection: end,
    weeks,
    oddEven,
    location,
    teacher
  }));
}

module.exports = { parseCSV, courseFromRow, parseWeeks, parseDays };
