/**
 * DDL 到期提醒配置。
 *
 * 模板：「待办截止日期到期提醒」（编号 60590）
 * 模板 ID：
 *
 * 该模板只有 **2 个字段**，已按公众平台实际显示核对：
 *   - {{time2.DATA}} 截止日期 → **time 类型**
 *   - {{thing1.DATA}} 待办名称 → thing 类型，20 字内
 *
 * 因此这里**没有** note 字段：模板里不存在"备注"，
 * 往微信发一个模板不认识的字段名会导致整条消息失败（47003）。
 *
 * ⚠️ dateValueType 必须是 'time'：time 类型字段只接受 HH:mm，
 *    发 "2026-12-02 20:00" 会被判为参数不合法。
 *    日期信息因此不会出现在消息里——这是模板字段决定的，不是 bug。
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
