const store = require('../../services/store');
const dateUtil = require('../../utils/date');
const courseUtil = require('../../utils/course');
const csvUtil = require('../../utils/csv');
const ocr = require('../../utils/ocr');
const aiParse = require('../../utils/aiParse');
const courseStruct = require('../../utils/courseStruct');
const config = require('../../config');
const courseForm = require('../../utils/courseForm');
const courseImport = require('../../services/courseImport');
const courseProfile = require('../../utils/courseProfile');
const courseDeps = require('../../utils/courseDeps');
const { notifyError } = require('../../utils/error');
const trackUtil = require('../../utils/track');

/**
 * 保存课程时用于算"改了哪几个字段"的字段清单（阶段六埋点）。
 *
 * 只列用户能改的六项，不含 `_id` / `createdAt` / `colorIndex` 这类
 * 系统字段 —— 把系统字段算进"用户改了 3 处"会让这个指标失去意义。
 */
const COURSE_FIELDS = ['name', 'dayOfWeek', 'startSection', 'endSection', 'weeks', 'location', 'teacher'];

Page({
  data: {
    week: 1,
    totalWeeks: 20,
    weekRangeText: '',
    weekdayCells: [],
    sections: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    lineCells: [],
    blocks: [],
    courses: [],
    detail: null,
    showForm: false,
    form: courseForm.emptyForm(),
    isEdit: false,
    showImport: false,
    importText: '',
    dayOptions: [],
    sectionOptions: [],
    oddEvenOptions: courseForm.ODD_EVEN_LABELS,
    colors: courseUtil.COLORS,
    showOcr: false,
    ocrImage: '',
    ocrCandidates: [],
    ocrWeeks: '1-16',
    // ---- AI 多模态课表识别（任务3 新增，与上面的腾讯云 OCR 路线并存）----
    showAiCourses: false,
    aiCourses: [],
    aiCourseImage: '',
    aiCourseNotes: [],
    aiCourseRejected: [],
    aiCourseMissing: 0,
    aiCourseLoading: false,
    aiCourseDuplicates: 0,
    // 防重复提交标志：见 saveForm / doImport
    saving: false,
    importing: false,
    // 数据加载失败标志。读失败时 store 返回空数组，若不区分，
    // 页面会把"云环境/网络故障"显示成"课表是空的"——
    // 用户会以为课程没被录进去而重新导入，或以为这周没课而缺席。
    loadFailed: false,
    loading: false,
    // 课程档案（一课一档）：由课程时段派生，不落库
    showProfiles: false,
    profiles: [],
    totalWeekHours: 0,
    // 课程 ↔ 事务 依赖（阶段三）。courseIndex / courseDeps 是纯函数算出来的，
    // 不参与渲染，只给"改名后要同步哪些事务"用。
    depTodos: [],
    depDeadlines: [],
    courseIndex: null,
    courseDeps: null,
    depFixes: 0,
    // 改名影响确认弹窗
    renameImpact: null,
    relinking: false
  },

  onLoad() {
    this.setData({
      dayOptions: dateUtil.WEEK_NAMES,
      sectionOptions: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
    });
  },

  onShow() {
    this.refresh();
  },

  refresh() {
    const semester = store.getSemester();
    const week = Math.max(1, Math.min(dateUtil.weekNumber(dateUtil.today(), semester.startDate), semester.totalWeeks));
    this.setData({ week, totalWeeks: semester.totalWeeks });
    this.buildWeekdayCells();
    // 先清掉上次的失败标记，再读；读完后取一次本次是否失败
    store.clearReadError();
    this.setData({ loading: true });
    // 依赖分析要读待办和 DDL。这两个读取失败不影响课表本身，
    // 所以各自兜底成空数组——课表照常显示，只是"关联 N 条"显示为 0。
    const safeRead = (fn) => {
      try {
        const r = fn();
        return r && typeof r.then === 'function' ? r.catch(() => []) : Promise.resolve(r || []);
      } catch (e) {
        return Promise.resolve([]);
      }
    };
    safeRead(() => store.getTodos())
      .then((todos) => safeRead(() => store.getDeadlines()).then((dls) => ({ todos, dls })))
      .then((r) => { this.setData({ depTodos: r.todos || [], depDeadlines: r.dls || [] }); })
      .then(() => store.getCourses())
      .then((courses) => {
        const failed = !!store.takeReadError();
        this.setData({ courses, loadFailed: failed, loading: false });
        this.buildBlocks();
        this.buildProfiles();
      })
      .catch((err) => {
        // 走到这里说明取数链路本身的异常，同样要如实告诉用户
        store.clearReadError();
        this.setData({ loadFailed: true, loading: false });
        notifyError(err, { op: 'loadCourses', page: 'schedule' });
      });
  },

  buildWeekdayCells() {
    const semester = store.getSemester();
    const monday = dateUtil.mondayOfWeek(this.data.week, semester.startDate);
    const todayStr = dateUtil.today();
    const cells = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(monday);
      d.setDate(monday.getDate() + i);
      const ds = dateUtil.formatDate(d);
      cells.push({
        label: dateUtil.WEEK_NAMES[i],
        date: ds,
        day: d.getDate(),
        isToday: ds === todayStr
      });
    }
    const sunday = new Date(monday.getTime() + 6 * 86400000);
    this.setData({
      weekdayCells: cells,
      weekRangeText: dateUtil.formatDate(monday).slice(5) + ' ~ ' + dateUtil.formatDate(sunday).slice(5)
    });
  },

  buildBlocks() {
    const week = this.data.week;
    const lineCells = [];
    for (let r = 1; r <= 12; r++) {
      for (let c = 1; c <= 7; c++) lineCells.push({ row: r, col: c });
    }
    const blocks = this.data.courses
      .filter((c) => courseUtil.courseInWeek(c, week) && c.dayOfWeek >= 1 && c.dayOfWeek <= 7)
      .map((c) => ({
        _id: c._id,
        name: c.name,
        location: c.location || '',
        teacher: c.teacher || '',
        rowStart: c.startSection,
        rowEnd: Math.min(c.endSection, 12) + 1,
        col: c.dayOfWeek,
        color: courseUtil.courseColor(c)
      }));
    this.setData({ lineCells, blocks });
  },

  /**
   * 构建课程档案（一课一档）。
   *
   * 课表里一门课可能占好几行（高数周二一行、周四一行），因为 `courses` 存的是
   * **教学时段**而不是"课程"。档案把时段聚合回用户眼里的"一门课"，
   * 顺带算出每周课时、待补全信息、以及本课内部的时间重叠。
   *
   * 这里只算给界面看：`profiles` 不落库，唯一真相仍是 `courses`。
   */
  buildProfiles() {
    const semester = store.getSemester() || {};
    const totalWeeks = semester.totalWeeks || courseProfile.DEFAULT_TOTAL_WEEKS;
    // 课程 ↔ 事务 依赖（阶段三）。这里只用"已经读到内存里的"待办和 DDL 算，
    // 不额外发请求：依赖只在展示层面用，取不到就显示 0，不能因为它让课表打不开。
    const index = courseDeps.buildCourseIndex(this.data.courses);
    const coll = courseDeps.collectDependencies(index, {
      todos: this.data.depTodos || [],
      deadlines: this.data.depDeadlines || []
    });
    const depCounts = courseDeps.dependencyCounts(index, coll);
    // profile 的 name 就是课程名，用它反查实体，避免两套 id 体系
    const entityByName = {};
    index.entities.forEach((e) => { entityByName[e.name] = e; });

    const profiles = courseProfile.buildProfiles(this.data.courses, { totalWeeks: totalWeeks })
      .map((p) => {
        const ent = entityByName[p.name] || {};
        const dc = depCounts[ent.entityId] || { total: 0, suspect: 0, backfill: 0 };
        return Object.assign({}, p, {
          // 把"缺什么"翻成人话，WXML 里不必再拼字符串
          missingText: (p.missing || []).map((m) => ({
            location: '地点', teacher: '教师', weeks: '周次', sections: '节次'
          }[m] || m)).join('、'),
          teachers: (p.teachers || []).join('、'),
          locations: (p.locations || []).join('、'),
          entityId: ent.entityId || '',
          depTotal: dc.total,
          depSuspect: dc.suspect,
          depBackfill: dc.backfill
        });
      });
    // 每周总课时：所有课程的课时之和。用户核对"这学期是不是太重了"要用它。
    const totalWeekHours = profiles.reduce((sum, p) => sum + (p.weekHours || 0), 0);
    this.setData({
      profiles: profiles,
      totalWeekHours: totalWeekHours,
      courseIndex: index,
      courseDeps: coll,
      // 待处理的依赖问题：名字对不上课的脏数据 + 可以补编号的
      depFixes: coll.unlinked.length + coll.needsBackfill.length
    });
  },

  openProfiles() {
    if (!this.data.profiles.length) {
      wx.showToast({ title: '课表还是空的，先添加课程', icon: 'none' });
      return;
    }
    // 埋点：一课一档被打开（阶段二）。`linked` / `unlinked` 是这一页的
    // 核心价值指标 —— 如果"未关联待办"一直是 0，说明阶段三那套关联
    // 根本没被用上，需要重新想这页要做成什么样。
    const coll = this.data.courseDeps || {};
    store.track('c_profile', {
      action: 'open',
      fieldCount: (this.data.profiles || []).length,
      linked: ((coll.needsBackfill || []).length) + 0,
      manualLinked: 0,
      unlinked: (coll.unlinked || []).length
    });
    this.setData({ showProfiles: true });
  },

  closeProfiles() {
    this.setData({ showProfiles: false });
  },

  prevWeek() {
    this.changeWeek(this.data.week - 1);
  },

  nextWeek() {
    this.changeWeek(this.data.week + 1);
  },

  changeWeek(week) {
    if (week < 1 || week > this.data.totalWeeks) {
      wx.showToast({ title: '已到学期边界', icon: 'none' });
      return;
    }
    this.setData({ week });
    this.buildWeekdayCells();
    this.buildBlocks();
  },

  onCourseTap(e) {
    const block = this.data.blocks[e.currentTarget.dataset.index];
    const course = this.data.courses.find((c) => c._id === block._id);
    if (!course) return;
    const weekText = (course.weeks || []).join(',');
    const oddText = course.oddEven === 1 ? '（单周）' : course.oddEven === 2 ? '（双周）' : '';
    this.setData({
      detail: {
        _id: course._id,
        name: course.name,
        location: course.location || '未填写',
        teacher: course.teacher || '未填写',
        dayLabel: dateUtil.WEEK_NAMES[course.dayOfWeek - 1],
        timeText: '第 ' + course.startSection + '–' + course.endSection + ' 节',
        weeksText: weekText + oddText,
        color: block.color
      }
    });
  },

  noop() {},

  closeDetail() {
    this.setData({ detail: null });
  },

  onEditCourse() {
    const detail = this.data.detail;
    const c = this.data.courses.find((x) => x._id === detail._id);
    this.setData({
      showForm: true,
      isEdit: true,
      detail: null,
      form: courseForm.formFromCourse(c)
    });
  },

  onAddCourse() {
    this.setData({ showForm: true, isEdit: false, form: courseForm.emptyForm() });
  },

  onFormInput(e) {
    const field = e.currentTarget.dataset.field;
    this.setData({ ['form.' + field]: e.detail.value });
  },

  onDayChange(e) {
    const day = Number(e.detail.value);
    this.setData({
      'form.day': day,
      'form.dayLabel': dateUtil.WEEK_NAMES[day - 1]
    });
  },

  onStartChange(e) {
    this.setData({ 'form.startSection': Number(e.detail.value) });
  },

  onEndChange(e) {
    this.setData({ 'form.endSection': Number(e.detail.value) });
  },

  onOddEvenChange(e) {
    const oddEven = Number(e.detail.value);
    this.setData({
      'form.oddEven': oddEven,
      'form.oddEvenLabel': ['全部', '单周', '双周'][oddEven]
    });
  },

  onColorTap(e) {
    this.setData({ 'form.colorIndex': Number(e.currentTarget.dataset.index) });
  },

  closeForm() {
    this.setData({ showForm: false });
  },

  saveForm() {
    // 防重复提交：守卫在任何异步之前同步执行（`db.add()` 无幂等键，
    // 连点两次会在课表里留下两个一模一样的课程块）
    if (this.data.saving) return;
    const f = this.data.form;
    const weeks = csvUtil.parseWeeks(f.weeksText || '1-16');
    const error = courseForm.validateForm(Object.assign({}, f, { weeks }));
    if (error) {
      wx.showToast({ title: error, icon: 'none' });
      return;
    }

    // ---- 改了课名/时间时先算"会影响哪些事务"，别让用户改完才发现 ----
    //
    // 这一步纯计算、不写任何数据。算不出影响（比如依赖还没读进来）时
    // 直接走原保存路径，绝不因为分析失败而挡住保存。
    let impact = null;
    if (f.id) {
      try {
        impact = this.computeRenameImpact(f.id, f);
      } catch (e) {
        console.warn('影响分析失败，按普通保存处理', e);
        impact = null;
      }
    }
    if (impact && impact.counts.total > 0 && impact.needsConfirm) {
      // 只影响"确实需要用户拍板"的情况：改了课名，或有 legacy 待办可以顺手补编号。
      // 只是换个教室不该打断保存——那属于"改完通知一声"的量级。
      //
      // 埋点（阶段六）：课程变更被察觉 + 影响范围。
      // 两个字段要分开看：
      //   timeTouched=false 时 affected 可能 >0，那只是换了教室/老师，
      //   属于"关联事务的名字要跟着改"；timeTouched=true 才是真正的
      //   "上课时间变了，那些事务的日期可能要跟着挪"，严重程度完全不同。
      store.track('c_change', {
        field: this.firstTouchedField(impact),
        adopted: false, // 还没决定；用户点"一并更新"时会补记 adopted=true
        fromNotice: false,
        affected: impact.counts.total,
        withTime: !!impact.timeTouched
      });
      this.setData({ renameImpact: impact, showForm: false });
      return;
    }
    this.doSave(f, weeks);
  },

  /**
   * 从影响分析结果里挑一个"最主要的被改字段名"（埋点用）。
   *
   * 只记**字段名**不记值：课程名、教室、老师都属于"能被用来定位到具体人"的
   * 信息，埋点会离开设备，没有必要带上。
   *
   * 优先级按"对关联事务的杀伤力"排，跟 `courseDeps.analyzeCourseChange`
   * 里 `timeTouched` 的判据保持一致（name / days / sections 是时间性的）。
   */
  firstTouchedField(impact) {
    const changes = (impact && impact.changes) || [];
    const has = (f) => changes.some((c) => c && c.field === f);
    if (has('name')) return 'name';
    if (has('days')) return 'days';
    if (has('sections')) return 'sections';
    if (has('location')) return 'location';
    if (has('teacher')) return 'teacher';
    return 'unknown';
  },

  /**
   * 算出"保存这次修改"会影响哪些关联事务。
   *
   * @param {string} courseId 被改的课程行 _id
   * @param {object} form 表单里的新值
   * @returns {object|null} analyzeCourseChange 的结果 + 课程实体 + 依赖列表
   */
  computeRenameImpact(courseId, form) {
    const index = this.data.courseIndex || courseDeps.buildCourseIndex(this.data.courses);
    const coll = this.data.courseDeps;
    if (!coll) return null;
    const entityId = index.entityOfRow && index.entityOfRow[courseId];
    if (!entityId) return null;
    const before = index.entities.filter((e) => e.entityId === entityId)[0];
    if (!before) return null;

    // 新值按课程档案的算法重算一次，保证"改动判断"和列表里的展示口径一致
    const weeks = csvUtil.parseWeeks(form.weeksText || '1-16');
    const payload = courseForm.courseFromForm(Object.assign({}, form, { weeks }));
    const afterRows = this.data.courses.map((c) =>
      (c._id === courseId ? Object.assign({}, c, payload) : c));
    const afterIndex = courseDeps.buildCourseIndex(afterRows);
    const after = afterIndex.entities.filter((e) => e.name === payload.name)[0] || before;

    const deps = courseDeps.dependenciesOf(index, coll, entityId);
    const analysis = courseDeps.analyzeCourseChange(before, after, deps);
    const plan = courseDeps.planRelinkMany(deps, after);
    // 值不值得打断用户？只有"改动会牵连到已关联事务"才值得 —— 也就是课程名、
    // 星期、节次这类**时间性**改动。单独换个教室或换个老师只是展示信息，
    // 弹框会变成噪音，用户很快就会学会无脑点掉。
    const needsConfirm = analysis.timeTouched && analysis.counts.total > 0;
    return Object.assign({}, analysis, {
      entityId: entityId,
      beforeName: before.name,
      afterName: after.name,
      entity: after,
      deps: deps,
      plan: plan,
      needsConfirm: needsConfirm
    });
  },

  /** 真正落库。抽出来是为了让"直接保存"和"确认影响后保存"走同一条路。 */
  doSave(form, weeks) {
    this.setData({ saving: true });
    const payload = courseForm.courseFromForm(Object.assign({}, form, { weeks }));
    // 埋点要的"改前快照"：必须在 setData/写库之前取，否则拿不到旧值。
    // 只取用户能改的字段，系统字段不参与比较。
    const before = this.findCourseRow(form.id);
    const done = () => {
      // 埋点：课程档案变更。只记**字段名**，不记新值 ——
      // 课程名/教室/老师能定位到具体的人，埋点会离开设备，不该带上。
      if (form.id && before) {
        const fields = trackUtil.changedFields(before, payload, COURSE_FIELDS);
        store.track('c_change_log', {
          source: 'manual',
          fields: fields,
          fieldCount: fields.length
        });
      }
      this.setData({ showForm: false });
      this.refresh();
      wx.showToast({ title: '已保存', icon: 'success' });
    };
    // 无论成败都要复位 saving，否则一次失败会让保存按钮永久锁死
    const reset = () => this.setData({ saving: false });
    if (form.id) {
      store.updateCourse(form.id, payload).then(done)
        .catch((err) => notifyError(err, { op: 'updateCourse', page: 'schedule' })).then(reset);
    } else {
      store.addCourse(payload).then(done)
        .catch((err) => notifyError(err, { op: 'addCourse', page: 'schedule' })).then(reset);
    }
  },

  /** 按行 _id 找课程行；找不到返回 null（新增时正常）。 */
  findCourseRow(id) {
    if (!id) return null;
    const list = this.data.courses || [];
    for (let i = 0; i < list.length; i++) {
      if (list[i] && list[i]._id === id) return list[i];
    }
    return null;
  },

  /**
   * 用户在影响确认框里选了"一并更新"。
   *
   * 顺序很重要：**先写课程，再同步事务**。反过来的话，一旦课程写入失败，
   * 事务已经指向了一个不存在的课程名，比不同步更糟。
   * 只写"关联课程"这两个字段（课程编号 + 课程名），日期/时间/地点一律不动 ——
   * 那些是用户自己定或通知里写死的，课程改名不该顺手改掉。
   */
  onRelinkConfirm() {
    const impact = this.data.renameImpact;
    if (!impact || this.data.relinking) return;
    const form = this.data.form;
    const weeks = csvUtil.parseWeeks(form.weeksText || '1-16');
    const payload = courseForm.courseFromForm(Object.assign({}, form, { weeks }));
    const patches = (impact.plan && impact.plan.patches) || [];
    this.setData({ relinking: true });

    // 逐条串行写：并发写同一批数据容易出现"部分成功"，串行能准确报出失败条数
    let ok = 0;
    let failed = 0;
    const step = (i) => {
      if (i >= patches.length) return Promise.resolve();
      const p = patches[i];
      const job = p.kind === 'deadlines'
        ? store.updateDeadline(p.id, p.patch)
        : store.updateTodo(p.id, p.patch);
      return job.then(() => { ok += 1; }).catch(() => { failed += 1; }).then(() => step(i + 1));
    };

    const finish = (courseOk) => {
      this.setData({ relinking: false, renameImpact: null, showForm: false });
      this.refresh();
      // 埋点：课程变更被采纳 + 同步结果。
      // `affected` 与 `applied`（这里是 ok）的差就是"没能同步的条数"，
      // 这个差值是阶段三那套影响分析管不管用的直接证据。
      store.track('c_change', {
        field: this.firstTouchedField(impact),
        adopted: true,
        fromNotice: false,
        affected: patches.length,
        withTime: !!impact.timeTouched
      });
      if (!courseOk) {
        wx.showToast({ title: '课程保存失败，事务未同步', icon: 'none' });
        return;
      }
      wx.showToast({
        title: failed ? ('已更新 ' + ok + ' 条，' + failed + ' 条失败') : ('已同步 ' + ok + ' 条事务'),
        icon: failed ? 'none' : 'success'
      });
    };

    return store.updateCourse(form.id, payload)
      .then(() => step(0).then(() => finish(true)))
      .catch((err) => { console.error('课程保存失败', err); finish(false); });
  },

  /** 用户在影响确认框里选了"只改课程"。 */
  onRelinkSkip() {
    const impact = this.data.renameImpact;
    if (!impact || this.data.relinking) return;
    const form = this.data.form;
    this.setData({ renameImpact: null });
    this.doSave(form, csvUtil.parseWeeks(form.weeksText || '1-16'));
  },

  onRelinkCancel() {
    if (this.data.relinking) return;
    // 取消 = 回到表单，用户可能只是想改回原名
    this.setData({ renameImpact: null, showForm: true });
  },

  onDeleteCourse() {
    const id = this.data.form.id;
    wx.showModal({
      title: '删除课程',
      content: '确定删除这门课吗？',
      success: (res) => {
        if (!res.confirm) return;
        store.deleteCourse(id).then(() => {
          this.setData({ showForm: false });
          this.refresh();
        }).catch((err) => notifyError(err, { op: 'deleteCourse', page: 'schedule' }));
      }
    });
  },

  openImport() {
    this.setData({ showImport: true, importText: '' });
  },

  closeImport() {
    this.setData({ showImport: false });
  },

  onImportInput(e) {
    this.setData({ importText: e.detail.value });
  },

  copyTemplate() {
    wx.setClipboardData({
      data: courseUtil.CSV_TEMPLATE,
      success: () => wx.showToast({ title: '模板已复制', icon: 'success' })
    });
  },

  doImport() {
    // 防重复提交。这一处的后果比其他保存按钮严重得多：
    // 一次点击会串行写入 N 门课，连点两次就是 2N 条重复数据，
    // 而且第二次的写入排在第一次之后，用户很难察觉。
    if (this.data.importing) return;
    const text = this.data.importText || '';
    if (!text.trim()) {
      wx.showToast({ title: '请先粘贴模板内容', icon: 'none' });
      return;
    }
    const rows = csvUtil.parseCSV(text);
    const failed = [];
    const courses = [];
    rows.forEach((row, idx) => {
      if (idx === 0 && String(row[0] || '').indexOf('课程名') >= 0) return; // 跳过表头
      const parsed = csvUtil.courseFromRow(row);
      if (!parsed.length) {
        failed.push(idx + 1);
        return;
      }
      parsed.forEach((c) => courses.push(c));
    });

    this.setData({ importing: true });
    const startedAt = Date.now();
    // 无论成败都要复位，否则一次失败会让导入按钮永久锁死
    const reset = () => this.setData({ importing: false });
    courseImport.importCourses(store, courses)
      .then(({ imported }) => {
        // 埋点：课表导入结果。`count` 是成功门数，`failCount` 是有问题的行数。
        // 两者分开计：把"格式有问题"算成"导入失败"会掩盖真正的问题
        // （模板改了 vs 服务挂了，修法完全不同）。
        store.track('c_import', {
          source: 'csv',
          ok: true,
          count: imported,
          failCount: failed.length,
          ms: Date.now() - startedAt
        });
        this.setData({ showImport: false });
        this.refresh();
        if (failed.length) {
          wx.showModal({
            title: '导入完成',
            content: '成功导入 ' + imported + ' 门，'
              + failed.length + ' 行有误（第 ' + courseImport.formatRowNumbers(failed) + '）',
            showCancel: false
          });
        } else {
          wx.showToast({ title: '已导入 ' + imported + ' 门课', icon: 'success' });
        }
      })
      .catch((err) => {
        // 部分成功也算失败：`imported` 带来了几门就记几门，剩余记入 failCount。
        // 只记 ok:false 会把"导入到一半断了"和"一行都没进去"混为一谈。
        store.track('c_import', {
          source: 'csv',
          ok: false,
          count: (err && err.imported) || 0,
          failCount: courses.length - ((err && err.imported) || 0),
          ms: Date.now() - startedAt
        });
        this.setData({ showImport: false });
        this.refresh();
        wx.showModal({
          title: '导入中断',
          content: '已成功导入 ' + (err.imported || 0) + ' 门，之后写入失败。请检查网络后重试。',
          showCancel: false
        });
        notifyError(err, { op: 'importCourses', page: 'schedule' });
      })
      .then(reset);
  },

  // ---------- 截图识别课程表 ----------
  openOcr() {
    if (!ocr.isReady(store, wx)) {
      wx.showToast({ title: '截图识别需先接入云开发', icon: 'none' });
      return;
    }
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: (res) => {
        if (res.tempFiles && res.tempFiles.length) {
          this.runOcr(res.tempFiles[0].tempFilePath);
        }
      },
      fail: () => {}
    });
  },

  // 页面只负责 UI（加载提示、错误展示、把候选写入 data），流程在 utils/ocr.js
  runOcr(tempFilePath) {
    wx.showLoading({ title: '识别中…', mask: true });
    const ocrStartedAt = Date.now();
    ocr.recognize(wx, store, tempFilePath)
      .then((res) => {
        wx.hideLoading();
        this.setData({
          showOcr: true,
          ocrImage: tempFilePath,
          ocrCandidates: res.candidates,
          ocrWeeks: '1-16'
        });
        // 埋点：OCR 路线的识别结果。`count` 为 0 是**正常结果**（截图里没课表），
        // 不是失败——所以 ok 仍记 true，靠 count 区分。
        // 这条数据是"选哪条识别路线"（本地 OCR vs 视觉模型）的证据来源，
        // 与离线识别对照实验互为补充。
        store.track('c_import', {
          source: 'ocr',
          ok: true,
          count: (res.candidates || []).length,
          failCount: 0,
          ms: Date.now() - ocrStartedAt
        });
        if (!res.candidates.length) {
          wx.showToast({ title: '未识别出课程，请换清晰截图', icon: 'none' });
        }
      })
      .catch((err) => {
        wx.hideLoading();
        store.track('c_import', {
          source: 'ocr',
          ok: false,
          count: 0,
          failCount: 0,
          ms: Date.now() - ocrStartedAt
        });
        notifyError(err, { op: 'runOcr', page: 'schedule' });
      });
  },

  closeOcr() {
    this.setData({ showOcr: false });
  },

  onOcrInput(e) {
    const idx = e.currentTarget.dataset.index;
    this.setData({ ['ocrCandidates[' + idx + '].name']: e.detail.value });
  },

  onOcrDayChange(e) {
    const idx = e.currentTarget.dataset.index;
    const day = Number(e.detail.value);
    this.setData({
      ['ocrCandidates[' + idx + '].day']: day,
      ['ocrCandidates[' + idx + '].dayLabel']: dateUtil.WEEK_NAMES[day - 1]
    });
  },

  onOcrStartChange(e) {
    const idx = e.currentTarget.dataset.index;
    this.setData({ ['ocrCandidates[' + idx + '].startSection']: Number(e.detail.value) });
  },

  onOcrEndChange(e) {
    const idx = e.currentTarget.dataset.index;
    this.setData({ ['ocrCandidates[' + idx + '].endSection']: Number(e.detail.value) });
  },

  onOcrRemove(e) {
    const idx = e.currentTarget.dataset.index;
    const list = this.data.ocrCandidates.slice();
    list.splice(idx, 1);
    this.setData({ ocrCandidates: list });
  },

  onOcrWeeksInput(e) {
    this.setData({ ocrWeeks: e.detail.value });
  },

  confirmOcr() {
    const list = this.data.ocrCandidates.filter((c) => c && String(c.name || '').trim());
    if (!list.length) {
      wx.showToast({ title: '没有可导入的课程', icon: 'none' });
      return;
    }
    const weeks = csvUtil.parseWeeks(this.data.ocrWeeks || '1-16');
    if (!weeks.length) {
      wx.showToast({ title: '周次格式不正确', icon: 'none' });
      return;
    }
    const courses = list.map((c) => ({
      name: String(c.name).trim(),
      dayOfWeek: c.day,
      startSection: c.startSection,
      endSection: c.endSection,
      weeks,
      oddEven: 0,
      location: '',
      teacher: ''
    }));

    courseImport.importCourses(store, courses)
      .then(({ imported }) => {
        this.setData({ showOcr: false });
        this.refresh();
        wx.showToast({ title: '已导入 ' + imported + ' 门课', icon: 'success' });
      })
      .catch((err) => {
        this.setData({ showOcr: false });
        this.refresh();
        wx.showModal({
          title: '导入中断',
          content: '已成功导入 ' + (err.imported || 0) + ' 门，之后写入失败。请检查云环境后重试。',
          showCancel: false
        });
        notifyError(err, { op: 'confirmOcr', page: 'schedule' });
      });
  },

  // ---------- AI 多模态课表识别（任务3）----------
  //
  // 与上面的「截图识别」（腾讯云 OCR）并存，不是替换：
  //   OCR 路线：表格识别出单元格坐标 -> 我们按行列拼装。
  //             版面结构准，但要开通腾讯云 OCR 并配密钥。
  //   AI 路线：多模态模型直接看图 -> 统一课程结构。
  //             不依赖第三方账号，装好就能用。
  // 用户先有 AI 路线可用，不必为了试功能先去开通付费服务；
  // 两条路线的实测对照见离线识别对照实验。

  /** 入口：选图 -> 识别 -> 打开预览。 */
  openAiCourses() {
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: (res) => {
        if (res.tempFiles && res.tempFiles.length) {
          this.runAiCourses(res.tempFiles[0].tempFilePath);
        }
      },
      fail: () => {}
    });
  },

  /**
   * 跑识别。返回 Promise 供测试等待。
   *
   * 图片转 data URL 复用 utils/aiParse.readImageAsDataUrl，与"待办截图识别"
   * 走同一条读取路径，避免两处各写一份 base64 逻辑。
   */
  runAiCourses(tempFilePath) {
    this.setData({ aiCourseLoading: true });
    wx.showLoading({ title: 'AI 识别中…', mask: true });
    const aiStartedAt = Date.now();

    // 已有的课传上去，只用于标记"疑似重复"，不会自动合并
    const existing = (this.data.courses || []).map((c) => ({
      name: c.name, dayOfWeek: c.dayOfWeek,
      startSection: c.startSection, endSection: c.endSection
    }));

    return aiParse.readImageAsDataUrl(wx, tempFilePath)
      .then((dataUrl) => aiParse.parseCourseTableFromImage({ wx, config }, dataUrl, existing))
      .then((res) => {
        wx.hideLoading();
        const views = aiParse.buildCourseViews(res.courses);
        // 埋点：AI 路线的课表识别。
        // `failCount` 这里放的是 `rejected`（模型给了但结构不合格、被拦下的条数），
        // 这个数最有价值——它衡量的是"模型输出不听话"的比例，
        // 是提示词该不该改的直接依据。`count` 是真正可用的课程条数。
        store.track('c_import', {
          source: 'ai',
          ok: true,
          count: views.length,
          failCount: (res.rejected || []).length,
          ms: Date.now() - aiStartedAt
        });
        this.setData({
          aiCourseLoading: false,
          showAiCourses: true,
          aiCourseImage: tempFilePath,
          aiCourses: views,
          aiCourseNotes: res.notes || [],
          aiCourseRejected: res.rejected || [],
          aiCourseMissing: res.missingCount || 0,
          aiCourseDuplicates: views.filter((v) => v.duplicate).length
        });
        if (!views.length && !(res.rejected || []).length) {
          wx.showToast({ title: '这张图里没找到课程', icon: 'none' });
        }
      })
      .catch((err) => {
        wx.hideLoading();
        this.setData({ aiCourseLoading: false });
        store.track('c_import', {
          source: 'ai',
          ok: false,
          count: 0,
          failCount: 0,
          ms: Date.now() - aiStartedAt
        });
        // 超时（-504003）在这条路线上**是必然的**，不是偶发故障：
        // 微信云开发个人版把云函数执行超时锁死在 3 秒，多模态模型看一张图
        // 要约 4.5 秒且与图片大小无关，所以"AI 直接看图"在免费版一定被掐断。
        //
        // 所以这里不能说"网络不好，请重试" —— 那会让用户反复重试一个
        // 永远不可能成功的操作。要如实说明原因，并把用户引到**能用的那条**：
        // 上面的「📷 截图识别（腾讯云 OCR）」（OCR 只读字，实测 1.4~1.8 秒）。
        const raw = String((err && err.message) || '');
        if (/timed out|-504003|超时/.test(raw)) {
          notifyError(new Error('「AI 识别课表」需要云开发标准版（免费版云函数限时 3 秒）。请改用「📷 截图识别（腾讯云 OCR）」，它快得多且免费'), { op: 'runAiCourses', page: 'schedule' });
          return;
        }
          notifyError(err, { op: 'runAiCourses', page: 'schedule' });
      });
  },

  // ---- 预览里逐字段编辑 ----
  onAiCourseName(e) {
    this.setData({ ['aiCourses[' + e.currentTarget.dataset.index + '].name']: e.detail.value });
  },

  onAiCourseDay(e) {
    const idx = e.currentTarget.dataset.index;
    const day = Number(e.detail.value) + 1;
    this.setData({
      ['aiCourses[' + idx + '].day']: day,
      ['aiCourses[' + idx + '].dayLabel']: dateUtil.WEEK_NAMES[day - 1]
    });
  },

  onAiCourseStart(e) {
    this.setData({
      ['aiCourses[' + e.currentTarget.dataset.index + '].startSection']: Number(e.detail.value) + 1
    });
  },

  onAiCourseEnd(e) {
    this.setData({
      ['aiCourses[' + e.currentTarget.dataset.index + '].endSection']: Number(e.detail.value) + 1
    });
  },

  onAiCourseWeeks(e) {
    this.setData({ ['aiCourses[' + e.currentTarget.dataset.index + '].weeksText']: e.detail.value });
  },

  onAiCourseLocation(e) {
    this.setData({ ['aiCourses[' + e.currentTarget.dataset.index + '].location']: e.detail.value });
  },

  onAiCourseTeacher(e) {
    this.setData({ ['aiCourses[' + e.currentTarget.dataset.index + '].teacher']: e.detail.value });
  },

  onAiCourseRemove(e) {
    const list = this.data.aiCourses.slice();
    list.splice(e.currentTarget.dataset.index, 1);
    this.setData({ aiCourses: list });
  },

  closeAiCourses() {
    this.setData({
      showAiCourses: false,
      aiCourseImage: '',
      aiCourses: [],
      aiCourseNotes: [],
      aiCourseRejected: []
    });
  },

  /**
   * 导入：把预览里（可能已被用户修改）的数据归一化后走**同一条**入库通道
   * （services/courseImport），这样 AI 识别与 CSV 导入的落库行为完全一致。
   */
  confirmAiCourses() {
    const list = (this.data.aiCourses || []).filter((c) => c && String(c.name || '').trim());
    if (!list.length) {
      wx.showToast({ title: '没有可导入的课程', icon: 'none' });
      return Promise.resolve();
    }

    // 用户在界面上改过的值可能是任意文本，必须重新归一化一遍，
    // 不能信任 data 里已经是合法结构。
    const raw = list.map((c) => ({
      name: c.name,
      dayOfWeek: c.day,
      startSection: c.startSection,
      endSection: c.endSection,
      weeks: c.weeksText,
      location: c.location,
      teacher: c.teacher
    }));
    const norm = courseStruct.normalizeCourses(raw);

    // 只有"课程名 + 星期 + 节次"齐全的才能入库——缺节次写进去就是一条
    // 排不出时间的废记录。缺的条目不静默跳过，而是要告诉用户去补。
    const ready = norm.courses.filter((c) => c._importable);
    const incomplete = norm.courses.length - ready.length;

    if (!ready.length) {
      wx.showModal({
        title: '还差必要信息',
        content: '课程名、星期、节次都要填好才能导入。当前 '
          + norm.courses.length + ' 门课都还缺节次或周次，请补全后再试。',
        showCancel: false
      });
      return Promise.resolve();
    }

    return courseImport.importCourses(store, ready)
      .then(({ imported }) => {
        this.setData({ showAiCourses: false, aiCourses: [] });
        this.refresh();
        const parts = ['已导入 ' + imported + ' 门课'];
        // 被丢弃的条目要如实说明，否则用户会以为课表就是导入的这些
        if (incomplete) parts.push(incomplete + ' 门缺节次未导入');
        if (norm.rejected.length) parts.push(norm.rejected.length + ' 条无法解析');
        if (parts.length > 1) {
          wx.showModal({
            title: '部分课程未导入',
            content: parts.join('；') + '。\n\n未导入的课程需要补全必要信息后再试。',
            showCancel: false
          });
        } else {
          wx.showToast({ title: parts[0], icon: 'success' });
        }
      })
      .catch((err) => {
        this.setData({ showAiCourses: false });
        this.refresh();
        wx.showModal({
          title: '导入中断',
          content: '已成功导入 ' + (err.imported || 0) + ' 门，之后写入失败。请检查云环境后重试。',
          showCancel: false
        });
        notifyError(err, { op: 'confirmAiCourses', page: 'schedule' });
      });
  },

  onShareAppMessage() {
    return {
      title: 'AI日程提醒 - 课程表 · 待办 · DDL 管理',
      path: '/pages/index/index'
    };
  }
});
