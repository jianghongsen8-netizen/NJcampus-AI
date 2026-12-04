/**
 * 首页（今日视图）的数据组装。
 *
 * 抽出来的原因：`pages/index/index.js` 原本把"问候语 + 今日课程 + 临近 DDL"
 * 的计算和 setData 混在一起，既不好读也无法测试。
 * 这里做成纯函数：输入原始数据，输出可直接 setData 的对象，不碰 wx / store。
 */
const dateUtil = require('./date');
const courseUtil = require('./course');

// 临近 DDL 在首页最多展示几条
const MAX_DEADLINES = 5;

/** 按小时给出问候语。 */
function greeting(hour) {
  if (hour < 6) return '夜深了';
  if (hour < 12) return '早上好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

/**
 * 组装首页视图数据。
 *
 * @param {object} input
 * @param {string} input.today    YYYY-MM-DD
 * @param {number} input.hour     0-23，用于问候语
 * @param {object} input.semester { startDate, totalWeeks }
 * @param {object} input.user
 * @param {Array}  input.courses  全部课程
 * @param {Array}  input.todos    当天的待办（已按日期查好）
 * @param {Array}  input.deadlines 全部 DDL
 * @returns {object} 可直接传给 setData 的对象
 */
function buildHomeView(input) {
  const today = input.today;
  const semester = input.semester || {};
  const user = input.user || {};
  const courses = input.courses || [];
  const todos = input.todos || [];
  const deadlines = input.deadlines || [];

  const week = Math.max(1, dateUtil.weekNumber(today, semester.startDate));
  const todayWeekday = dateUtil.weekday(today);

  const todayCourses = courses
    .filter((c) => courseUtil.courseInWeek(c, week) && c.dayOfWeek === todayWeekday)
    .map((c) => Object.assign({}, c, { color: courseUtil.courseColor(c) }))
    .sort((a, b) => a.startSection - b.startSection);

  const soonDeadlines = deadlines
    .filter((d) => !d.completed)
    .map((d) => Object.assign({}, d, {
      daysLabel: dateUtil.daysLabel(d.dueDate),
      overdue: d.dueDate < today
    }))
    .slice(0, MAX_DEADLINES);

  return {
    dateText: dateUtil.formatMonthYear(today) + ' · ' + dateUtil.timeLabel(today) + ' ' + today,
    greeting: greeting(input.hour),
    userName: user.nickname || '',
    currentWeek: week,
    todayCourses,
    todayTodos: todos,
    soonDeadlines
  };
}

module.exports = { greeting, buildHomeView, MAX_DEADLINES };
