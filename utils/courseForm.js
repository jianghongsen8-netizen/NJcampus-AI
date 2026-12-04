/**
 * 课程表单的数据形状。
 *
 * 抽出来的原因：`pages/schedule/schedule.js` 里"新建表单"和"编辑表单"
 * 各自拼一遍同样的 11 个字段，改一个字段要改两处，很容易漏。
 * 这里做成唯一来源，两个方向都由它派生。
 */
const dateUtil = require('./date');

const ODD_EVEN_LABELS = ['全部', '单周', '双周'];

/** 空白表单（每次返回新对象，避免多个页面共用同一份可变状态）。 */
function emptyForm() {
  return {
    id: '',
    name: '',
    day: 1,
    dayLabel: dateUtil.WEEK_NAMES[0],
    startSection: 1,
    endSection: 2,
    weeksText: '1-16',
    oddEven: 0,
    oddEvenLabel: ODD_EVEN_LABELS[0],
    location: '',
    teacher: '',
    colorIndex: 0
  };
}

/** 由一条课程记录反推表单（编辑时用）。 */
function formFromCourse(c) {
  const course = c || {};
  const day = course.dayOfWeek || 1;
  const oddEven = course.oddEven || 0;
  return {
    id: course._id || '',
    name: course.name || '',
    day,
    dayLabel: dateUtil.WEEK_NAMES[day - 1] || dateUtil.WEEK_NAMES[0],
    startSection: course.startSection || 1,
    endSection: course.endSection || 2,
    weeksText: (course.weeks || []).join(','),
    oddEven,
    oddEvenLabel: ODD_EVEN_LABELS[oddEven] || ODD_EVEN_LABELS[0],
    location: course.location || '',
    teacher: course.teacher || '',
    colorIndex: course.colorIndex || 0
  };
}

/** 表单 -> 写入数据库的课程字段。 */
function courseFromForm(f) {
  return {
    name: String(f.name || '').trim(),
    dayOfWeek: f.day,
    startSection: f.startSection,
    endSection: f.endSection,
    weeks: f.weeks,
    oddEven: f.oddEven,
    location: String(f.location || '').trim(),
    teacher: String(f.teacher || '').trim(),
    colorIndex: f.colorIndex
  };
}

/** 校验表单，返回错误提示文字；通过则返回空串。 */
function validateForm(f) {
  if (!String(f.name || '').trim()) return '请填写课程名';
  if (f.startSection > f.endSection) return '节次范围不正确';
  if (!(f.weeks && f.weeks.length)) return '周次格式不正确';
  return '';
}

module.exports = { ODD_EVEN_LABELS, emptyForm, formFromCourse, courseFromForm, validateForm };
