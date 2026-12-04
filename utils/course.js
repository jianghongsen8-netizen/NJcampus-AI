/**
 * 课程块配色（8 色循环）。
 *
 * 阶段五改造。原配色是
 *   `['#4F7CFF','#34C759','#FF9500','#FF4D4F','#AF52DE','#FF2D55','#00C7BE','#5AC8FA']`
 * 有两个问题，都是"文字读不清"级别的：
 *
 *   1. **8 个色配白字全部不达 WCAG AA**（要求 4.5）。
 *      最低的浅蓝只有 1.90，黄绿两色只有 2.2。课程块里写的是白色课名，
 *      所以浅色块上的字基本看不见。
 *   2. **相邻色有的几乎一样**。第 3、4 号（橙 #FF9500 → 红 #FF4D4F）
 *      RGB 距离只有 25；青绿 #00C7BE → 浅蓝 #5AC8FA 只有 33。
 *      课表是一行排开的格子，相邻两格颜色接近就分不出是两门课。
 *
 * 新配色满足两条硬约束（常驻校验，
 * 它直接读下面这个数组核算，不复制常量）：
 *   - 每色配白字 **>= 5.13**（实测最小是中绿）
 *   - **环上相邻两色 RGB 欧氏距离 >= 183**（阈值 90，留了一倍余量）
 *
 * 顺序不是随手排的：相邻距离是**环形**约束 —— 最后一色与第一色在课表里
 * 也挨着。所以顺序是按"让环上最小相邻距离最大"选的，不是按色相排的。
 * 直接照色相顺序写出来会得到 49.7 的最小距离（青绿 → 石板蓝），
 * 那两格在课表上看着就是一个颜色。
 *
 * 改色值后必须重跑小程序工程常驻校验脚本。
 */
const COLORS = ['#9A5B00', '#00639B', '#C62828', '#14532D', '#1B4DE4', '#2E7D32', '#C2185B', '#2F5BD8'];

// 判断课程在某周是否上课（周次范围 + 单双周）
function courseInWeek(course, week) {
  const weeks = course.weeks || [];
  if (weeks.length && weeks.indexOf(week) < 0) return false;
  if (course.oddEven === 1 && week % 2 === 0) return false;
  if (course.oddEven === 2 && week % 2 === 1) return false;
  return true;
}

function courseColor(course) {
  if (course.colorIndex === undefined || course.colorIndex === null) {
    let hash = 0;
    const s = course.name || '';
    for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) % 997;
    return COLORS[hash % COLORS.length];
  }
  return COLORS[course.colorIndex % COLORS.length];
}

const CSV_TEMPLATE = [
  '课程名,星期,开始节次,结束节次,周次,单双周,地点,教师',
  '高等数学,周二、周四,3,4,1-16,全部,教一101,张老师',
  '大学英语,周一、周三,1,2,1-16,全部,外语楼201,李老师',
  '数据结构,周五,7,8,1-16,全部,信息楼305,王老师'
].join('\n');

module.exports = { COLORS, courseInWeek, courseColor, CSV_TEMPLATE };
