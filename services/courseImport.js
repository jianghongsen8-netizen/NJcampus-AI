/**
 * 批量导入课程。
 *
 * 抽出来的原因：`pages/schedule/schedule.js` 里 CSV 导入和"截图识别后导入"
 * 各写了一遍同样的逻辑——串行 addCourse、统计成功数、失败时报告已成功多少门。
 * 两处都改过一次同一个 bug（先计数后写入导致成功数虚高），合并成一份就不会再各改一遍。
 *
 * 为什么串行而不是 Promise.all：并发写入更容易触发云数据库限流，
 * 而且失败时无法知道"究竟成功了哪几条"。串行慢一点，但结果可解释。
 */
const MAX_REPORT_ROW_NUMBERS = 10;

/**
 * 依次导入课程。
 *
 * @param {object} store  services/store
 * @param {Array}  courses 课程字段数组（已经是入库格式）
 * @returns {Promise<{ imported: number, total: number }>}
 *          全部成功则 resolve；中途失败则 reject，错误对象上带 `imported` 表示已成功数量
 */
function importCourses(store, courses) {
  const list = courses || [];
  let imported = 0;
  let chain = Promise.resolve();

  list.forEach((course) => {
    chain = chain
      .then(() => store.addCourse(course))
      .then(() => { imported += 1; });
  });

  return chain.then(
    () => ({ imported, total: list.length }),
    (err) => {
      // 把"已成功多少门"附在错误上，由页面决定怎么提示
      err.imported = imported;
      err.total = list.length;
      throw err;
    }
  );
}

/** 把行号数组压缩成一句可读的提示，避免几十个行号撑爆弹窗。 */
function formatRowNumbers(rows) {
  const list = rows || [];
  if (!list.length) return '';
  const shown = list.slice(0, MAX_REPORT_ROW_NUMBERS).join('、');
  return list.length > MAX_REPORT_ROW_NUMBERS
    ? shown + ' 等 ' + list.length + ' 行'
    : shown + ' 行';
}

module.exports = { importCourses, formatRowNumbers, MAX_REPORT_ROW_NUMBERS };
