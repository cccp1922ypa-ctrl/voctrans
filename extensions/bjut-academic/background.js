const BASE = 'https://jwglxt.bjut.edu.cn';
const LOGIN_URL = BASE + '/xtgl/login_slogin.html';
const PORTAL_URL = 'https://my.bjut.edu.cn/';
const DATA_KEY = 'bjutAcademicDataV1';
const STATUS_KEY = 'bjutAcademicStatusV1';
const ALARM_NAME = 'bjutAcademicAutoSync';
const AUTO_SYNC_MINUTES = 30;
const TIMETABLE_INDEX = '/kbcx/xskbcx_cxXskbcxIndex.html?gnmkdm=N2151';
const EXAM_INDEX = '/kwgl/kscx_cxXsksxxIndex.html?gnmkdm=N358105';
const GRADE_QUERY = '/cjcx/cjcx_cxDgXscj.html?doType=query&gnmkdm=N305005';
const DAY_NAMES = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];
let syncPromise = null;

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function textOf(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

function stripHtml(value) {
  return textOf(String(value == null ? '' : value)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'"));
}

function isLoginPage(text) {
  const s = String(text || '');
  return /name=["']yhm["']/i.test(s) && /name=["']mm["']/i.test(s)
    && (/教学管理信息服务平台/.test(s) || /login_slogin\.html/i.test(s));
}

function formHeaders(referer) {
  return {
    'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
    'X-Requested-With': 'XMLHttpRequest',
    'Accept': 'application/json, text/javascript, */*; q=0.01',
    'Referer': BASE + referer
  };
}

async function fetchAcademic(path, options = {}, timeout = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    let response;
    try {
      response = await fetch(BASE + path, Object.assign({ credentials: 'include', cache: 'no-store', redirect: 'follow', signal: ctrl.signal }, options));
    } catch (err) {
      if (err && err.name === 'AbortError') throw makeError('network', '教务系统响应超时。');
      throw makeError('network', '无法连接教务系统。请确认当前处于校园网环境。');
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw makeError('login_required', '需要登录教务系统。');
      throw makeError('network', '教务系统暂时返回 HTTP ' + response.status + '。');
    }
    const text = await response.text();
    if (isLoginPage(text)) throw makeError('login_required', '需要登录教务系统。');
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(path, options = {}, timeout = 20000) {
  const text = await fetchAcademic(path, options, timeout);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw makeError('unexpected', '教务系统返回的内容无法解析，可能需要重新登录。');
  }
}

function selectedOption(html, id) {
  const re = new RegExp(`<select[^>]*id=["']${id}["'][^>]*>[\\s\\S]*?</select>`, 'i');
  const block = re.exec(String(html || ''));
  if (!block) return null;
  const options = [];
  for (const m of block[0].matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)) {
    const attrs = m[1], vm = /\bvalue\s*=\s*["']([^"']*)["']/i.exec(attrs);
    options.push({ value: vm ? vm[1] : '', text: stripHtml(m[2]), selected: /\bselected\b/i.test(attrs) });
  }
  return options.find(x => x.selected && x.value) || options.find(x => x.value) || null;
}

function termLabel(xnm, xqm) {
  const year = Number(xnm), semester = String(xqm) === '3' ? 1 : (String(xqm) === '12' ? 2 : 0);
  if (!Number.isFinite(year) || year < 1000 || !semester) return textOf(xnm) + (xqm ? ' / ' + xqm : '');
  return `${year}-${year + 1} 学年 第${semester}学期`;
}

function makeTerm(xnm, xqm) {
  xnm = textOf(xnm); xqm = textOf(xqm);
  if (!xnm || !xqm) return null;
  return { xnm, xqm, code: `${xnm}-${Number(xnm) + 1}-${xqm === '3' ? 1 : (xqm === '12' ? 2 : 0)}`, label: termLabel(xnm, xqm) };
}

function fallbackTerm() {
  const now = new Date(), month = now.getMonth() + 1;
  let year = now.getFullYear(), xqm = '12';
  if (month >= 8) xqm = '3';
  else if (month === 1) { year -= 1; xqm = '3'; }
  else year -= 1;
  return makeTerm(String(year), xqm);
}

function termFromIndex(html, xnmId, xqmId) {
  const x = selectedOption(html, xnmId), q = selectedOption(html, xqmId);
  return x && q ? makeTerm(x.value, q.value) : null;
}

function parseTimetable(data, term) {
  if (!data || typeof data !== 'object') throw makeError('unexpected', '课表返回内容为空。');
  const xsxx = data.xsxx || {};
  if (xsxx.XNM || xsxx.XQM) {
    const actual = makeTerm(xsxx.XNM || term.xnm, xsxx.XQM || term.xqm);
    if (actual) term = actual;
  }
  const lessons = [], seen = new Set();
  for (const key of ['kbList', 'sjkList', 'jxhjkcList']) {
    const rows = Array.isArray(data[key]) ? data[key] : [];
    for (const r of rows) {
      if (!r || typeof r !== 'object') continue;
      const name = textOf(r.kcmc);
      if (!name) continue;
      const scheduled = key === 'kbList';
      const day = scheduled ? Number(r.xqj) : null;
      const periods = textOf(r.jcs);
      const weeks = textOf(r.zcd || r.qsjsz);
      const lesson = {
        name,
        code: textOf(r.kch),
        teacher: textOf(r.xm || r.jsxm),
        location: textOf(r.cdmc),
        campus: textOf(r.xqmc),
        day: Number.isFinite(day) && day >= 1 && day <= 7 ? day : null,
        periods: scheduled ? periods : '',
        weeks,
        note: scheduled ? textOf(r.xkbz) : textOf(r.xkbz || r.qtkcgs || r.sjkcgs),
        kind: scheduled ? 'course' : 'other'
      };
      const keyText = JSON.stringify(lesson);
      if (seen.has(keyText)) continue;
      seen.add(keyText);
      lessons.push(lesson);
    }
  }
  lessons.sort((a, b) => {
    if (a.day == null && b.day == null) return a.name.localeCompare(b.name, 'zh-CN');
    if (a.day == null) return 1;
    if (b.day == null) return -1;
    return a.day - b.day || String(a.periods).localeCompare(String(b.periods), 'zh-CN');
  });
  return {
    term,
    student: { id: textOf(xsxx.XH), name: textOf(xsxx.XM) },
    lessons
  };
}

async function fetchTimetable() {
  const indexHtml = await fetchAcademic(TIMETABLE_INDEX, { headers: { 'Accept': 'text/html,application/xhtml+xml' } });
  const selected = termFromIndex(indexHtml, 'xnm', 'xqm') || fallbackTerm();
  const candidates = [], seen = new Set();
  const add = (t) => {
    if (!t || !t.xnm || !t.xqm || seen.has(t.code)) return;
    seen.add(t.code); candidates.push(t);
  };
  add(selected);
  const year = Number(selected.xnm);
  if (Number.isFinite(year)) {
    add(makeTerm(String(year), selected.xqm === '12' ? '3' : '12'));
    add(makeTerm(String(year - 1), '12'));
    add(makeTerm(String(year - 1), '3'));
  }
  add(fallbackTerm());
  let emptyResult = null, lastError = null;
  for (const term of candidates) {
    let data;
    try {
      data = await fetchJson('/kbcx/xskbcx_cxXsgrkb.html?gnmkdm=N2151', {
        method: 'POST',
        headers: formHeaders(TIMETABLE_INDEX),
        body: new URLSearchParams({ xnm: term.xnm, xqm: term.xqm, kzlx: 'ck', xsdm: '', kclbdm: '', kclxdm: '' }).toString()
      });
    } catch (err) {
      if (err && err.code === 'login_required') throw err;
      lastError = err;
      continue;
    }
    if (!data || typeof data !== 'object' || data.xkkg === false) continue;
    const parsed = parseTimetable(data, term);
    if (parsed.lessons.length) return parsed;
    if (!emptyResult) emptyResult = parsed;
  }
  if (emptyResult) return emptyResult;
  throw lastError || makeError('unexpected', '本次未获取到课表，请稍后重试。');
}

async function fetchExams(fallback) {
  const indexHtml = await fetchAcademic(EXAM_INDEX, { headers: { 'Accept': 'text/html,application/xhtml+xml' } });
  const term = fallback || termFromIndex(indexHtml, 'cx_xnm', 'cx_xqm') || fallbackTerm();
  const items = [];
  let totalPage = 1;
  for (let page = 1; page <= totalPage && page <= 6; page++) {
    const data = await fetchJson(EXAM_INDEX + '&doType=query', {
      method: 'POST',
      headers: formHeaders(EXAM_INDEX),
      body: new URLSearchParams({
        xnm: term.xnm, xqm: term.xqm, ksmcdmb_id: '', kch: '', kc: '', ksrq: '', kkbm_id: '',
        _search: 'false', nd: String(Date.now()), time: '0',
        'queryModel.showCount': '100', 'queryModel.currentPage': String(page),
        'queryModel.sortName': '', 'queryModel.sortOrder': 'asc'
      }).toString()
    });
    if (!data || typeof data !== 'object' || !Array.isArray(data.items)) throw makeError('unexpected', '考试安排返回内容无法识别。');
    totalPage = Math.max(1, Number(data.totalPage) || 1);
    for (const r of data.items) {
      if (!r || typeof r !== 'object') continue;
      const name = textOf(r.kcmc), date = textOf(r.ksrq), start = textOf(r.kssj);
      if (!name) continue;
      items.push({
        name, courseCode: textOf(r.kch),
        time: textOf(`${date} ${start}`),
        location: textOf(r.cdmc),
        campus: textOf(r.cdxqmc),
        seat: textOf(r.zwh)
      });
    }
    if (totalPage > 6) break;
  }
  items.sort((a, b) => a.time.localeCompare(b.time, 'zh-CN'));
  return { term, exams: items };
}

async function fetchGrades() {
  const data = await fetchJson(GRADE_QUERY, {
    method: 'POST',
    headers: formHeaders('/cjcx/cjcx_cxDgXscj.html?gnmkdm=N305005'),
    body: new URLSearchParams({
      xnm: '', xqm: '', _search: 'false', nd: String(Date.now()), time: '0',
      'queryModel.showCount': '5000', 'queryModel.currentPage': '1',
      'queryModel.sortName': '', 'queryModel.sortOrder': 'asc'
    }).toString()
  }, 25000);
  if (!data || typeof data !== 'object' || !Array.isArray(data.items)) throw makeError('unexpected', '成绩返回内容无法识别。');
  const grades = [];
  for (const r of data.items) {
    if (!r || typeof r !== 'object') continue;
    const name = textOf(r.kcmc);
    if (!name) continue;
    const xnm = textOf(r.xnm), xqm = textOf(r.xqm);
    grades.push({
      name, courseCode: textOf(r.kch),
      score: textOf(r.cj),
      credits: textOf(r.xf),
      gradePoint: textOf(r.jd),
      category: textOf(r.kcxzmc),
      term: termLabel(xnm, xqm),
      termCode: makeTerm(xnm, xqm) ? makeTerm(xnm, xqm).code : ''
    });
  }
  grades.sort((a, b) => String(b.termCode).localeCompare(String(a.termCode)) || a.name.localeCompare(b.name, 'zh-CN'));
  return { grades };
}

async function readState() {
  const stored = await chrome.storage.local.get([DATA_KEY, STATUS_KEY]);
  return {
    ok: true,
    data: stored[DATA_KEY] || null,
    status: stored[STATUS_KEY] || { state: 'idle', message: '尚未同步。', updatedAt: '' }
  };
}

function errorStatus(err) {
  const code = err && err.code ? err.code : 'unexpected';
  const message = err && err.message ? err.message : '读取教务系统失败。';
  return { state: code === 'login_required' ? 'login_required' : 'error', code, message, updatedAt: new Date().toISOString() };
}

async function runSync(reason = 'manual') {
  if (syncPromise) return syncPromise;
  syncPromise = (async () => {
    const startedAt = new Date().toISOString();
    await chrome.storage.local.set({ [STATUS_KEY]: { state: 'syncing', code: '', message: '正在读取教务系统…', updatedAt: startedAt, reason } });
    try {
      const timetable = await fetchTimetable();
      const warnings = [];
      let exams = [], grades = [];
      try { exams = (await fetchExams(timetable.term)).exams; }
      catch (err) { warnings.push('考试：' + (err.message || '读取失败')); }
      try { grades = (await fetchGrades()).grades; }
      catch (err) { warnings.push('成绩：' + (err.message || '读取失败')); }
      const now = new Date().toISOString();
      const data = {
        version: 1, source: 'jwglxt', updatedAt: now,
        term: timetable.term, student: timetable.student,
        lessons: timetable.lessons, exams, grades, warnings
      };
      await chrome.storage.local.set({
        [DATA_KEY]: data,
        [STATUS_KEY]: {
          state: warnings.length ? 'partial' : 'ok', code: '',
          message: warnings.length ? ('已更新课表；' + warnings.join('；')) : '已更新课程表、考试和成绩。',
          updatedAt: now, reason
        }
      });
    } catch (err) {
      await chrome.storage.local.set({ [STATUS_KEY]: Object.assign(errorStatus(err), { reason }) });
    }
    return await readState();
  })().finally(() => { syncPromise = null; });
  return syncPromise;
}

async function ensureAlarm() {
  try {
    if (!await chrome.alarms.get(ALARM_NAME)) {
      await chrome.alarms.create(ALARM_NAME, { delayInMinutes: 1, periodInMinutes: AUTO_SYNC_MINUTES });
    }
  } catch (e) {}
}

chrome.runtime.onInstalled.addListener(() => { ensureAlarm(); runSync('install'); });
chrome.runtime.onStartup.addListener(() => { ensureAlarm(); });
chrome.alarms.onAlarm.addListener((alarm) => { if (alarm && alarm.name === ALARM_NAME) runSync('auto'); });
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const type = msg && msg.type;
  (async () => {
    try {
      if (type === 'ping') return { ok: true, extension: 'osoka-bjut', version: chrome.runtime.getManifest().version, autoSyncMinutes: AUTO_SYNC_MINUTES };
      if (type === 'getState') return await readState();
      if (type === 'sync') return await runSync('manual');
      if (type === 'openLogin') { await chrome.tabs.create({ url: PORTAL_URL, active: true }); return { ok: true }; }
      if (type === 'clear') { await chrome.storage.local.remove([DATA_KEY, STATUS_KEY]); return { ok: true }; }
      return { ok: false, error: 'unknown_action', message: '未知操作。' };
    } catch (err) {
      return { ok: false, error: 'internal_error', message: String(err && err.message || err) };
    }
  })().then(sendResponse);
  return true;
});
