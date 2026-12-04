/**
 * 测试推送用的配置——与 deadlineReminder/config.js 必须是同一套模板。
 *
 * 模板：「待办截止日期到期提醒」（编号 60590）
 * 只有 2 个字段（{{time2.DATA}} 截止日期 + {{thing1.DATA}} 待办名称）。
 *
 * ⚠️ 改模板时这两个文件必须一起改。只改一个的话，会出现
 *    "列表里点「测试推送」成功、但真实 DDL 提醒失败"这种最难查的问题——
 *    用户以为链路通了，实际没通。
 */
module.exports = {
  templateId: '',
  dataKeys: {
    title: 'thing1',
    date: 'time2'
    // note 与 place 都不填：本模板没有对应字段
  },
  // time 类型字段只能填 HH:mm
  dateValueType: 'time'
};
