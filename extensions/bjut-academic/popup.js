const $ = id => document.getElementById(id);

function render(state) {
  const status = state && state.status ? state.status : { state: 'idle', message: '尚未同步。' };
  const data = state && state.data ? state.data : null;
  const el = $('status');
  el.textContent = status.message || '尚未同步。';
  el.className = 'status' + (status.state === 'ok' || status.state === 'partial' ? ' good' : ((status.state === 'login_required' || status.state === 'error') ? ' bad' : ''));
  if (data) {
    const student = data.student && data.student.name ? data.student.name + (data.student.id ? '（' + data.student.id + '）' : '') : '';
    const parts = [data.term && data.term.label ? data.term.label : '', student,
      '课表 ' + (Array.isArray(data.lessons) ? data.lessons.length : 0) + ' 项',
      '考试 ' + (Array.isArray(data.exams) ? data.exams.length : 0) + ' 项',
      '成绩 ' + (Array.isArray(data.grades) ? data.grades.length : 0) + ' 条',
      data.updatedAt ? '更新 ' + new Date(data.updatedAt).toLocaleString('zh-CN', { hour12: false }) : ''];
    $('summary').textContent = parts.filter(Boolean).join(' · ');
  } else $('summary').textContent = '';
  $('syncBtn').disabled = status.state === 'syncing';
}

async function refresh() {
  try { render(await chrome.runtime.sendMessage({ type: 'getState' })); }
  catch (e) { render({ status: { state: 'error', message: '无法读取本地缓存。' } }); }
}

$('syncBtn').addEventListener('click', async () => {
  const btn = $('syncBtn'); btn.disabled = true; $('status').textContent = '正在读取教务系统…'; $('status').className = 'status';
  try { render(await chrome.runtime.sendMessage({ type: 'sync' })); }
  catch (e) { render({ status: { state: 'error', message: '同步失败：' + (e && e.message || e) } }); }
  finally { btn.disabled = false; }
});
$('loginBtn').addEventListener('click', () => { chrome.runtime.sendMessage({ type: 'openLogin' }); });
$('clearBtn').addEventListener('click', async () => {
  if (!confirm('清除扩展保存的课表、考试和成绩缓存？登录状态不会受影响。')) return;
  await chrome.runtime.sendMessage({ type: 'clear' });
  refresh();
});
refresh();
