// 索引 0 = 周一 ... 6 = 周日，配合 weekday() 的"周一=1"约定使用：WEEK_NAMES[weekday(d) - 1]。
const WEEK_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

function pad2(n) {
  return n < 10 ? '0' + n : '' + n;
}

function formatDate(date) {
  const d = date instanceof Date ? date : new Date(date);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

function parseDate(str) {
  const parts = String(str).split('-').map(Number);
  return new Date(parts[0], parts[1] - 1, parts[2]);
}

function today() {
  return formatDate(new Date());
}

function addDays(str, n) {
  const d = parseDate(str);
  d.setDate(d.getDate() + n);
  return formatDate(d);
}

// 周一 = 1 ... 周日 = 7
function weekday(str) {
  const d = parseDate(str);
  const w = d.getDay();
  return w === 0 ? 7 : w;
}

function getMonday(date) {
  const d = date instanceof Date ? new Date(date) : new Date(date);
  const day = d.getDay() === 0 ? 7 : d.getDay();
  d.setDate(d.getDate() - (day - 1));
  d.setHours(0, 0, 0, 0);
  return d;
}

// 计算某个日期是学期第几周（1 起）
function weekNumber(dateStr, semesterStart) {
  const start = parseDate(semesterStart);
  const end = parseDate(dateStr);
  const diff = Math.floor((end - start) / 86400000);
  return Math.floor(diff / 7) + 1;
}

// 第 N 周的周一
function mondayOfWeek(week, semesterStart) {
  const start = parseDate(semesterStart);
  start.setDate(start.getDate() + (week - 1) * 7);
  return start;
}

// 生成某月的日历网格（含前导空位，凑满 7 的倍数）。
// 注意：本网格按"周日为第一列"排列，必须与 calendar 页表头 ['日','一',...,'六'] 保持一致。
// 若把这里改成周一起始，表头也要同步改，否则日期与星期会整体错位一天。
function monthGrid(year, month) {
  const first = new Date(year, month, 1);
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cells = [];
  for (let i = 0; i < first.getDay(); i++) cells.push(null); // getDay(): 0=周日
  for (let d = 1; d <= daysInMonth; d++) {
    cells.push({ date: year + '-' + pad2(month + 1) + '-' + pad2(d), day: d });
  }
  while (cells.length % 7 !== 0) cells.push(null);
  return cells;
}

function timeLabel(dateStr) {
  const t = today();
  if (dateStr === t) return '今天';
  if (dateStr === addDays(t, 1)) return '明天';
  if (dateStr === addDays(t, -1)) return '昨天';
  const d = parseDate(dateStr);
  return WEEK_NAMES[d.getDay() === 0 ? 6 : d.getDay() - 1];
}

function diffDays(a, b) {
  return Math.round((parseDate(b) - parseDate(a)) / 86400000);
}

function daysLabel(dateStr) {
  const diff = diffDays(today(), dateStr);
  if (diff < 0) return '已逾期 ' + (-diff) + ' 天';
  if (diff === 0) return '今天到期';
  if (diff === 1) return '明天到期';
  return '还有 ' + diff + ' 天';
}

function formatMonthYear(dateStr) {
  const d = parseDate(dateStr);
  return d.getFullYear() + '年' + (d.getMonth() + 1) + '月';
}

module.exports = {
  pad2,
  formatDate,
  parseDate,
  today,
  addDays,
  weekday,
  getMonday,
  weekNumber,
  mondayOfWeek,
  monthGrid,
  timeLabel,
  diffDays,
  daysLabel,
  formatMonthYear,
  WEEK_NAMES
};
