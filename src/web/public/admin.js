const list = document.querySelector('#servers');
const notice = document.querySelector('#notice');

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

async function request(path, method = 'GET', data) {
  const response = await fetch('/api/admin/' + path, {
    method, signal: AbortSignal.timeout(30000),
    headers: data && { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  if (response.status === 401) {
    location.replace('/auth/login?next=admin');
    return new Promise(() => {});
  }
  const result = await response.json().catch(() => undefined);
  if (!response.ok || result === undefined) throw new Error(result?.error || 'Request failed. Please try again.');
  return result;
}

function row(server) {
  const action = (text, className, question, run) => el('button', { type: 'button', className, onclick: async event => {
    if (question && !confirm(question)) return;
    event.target.disabled = true;
    try {
      await run();
      notice.textContent = '';
      await load();
    } catch (error) {
      notice.textContent = error.message;
      event.target.disabled = false;
    }
  } }, text);
  const path = 'servers/' + server.id;
  const details = [server.members + ' members', 'owned by ' + server.owner,
    server.joinedAt && 'added ' + new Date(server.joinedAt).toLocaleDateString(), server.id].filter(Boolean).join(' · ');
  return el('div', { className: 'row type' },
    el('div', {}, el('h2', {}, server.name), el('small', {}, details)),
    server.approved
      ? action('Turn off', '', 'Turn Relay off in ' + server.name + '? Its tickets and settings are kept.', () => request(path, 'PUT', { approved: false }))
      : action('Approve', 'primary', '', () => request(path, 'PUT', { approved: true })),
    action('Leave', 'danger', 'Make Relay leave ' + server.name + '? Someone has to invite it again.', () => request(path, 'DELETE')));
}

async function load() {
  const servers = await request('servers');
  const group = (title, rows, empty) => [el('h2', {}, title),
    rows.length ? el('div', { className: 'types' }, ...rows.map(row)) : el('p', {}, empty)];
  list.replaceChildren(
    ...group('Waiting for approval', servers.filter(s => !s.approved), 'Nothing is waiting.'),
    ...group('Approved', servers.filter(s => s.approved), 'No approved servers yet.'));
}

load().catch(error => { list.textContent = error.message; });
