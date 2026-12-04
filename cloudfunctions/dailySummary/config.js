/**
 * 每日计划摘要配置。
 *
 * 模板：「日程提醒」（编号 571）
 * 模板 ID：
 *
 * 该模板有 **3 个字段**，已按公众平台实际显示核对：
 *   - {{date4.DATA}}            日程时间 → date 类型，值填 YYYY-MM-DD
 *   - {{thing10.DATA}}          地　点   → thing 类型，20 字内
 *   - {{short_thing50.DATA}}    任务时长 → **short_thing 类型**
 *
 * 关于「地点」：本模板**有独立的「地点」字段**，所以地点直接进 thing10，
 * 不再像上一版模板那样挤进"计划内容"这种语义不符的位置。
 *
 * 关于「任务时长」：short_thing 类型比 thing 更严格（官方上限 5 字）。
 *   课程数据里只有"第几节"没有钟点，算不出真实时长，
 *   所以填一个短而诚实的值（如「1-2节」），**绝不编造精确分钟数**。
 *   见 dailySummary/index.js 的 sectionText。
 *
 * defaultDailyRemindTime：用户未设置每日提醒时间时的兜底值。
 * semesterStart：云函数侧兜底的开学日期（用户设置了开学日期时优先用用户的）。
 */
module.exports = {
  templateId: '',
  dataKeys: {
    date: 'date4',
    // 地点：本模板有独立字段，直接映射（没有地点时 buildData 会跳过它）
    place: 'thing10'
  },
  // 模板里不在标准字段内的名字 → extraKeys 声明，代码里不出现字段名字面量
  extraKeys: { duration: 'short_thing50' },
  defaultDailyRemindTime: '08:00',
  semesterStart: '2026-08-24'
};
