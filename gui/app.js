const form = document.querySelector('#repository');
const state = document.querySelector('#state');
const timeline = document.querySelector('#events');
const profile = document.querySelector('#profile');
const outcome = document.querySelector('#outcome');
const buttons = [...form.querySelectorAll('button')];

function render(job) {
  state.textContent = { running: 'Running', inspected: 'Inspection complete', complete: 'Task published', failed: 'Run failed' }[job.status] || job.status;
  if (timeline.children.length !== job.events.length) {
    timeline.replaceChildren(...job.events.map(event => {
      const item = document.createElement('li');
      item.textContent = event.message;
      return item;
    }));
    timeline.scrollTop = timeline.scrollHeight;
  }
  if (job.result?.profile) {
    const p = job.result.profile;
    const rows = [['Commit', job.result.baseCommit], ['Language', p.language], ['Package manager', p.manager],
      ['Framework', p.runner], ['Structure', p.structure + ' · ' + p.sourceRoots.join(', ')],
      ['Install', p.install], ['Build', p.build || p.compile || 'None detected'], ['Baseline', p.baseline],
      ['Baseline scope', p.baselineScope], ['Container', p.image]];
    profile.replaceChildren(...rows.flatMap(([label, value]) => {
      const key = document.createElement('dt');
      const data = document.createElement('dd');
      key.textContent = label;
      data.textContent = value;
      return [key, data];
    }));
    profile.hidden = false;
  }
  outcome.textContent = job.error || (job.run ? 'Evidence: ' + job.run.replaceAll('\\', '/') + '/manifest.json' : '');
  for (const task of job.result?.tasks || []) {
    outcome.textContent += '\n' + task.title + '\nNop ' + task.rewards.nop + ' · Oracle ' + task.rewards.oracle +
      ' · Mutation ' + task.rewards.mutation + '\n' + task.path;
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  buttons.forEach(button => { button.disabled = true; });
  timeline.replaceChildren();
  outcome.textContent = '';
  profile.hidden = true;
  state.textContent = 'Starting';
  try {
    const { token } = await fetch('/api/token').then(response => response.json());
    const headers = { 'Content-Type': 'application/json', 'X-Factory-Token': token };
    const body = Object.fromEntries(new FormData(form));
    body.mode = event.submitter?.value ?? 'inspect';
    const started = await fetch('/api/jobs', { method: 'POST', headers, body: JSON.stringify(body) });
    const job = await started.json();
    if (!started.ok) throw new Error(job.error);
    for (;;) {
      const response = await fetch('/api/jobs/' + job.id, { headers });
      const current = await response.json();
      if (!response.ok) throw new Error(current.error);
      render(current);
      if (current.status !== 'running') break;
      await new Promise(resolve => setTimeout(resolve, 1250));
    }
  } catch (error) {
    state.textContent = 'Run failed';
    outcome.textContent = error.message;
  } finally {
    buttons.forEach(button => { button.disabled = false; });
  }
});
