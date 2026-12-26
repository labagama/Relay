import { takeDashboard, saveDashboard, trackForm } from './refresh.js?v=3';
const $ = selector => document.querySelector(selector);
const page = $('#page');
const guild = $('#guild');
const welcome = $('#welcome');
const servers = $('#servers');
const editor = $('dialog');
const notice = $('#notice');

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const div = (className, ...children) => el('div', { className }, ...children);
const button = (text, onclick, className = '') => el('button', { type: 'button', onclick, className }, text);
const label = (title, control) => el('label', {}, title, control);
const field = (title, name, value, maxLength, required = false) =>
  label(title, el(maxLength > 256 ? 'textarea' : 'input', { name, value: value ?? '', maxLength, required }));
const check = (title, name, checked, value = 'on') =>
  el('label', { className: 'check' }, el('input', { type: 'checkbox', name, checked: !!checked, value }), title);

function select(title, name, choices, value, empty) {
  const control = el('select', { name, required: empty === undefined });
  const isChannel = choices === resources?.channels || choices === resources?.logChannels;
  const isRole = choices === resources?.roles || choices === resources?.staffRoles;
  if (empty !== undefined || !value) control.add(new Option(empty ?? 'Choose…', ''));
  for (const item of choices) {
    const prefix = isChannel ? '#' : isRole ? '@' : '';
    control.add(new Option(prefix + (item.name ?? item), item.id ?? item));
  }
  if (value) {
    control.value = value;
    if (!control.value) control.add(new Option('Unavailable · ' + value, value, false, true));
  }
  const wrapper = label(title, control);
  return wrapper;
}

// Finds staff by name. The server only offers people who can own, or be mentioned in, every given ticket.
function staffPicker(title, ids, { mention = false, max = 1, value = [] } = {}) {
  const chosen = new Map(value.map(person => [person.id, person]));
  const input = el('input', { maxLength: 32, autocomplete: 'off', ariaLabel: title,
    placeholder: mention ? 'Mention staff by name' : 'Type a name' });
  const chips = div('staff-chosen'), results = div('staff-results');
  const node = div('staff-picker', label(mention ? '' : title, input), chips, results);
  const text = person => person.display === person.name ? '@' + person.name : person.display + ' · @' + person.name;
  let found = [], wait, sequence = 0;
  function clearResults() {
    clearTimeout(wait);
    sequence++;
    found = [];
    results.replaceChildren();
  }
  function draw() {
    clearResults();
    input.value = '';
    input.hidden = chosen.size >= max;
    input.setCustomValidity(mention || chosen.size ? '' : 'Choose someone from the list.');
    chips.replaceChildren(...[...chosen.values()].map(person => {
      const remove = button(text(person) + ' ×', () => { chosen.delete(person.id); draw(); input.focus(); });
      remove.ariaLabel = 'Remove ' + text(person);
      return remove;
    }));
  }
  function pick(person) {
    chosen.set(person.id, person);
    draw();
    (input.hidden ? chips.lastChild : input).focus();
  }
  async function find() {
    const id = ++sequence;
    try {
      const people = await api('tickets/staff?' + new URLSearchParams({
        q: input.value.trim(), tickets: ids, for: mention ? 'mention' : 'assign' }));
      if (id !== sequence) return;
      found = people.filter(person => !chosen.has(person.id));
      results.replaceChildren(...found.map(person => button(text(person), () => pick(person))),
        found.length ? '' : el('small', { role: 'status' },
          input.value.trim() ? 'No staff with that name can work on this ticket.' : 'Start typing a name.'));
    } catch (error) {
      if (id === sequence) results.replaceChildren(el('small', { role: 'alert' }, error.message));
    }
  }
  input.oninput = () => {
    clearTimeout(wait);
    sequence++;
    found = [];
    wait = setTimeout(find, 250);
  };
  input.onfocus = find;
  input.onkeydown = event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    if (found.length) pick(found[0]);
  };
  // Keep focus in the field so the list is still there when the click lands.
  results.onmousedown = event => event.preventDefault();
  node.addEventListener('focusout', event => { if (!node.contains(event.relatedTarget)) clearResults(); });
  draw();
  return Object.assign(node, { chosen: () => [...chosen.values()], clear() { chosen.clear(); draw(); } });
}

let timer;
function notify(message, error = false) {
  (editor.open ? editor : document.body).append(notice);
  clearTimeout(timer);
  notice.className = error ? 'danger' : '';
  notice.textContent = message;
  timer = setTimeout(() => notice.replaceChildren(), 5000);
}

async function request(path, method = 'GET', data, timeout = 30000) {
  const response = await fetch(path, {
    method, signal: AbortSignal.timeout(timeout),
    headers: data && { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (response.status === 401) {
    login();
    throw new Error('Sign in to continue.');
  }
  if (response.status === 403 && path.startsWith('/api/guilds/' + guild.value + '/') && !can('configure')) {
    saveDashboard(null);
    account = undefined;
    location.reload();
    throw new Error('Dashboard permissions changed.');
  }
  const result = await response.json().catch(() => undefined);
  if (!response.ok || result === undefined) throw new Error(result?.error || 'Request failed. Please try again.');
  return result;
}

let account;
let snapshot = () => ({});
let editorSnapshot;
function rememberDashboard() {
  if (!account) return;
  saveDashboard(guild.value ? {
    user: account, guild: guild.value, view: views[current][0], ...snapshot(),
    ...(editor.open ? { editor: editorSnapshot?.() } : {}),
  } : null);
}

// Capture edits while the page is active. Some browsers omit pagehide.
for (const event of ['input', 'change', 'click', 'pagehide']) {
  window.addEventListener(event, rememberDashboard);
}
editor.addEventListener('close', rememberDashboard);

function login() {
  account = undefined;
  saveDashboard(null);
  stopInbox();
  revision++;
  $('header').hidden = true;
  editor.close();
  for (const nav of document.querySelectorAll('.ticket-nav,.config-nav')) nav.hidden = true;
  guild.hidden = servers.hidden = $('.tabs').hidden = page.hidden = true;
  $('#account').replaceChildren();
  welcome.hidden = false;
  welcome.innerHTML = `
    <img src="/wrench.png" alt="" width="112" height="112">
    <h1>Relay</h1>
    <p>Sign in to answer tickets or change how the bot works on your server.</p>
    <a class="primary" href="/auth/login">Sign in with Discord</a>
    <a class="invite" href="/auth/login">Add Relay to a server</a>`;
  // The invite URL is only available after OAuth.
  $('.invite').onclick = () => sessionStorage.setItem('inviteRelay', '1');
  $('#welcome .primary').onclick = () => sessionStorage.removeItem('inviteRelay');
}

const views = [
  ['Inbox', inbox],
  ['Routing & Defaults', settings],
  ['Ticket Types', ticketTypes],
  ['Publish Panel', panel],
  ['Archive', transcripts],
  ['Overview', overview],
  ['Forums', forums],
  ['Monitors', monitors],
  ['Self-roles', selfRoles],
  ['Staff access', staffAccess],
  ['Setup', setup],
];

const permissions = new Map();
const can = key => permissions.get(guild.value)?.[key];
const viewAllowed = ([, render]) => can(render === inbox ? 'work' : render === transcripts ? 'archive'
  : render === overview ? 'reporting' : 'configure');

let current = 0;
let revision = 0;
let resources;
let setupState;
const selectedForum = new Map();
const api = (path, method, data) => request('/api/guilds/' + guild.value + '/' + path, method, data);

const icons = new Map();
const badge = el('code', { className: 'inbox-count' });
let stopInbox = () => {};

function watchQueue(update, disconnect = () => {}, onError = () => {}) {
  let stopped = false;
  let sequence = 0;
  async function refresh() {
    if (stopped) return;
    const requestId = ++sequence;
    try {
      const { tickets, counts, tags } = await api('tickets/open?counts=' + (update ? 'include' : 'only'));
      if (stopped || requestId !== sequence) return;
      badge.textContent = counts.all;
      update?.(tickets, counts, tags);
    } catch (error) {
      if (!stopped && requestId === sequence) { notify(error.message, true); onError(); }
    }
  }
  const timer = setInterval(refresh, 15000);
  stopInbox = () => {
    stopped = true;
    clearInterval(timer);
    disconnect();
  };
  refresh();
  return refresh;
}

function segments(labels, onChange) {
  const buttons = labels.map((name, i) => button(name, () => {
    buttons.forEach(b => b.setAttribute('aria-pressed', String(b === buttons[i])));
    onChange(i);
  }));
  buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(i === 0)));
  return div('segments', ...buttons);
}

function relativeTime(value) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 60000));
  if (!minutes) return 'Just now';
  return (minutes < 60 ? minutes + 'm' : minutes < 1440 ? Math.floor(minutes / 60) + 'h'
    : Math.floor(minutes / 1440) + 'd') + ' ago';
}

function avatar(name, url) {
  const node = el('span', { className: 'portrait' }, name.slice(0, 1).toUpperCase());
  if (/^https:\/\//i.test(url)) {
    const img = el('img', { src: url, alt: '' });
    img.onerror = () => node.replaceChildren(name.slice(0, 1).toUpperCase());
    node.replaceChildren(img);
  }
  return node;
}

function external(href, child) {
  return el('a', { href, target: '_blank', rel: 'noopener noreferrer' }, child);
}

// Tokenize into text nodes and a small set of elements. Never parse Discord text as HTML.
function richText(text) {
  const body = div('message-text');
  const tokens = /```[\s\S]*?```|`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|https:\/\/[^\s<>"`]+|@[\p{L}\p{N}_.-]+/gu;
  let start = 0;
  for (const { 0: token, index } of text.matchAll(tokens)) {
    body.append(text.slice(start, index));
    if (token.startsWith('```')) body.append(el('pre', {}, token.slice(3, -3)));
    else if (token.startsWith('`')) body.append(el('code', {}, token.slice(1, -1)));
    else if (token.startsWith('**')) body.append(el('strong', {}, token.slice(2, -2)));
    else if (token.startsWith('*')) body.append(el('em', {}, token.slice(1, -1)));
    else if (token.startsWith('@')) body.append(el('span', { className: 'mention' }, token));
    else body.append(external(token, token));
    start = index + token.length;
  }
  body.append(text.slice(start));
  return body;
}

function messageBody(item) {
  const body = div('message-body');
  if (item.content) body.append(richText(item.content));
  function imageLink(url, name) {
    return external(url, el('img', { src: url, alt: name, referrerPolicy: 'no-referrer' }));
  }
  for (const file of item.attachments ?? []) {
    if (!/^https:\/\//i.test(file.url)) continue;
    if (file.isImage) body.append(imageLink(file.url, file.name));
    else {
      const chip = external(file.url, '↓ ' + file.name);
      chip.className = 'pill';
      chip.download = file.name;
      body.append(chip);
    }
  }
  for (const sticker of item.stickers ?? []) body.append(el('span', { className: 'pill' }, '[Sticker: ' + sticker.name + ']'));
  for (const embed of item.embeds ?? []) {
    const card = div('discord-card');
    if (embed.title) card.append(el('strong', {}, embed.title));
    if (embed.description) card.append(richText(embed.description));
    if (/^https:\/\//i.test(embed.imageUrl)) card.append(imageLink(embed.imageUrl, embed.title || 'Embedded image'));
    if (!card.childElementCount) card.append('Discord embed');
    body.append(card);
  }
  if (!body.childElementCount) body.append(el('small', {}, 'View message in Discord'));
  return body;
}

function ownerName(t) {
  if (!t.claimed_by) return 'Unassigned';
  return t.claimedByUsername && t.claimedByUsername !== 'Unknown user' ? '@' + t.claimedByUsername : t.claimed_by;
}

function ticketContext(t, openerId) {
  const id = t.openerId ?? t.opener_id ?? openerId ??
    t.openerAvatar?.match(/^https:\/\/cdn\.discordapp\.com\/(?:guilds\/\d+\/users|avatars)\/(\d{17,20})\//)?.[1];
  const copy = button(id + ' ⧉', async () => {
    try {
      await navigator.clipboard.writeText(id);
      notify('Discord ID copied');
    } catch { notify('Could not copy the Discord ID.', true); }
  }, 'pill');
  copy.title = 'Copy Discord ID';
  const details = el('dl');
  for (const [label, value] of [
    ['Owner', ownerName(t)],
    ['Ticket type', t.ticketTypeName], ['Channel', '#' + t.channel_name],
    ['Opened', relativeTime(t.createdAt)],
    ['First response', t.firstResponseAt ? new Date(t.firstResponseAt).toLocaleString() : 'Pending'],
    ['SLA', t.slaBreached ? 'Breached' : 'No breach'],
  ]) details.append(el('dt', {}, label), el('dd', {}, value));
  const answers = div('answers');
  for (const field of t.formAnswers ?? []) {
    answers.append(div('answer', el('small', {}, field.label ?? field.question), div('', field.answer || 'No answer')));
  }
  if (!answers.childElementCount) answers.append(el('small', {}, 'No intake form submitted'));
  return div('context-body', div('row', avatar(t.openerUsername, t.openerAvatar),
    div('', el('strong', {}, t.openerUsername), id ? copy : el('small', {}, 'Discord ID unavailable'))),
    el('h3', {}, 'Details'), details, el('h3', {}, 'Intake form'), answers);
}

function conversationFeed(timeline, jump, path, reply, identify, unread, read) {
  const items = new Map(), cards = new Map();
  const key = item => item.kind + item.id;
  let following = true;
  const nearEnd = () => timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 60;
  function latest() {
    following = true;
    timeline.scrollTop = timeline.scrollHeight;
    jump.hidden = true;
  }
  jump.onclick = latest;
  jump.hidden = true;
  timeline.onscroll = () => {
    following = nearEnd();
    if (following) jump.hidden = true;
  };
  timeline.addEventListener('load', () => { if (following) latest(); }, true);

  function edit(card, item) {
    const input = el('textarea', { value: item.editableBody ?? item.content, maxLength: 1900, ariaLabel: 'Edit content' });
    const error = el('small', { role: 'alert' });
    const cancel = button('Cancel', finish);
    const save = button('Save', async () => {
      if (!input.value.trim()) return error.textContent = 'Enter some text to save.';
      save.disabled = cancel.disabled = input.readOnly = true;
      save.textContent = 'Saving…';
      try {
        const route = item.kind === 'note' ? 'notes/' : 'messages/';
        const updated = await api(path + route + item.id, 'PATCH', { content: input.value.trim() });
        merge([updated]);
        finish();
      } catch (err) {
        error.textContent = err.message;
        save.disabled = cancel.disabled = input.readOnly = false;
        save.textContent = 'Save';
      }
    }, 'primary');
    function finish() {
      card.classList.remove('editing');
      populate(card, items.get(key(item)));
    }
    input.onkeydown = e => {
      if (e.isComposing || input.readOnly) return;
      if (e.key === 'Escape') finish();
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        save.click();
      }
    };
    card.classList.add('editing');
    card.querySelector('.message-body').replaceWith(div('inline-editor', input, div('row', error, cancel, save)));
    input.focus();
  }

  function populate(card, item) {
    const note = item.kind !== 'message';
    const meta = div('row byline', el('strong', {}, item.authorName));
    if (note || item.isStaffReply || item.staff || item.isBot) {
      meta.append(el('span', { className: item.isBot && !item.isStaffReply ? 'pill' : 'staff-label' },
        item.kind === 'event' ? 'Staff activity' : note ? 'Note · only staff see this' : item.isStaffReply || item.staff ? 'Staff' : 'Bot'));
    }
    const time = new Date(item.createdAt).toTimeString().slice(0, 5);
    meta.append(el('small', {}, time));
    card.title = time;
    card.classList.toggle('internal', note);
    card.replaceChildren(avatar(item.authorName, item.authorAvatar), meta);
    const quote = item.replyTo;
    if (quote) {
      const target = items.get('message' + quote.id);
      card.append(button('↳ @' + (target?.authorName ?? quote.authorName) + ' · ' +
        (target?.content || quote.preview || 'Attachment').slice(0, 80), () => {
        const original = cards.get('message' + quote.id);
        if (!original) return notify('Original message unavailable in this history.');
        original.scrollIntoView({ block: 'center' });
        original.animate([{ background: 'rgba(248,250,252,.28)' }, { background: 'transparent' }], 1500);
      }, 'quote'));
    }
    const body = messageBody(item);
    if (item.mentions?.length) body.prepend(el('small', { className: 'mention' },
      item.mentions.map(id => id === account ? '@You' : '@' + id).join(' ')));
    if (item.kind === 'note' && unread().includes(item.id)) {
      const mark = button('Mark mention read', () => read(item.id, mark));
      body.append(mark);
    }
    if (item.editedAt) body.append(el('small', {}, ' (edited)'));
    const actions = div('message-actions');
    if (!note) actions.append(button('Reply', () => reply(item)));
    if (item.canEdit === true) actions.append(button('Edit', () => edit(card, item)));
    card.append(body, actions);
  }

  function merge(events, live = false) {
    const follow = nearEnd();
    let added = false;
    const changed = new Set();
    for (const event of events) {
      const item = { ...event, kind: event.kind.replace(/_update$/, ''),
        timestamp: event.timestamp ?? Date.parse(event.createdAt) };
      const id = key(item);
      const old = items.get(id);
      if (old?.editedAt && (!item.editedAt || old.editedAt > item.editedAt)) continue;
      if (!old && !event.kind.endsWith('_update')) added = true;
      if (item.kind === 'message' && item.staff === false && !item.isBot) identify(item.authorId);
      items.set(id, item);
      changed.add(id);
    }
    const today = new Date(), yesterday = new Date();
    yesterday.setDate(today.getDate() - 1);
    let previous, day, cursor = timeline.firstChild;
    for (const item of [...items.values()].sort((a, b) => a.timestamp - b.timestamp)) {
      const date = new Date(item.createdAt), currentDay = date.toDateString();
      const id = key(item);
      const card = cards.get(id) ?? el('article');
      cards.set(id, card);
      if (day !== currentDay) {
        const label = currentDay === today.toDateString() ? 'Today' : currentDay === yesterday.toDateString()
          ? 'Yesterday' : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        card.dataset.day = label;
      } else delete card.dataset.day;
      card.classList.toggle('grouped', day === currentDay && item.kind === 'message' &&
        previous.kind === 'message' && !item.replyTo && !previous.replyTo &&
        previous.authorId === item.authorId && previous.authorName === item.authorName &&
        item.timestamp - previous.timestamp < 300000);
      if (!card.classList.contains('editing') && (changed.has(id) || changed.has('message' + item.replyTo?.id))) {
        populate(card, item);
      }
      if (cursor !== card) timeline.insertBefore(card, cursor);
      cursor = card.nextSibling;
      previous = item;
      day = currentDay;
    }
    if (follow) latest();
    else if (added && live) jump.hidden = false;
  }
  return { merge, latest, items };
}

const priorities = ['Low', 'Normal', 'High', 'Urgent'];

async function inbox() {
  return saved => {
    const queue = div('queue', 'Loading tickets…');
    const pane = div('conversation');
    const context = el('aside', { className: 'ticket-context' });
    const search = el('input', { type: 'search', placeholder: 'Search #ID, user, type...', ariaLabel: 'Search tickets', value: saved?.search ?? '' });
    let tickets = [], selected, stream, updateHeader, conversation;
    let resume = saved?.conversation;
    let response = saved?.response ?? (saved?.filter === 2 ? 'staff' : 'all');
    let owner = saved?.owner ?? (saved?.filter === 1 ? 'unassigned' : '');
    const ticketDrafts = new Map(saved?.drafts ?? []);
    const rules = {
      all: () => true, staff: t => t.waiting, customer: t => !t.waiting,
      overdue: t => t.overdue, unassigned: t => !t.claimed_by, mine: t => t.claimed_by === account,
    };
    const filters = div('queue-filters');
    const controls = new Map();
    for (const [key, name] of Object.entries({ all: 'All', staff: 'Needs reply', customer: 'Answered',
      overdue: 'Overdue', unassigned: 'Unassigned', mine: 'Mine' })) {
      const control = button(name, () => {
        if (key === 'mine' || key === 'unassigned') owner = owner === key ? '' : key;
        else response = key;
        draw();
      });
      control.append(el('code', {}, '…'));
      controls.set(key, control);
      filters.append(control);
    }
    const choices = { ...saved?.choices };
    function filter(key, title, values = []) {
      const field = el('select', { ariaLabel: title, onchange: () => { choices[key] = field.value; draw(); } });
      function fill(options) {
        const entries = new Map(options.map(value => Array.isArray(value) ? value : [value, value]));
        if (choices[key] && !entries.has(choices[key])) entries.set(choices[key], choices[key]);
        field.replaceChildren(new Option(title, ''), ...Array.from(entries, ([id, name]) => new Option(name, id)));
        field.value = choices[key] || '';
      }
      fill(values);
      return { field, fill };
    }
    const priority = filter('priority', 'All priorities', priorities);
    const tag = filter('tag', 'All tags');
    const type = filter('type', 'All types');
    const sort = filter('sort', 'Overdue first', [['priority', 'Priority first'], ['wait', 'Longest wait']]);
    const owned = button('', () => { owner = ''; draw(); });
    const mentions = button('Mentions', () => { choices.mentions = !choices.mentions; draw(); });
    const more = el('summary', {}, 'Sort and filter');
    const extra = el('details', { className: 'queue-more' }, more,
      div('queue-options', priority.field, tag.field, type.field, sort.field, mentions, owned));
    const catalog = el('datalist', { id: 'guild-tags' });
    const picked = new Map();
    const selection = el('small', { role: 'status' });
    const review = button('Bulk actions', bulkActions, 'primary');
    const bar = div('bulk-bar', selection, div('row', review, button('Clear', () => {
      picked.clear();
      draw();
      search.focus();
    })));
    bar.hidden = true;
    const dialog = el('dialog', { ariaLabel: 'Bulk ticket actions', onclose: () => {
      if (bar.hidden) search.focus();
    } });
    const workspace = div('inbox', div('ticket-list', search, filters, extra, catalog, bar, queue), pane, context);
    page.append(workspace, dialog);

    function showSelection() {
      bar.hidden = !picked.size;
      selection.textContent = picked.size + ' selected · ' + [...picked.keys()].map(id => '#' + id).join(', ');
    }

    function bulkActions() {
      const items = [...picked.values()];
      const ids = items.map(t => '#' + t.id).join(', ');
      const heading = el('h1', {}, 'Bulk actions');
      const body = div('card bulk-summary');
      const cancel = button('Cancel', () => dialog.close());
      const content = div('editor-content', heading, body);
      dialog.replaceChildren(content);
      const action = el('select', {}, new Option('Assign or transfer', 'assign'), new Option('Set priority', 'priority'),
        new Option('Add tag', 'tag'), new Option('Remove tag', 'remove'), new Option('Close tickets', 'close'));
      const fields = div('bulk-fields');
      const submit = el('button', { type: 'submit', className: 'primary' });
      const reason = el('textarea', { required: true, rows: 4, maxLength: 1024 });
      const target = staffPicker('New owner', items.map(t => t.id));
      const level = el('select', {}, ...priorities.map(name => new Option(name, name)));
      const tagName = el('input', { required: true, maxLength: 32, pattern: '.*\\S.*' });
      tagName.setAttribute('list', catalog.id);
      function choose() {
        submit.textContent = action.value === 'close' ? 'Review closure' : 'Apply to ' + items.length;
        fields.replaceChildren(action.value === 'close' ? label('Reason shown in each transcript', reason)
          : action.value === 'assign' ? target
          : action.value === 'priority' ? label('Priority', level) : label('Tag', tagName));
      }
      action.onchange = choose;
      reason.oninput = () => reason.setCustomValidity(reason.value.trim() ? '' : 'Enter a reason.');
      choose();
      const form = el('form', { className: 'card' }, el('p', {}, items.length + ' selected · ' + ids),
        label('Action', action), fields, div('actions row', cancel, submit));
      function edit() {
        heading.textContent = 'Bulk actions';
        content.replaceChildren(heading, form);
        action.focus();
      }
      const outcomes = new Map();
      async function run(payload, batch) {
        if (!outcomes.size && batch.some(t => !picked.has(t.id))) {
          dialog.close();
          notify('The queue changed. Review the remaining selection before applying actions.', true);
          return;
        }
        dialog.oncancel = event => event.preventDefault();
        heading.textContent = 'Processing ' + batch.length + ' tickets…';
        content.replaceChildren(heading, body);
        body.replaceChildren(el('p', { role: 'status' }, 'Waiting for ticket updates…'));
        const done = button('Done', () => dialog.close());
        try {
          const { results } = await request('/api/guilds/' + guild.value + '/tickets/bulk', 'POST', {
            ...payload, items: batch.map(({ id, ownerVersion }) => ({ id, ownerVersion })),
          }, 180000);
          for (const result of results) {
            outcomes.set(result.id, result);
            picked.delete(result.id);
          }
          draw();
          heading.textContent = 'Bulk results';
          const failed = batch.filter(t => outcomes.get(t.id).status === 'failed').map(t => ({
            id: t.id, ownerVersion: outcomes.get(t.id).ownerVersion ?? t.ownerVersion,
          }));
          body.replaceChildren(...items.map(t => {
            const result = outcomes.get(t.id);
            return div('bulk-result', el('strong', {}, '#' + t.id + ' · ' + result.status),
              result.message ? el('p', {}, result.message) : '');
          }));
          const actions = div('row actions', done);
          if (failed.length) actions.append(button('Retry failed (' + failed.length + ')', () => run(payload, failed), 'primary'));
          body.append(actions);
        } catch (error) {
          heading.textContent = 'Results unavailable';
          body.replaceChildren(el('p', { role: 'alert' }, error.message + ' Check the queue before trying again.'), done);
        } finally {
          dialog.oncancel = null;
          done.focus({ preventScroll: true });
          content.scrollTop = 0;
          refresh();
        }
      }
      form.onsubmit = event => {
        event.preventDefault();
        if (action.value === 'close') {
          const payload = { action: 'close', reason: reason.value.trim(), confirmed: true };
          heading.textContent = 'Close ' + items.length + ' tickets?';
          const back = button('Back', edit);
          body.replaceChildren(el('p', {}, 'Relay will archive each transcript, log the closure and delete these channels.'),
            ...items.map(t => el('p', {}, '#' + t.id + ' · ' + t.openerUsername + ' · ' + ownerName(t))),
            el('strong', {}, 'Reason'), el('p', { className: 'bulk-reason' }, payload.reason),
            div('row actions', back, button('Confirm closure', () => run(payload, items), 'primary')));
          content.replaceChildren(heading, body);
          back.focus({ preventScroll: true });
          content.scrollTop = 0;
        } else {
          run(action.value === 'assign' ? { action: 'assign', ownerId: target.chosen()[0].id }
            : action.value === 'priority' ? { action: 'priority', priority: level.value }
            : { action: 'tag', tag: tagName.value, remove: action.value === 'remove' }, items);
        }
      };
      edit();
      dialog.showModal();
    }
    search.oninput = draw;
    snapshot = () => ({ response, owner, choices, search: search.value, drafts: [...ticketDrafts],
      conversation: selected ? conversation() : resume });
    function reset() {
      if (selected) ticketDrafts.set(selected, conversation());
      editor.close();
      stream?.close();
      const prior = selected;
      stream = selected = undefined;
      workspace.classList.remove('active', 'show-context');
      context.replaceChildren();
      pane.replaceChildren(div('blank', el('h2', {}, tickets.length ? 'Select a ticket' : 'Inbox clear'),
        el('p', {}, tickets.length ? 'Choose a conversation from the queue.' : 'New tickets will appear here.')));
      draw();
      if (prior) (queue.querySelector('[data-ticket="' + prior + '"]') ?? search).focus();
    }
    const refresh = watchQueue((rows, counts, tags) => {
      tag.fill(tags);
      type.fill(rows.map(t => [String(t.typeId ?? 'general'), t.ticketTypeName]));
      catalog.replaceChildren(...tags.map(name => new Option(name, name)));
      tickets = rows;
      for (const [key, control] of controls) control.lastChild.textContent = counts[key];
      const openIds = new Set(rows.map(t => t.id));
      for (const id of ticketDrafts.keys()) if (!openIds.has(id)) ticketDrafts.delete(id);
      const ticket = rows.find(t => t.id === resume?.id);
      if (ticket) open(ticket, resume);
      resume = undefined;
      const active = rows.find(t => t.id === selected);
      if (!active) return reset();
      updateHeader(active);
      draw();
    }, () => stream?.close(), () => {
      if (!tickets.length) queue.replaceChildren(div('blank', 'Queue unavailable. ', button('Retry', refresh)));
    });

    function draw() {
      const focused = queue.contains(document.activeElement) ? document.activeElement.dataset : {};
      const visible = new Set();
      for (const [key, control] of controls)
        control.setAttribute('aria-pressed', String(key === response || key === owner));
      queue.replaceChildren();
      const active = Object.values(choices).filter(Boolean).length + (owner && !(owner in rules) ? 1 : 0);
      more.textContent = 'Sort and filter' + (active ? ' · ' + active + ' on' : '');
      const query = search.value.trim().toLowerCase();
      mentions.setAttribute('aria-pressed', String(!!choices.mentions));
      mentions.textContent = 'Mentions · ' + tickets.filter(t => t.unreadMentions.length).length + ' unread';
      owned.hidden = !owner || owner in rules;
      if (!owned.hidden) owned.textContent = 'Owner · ' + (tickets.find(t => t.claimed_by === owner)?.claimedByUsername || owner) + ' ×';
      const rows = choices.sort === 'wait' ? [...tickets].sort((a, b) => b.waiting_ms - a.waiting_ms)
        : choices.sort === 'priority' ? [...tickets].sort((a, b) =>
        priorities.indexOf(b.priority) - priorities.indexOf(a.priority) || b.waiting_ms - a.waiting_ms) : tickets;
      for (const t of rows) {
        if ((choices.priority && t.priority !== choices.priority) || (choices.tag && !t.tags.includes(choices.tag)) ||
            (choices.type && String(t.typeId ?? 'general') !== choices.type) ||
            (choices.mentions && !t.unreadMentions.length)) continue;
        if (!rules[response](t) || (owner && !(rules[owner]?.(t) ?? (t.claimed_by === owner)))) continue;
        if (!('#' + t.id + ' ' + t.openerUsername + ' ' + t.ticketTypeName).toLowerCase().includes(query)) continue;
        const row = button('', () => open(t), 'ticket-row');
        row.setAttribute('aria-pressed', String(t.id === selected));
        row.dataset.ticket = t.id;
        const status = el('small', { className: t.overdue ? 'overdue' : '' },
          t.overdue ? 'Overdue' : t.waiting ? 'Needs reply' : 'Answered');
        row.append(div('row', el('strong', {}, t.openerUsername), el('span', { className: 'number' }, '#' + t.id),
          el('small', {}, relativeTime(t.lastMessageAt || t.createdAt))),
          div('snippet', t.lastMessagePreview || 'Preview unavailable'),
          div('row', div('snippet meta', [t.unreadMentions.length ? '@You' : '', t.priority === 'Normal' ? '' : t.priority,
            t.ticketTypeName, ownerName(t), ...t.tags].filter(Boolean).join(' · ')), status));
        visible.add(t.id);
        const box = el('input', { type: 'checkbox', checked: picked.has(t.id), ariaLabel: 'Select ticket #' + t.id });
        box.dataset.pick = t.id;
        box.onchange = () => {
          if (!box.checked) picked.delete(t.id);
          else if (picked.size === 10) {
            box.checked = false;
            notify('Select up to 10 tickets at a time.', true);
          } else picked.set(t.id, t);
          showSelection();
        };
        queue.append(div('queue-entry priority-' + t.priority.toLowerCase(), el('label', {}, box), row));
        if (row.dataset.ticket === focused.ticket) row.focus({ preventScroll: true });
        if (box.dataset.pick === focused.pick) box.focus({ preventScroll: true });
      }
      for (const id of picked.keys()) if (!visible.has(id)) picked.delete(id);
      showSelection();
      if (!queue.childElementCount) queue.append(div('blank', 'No tickets in this queue.'));
    }

    function open(ticket, previous) {
      if (ticket.id === selected) return;
      if (selected) ticketDrafts.set(selected, conversation());
      previous ??= ticketDrafts.get(ticket.id);
      ticketDrafts.delete(ticket.id);
      stream?.close();
      selected = ticket.id;
      workspace.classList.add('active');
      workspace.classList.remove('show-context');
      draw();
      const path = 'tickets/' + selected + '/';
      const title = div('ticket-title');
      let openerId;
      const claim = button('Claim', () => ticket.claimed_by ? handover('unclaim', 'Unassign') :
        act('claim', { ownerVersion: ticket.ownerVersion }, claim));
      const assign = button('Assign', () => handover(ticket.claimed_by ? 'transfer' : 'assign', assign.textContent));
      const retry = button('Retry Discord update', () => act('sync-owner', { ownerVersion: ticket.ownerVersion }, retry));

      function handover(action, name) {
        const { ownerVersion } = ticket;
        const target = staffPicker('New owner', [ticket.id]);
        const mentionOwner = check('Mention new owner in note (eligible staff only)', 'mention');
        const summary = el('textarea', { rows: 4, maxLength: 1900 });
        const save = el('button', { className: 'primary' }, name);
        const node = el('form', { className: 'card' }, el('p', {}, 'Current owner · ' + ownerName(ticket)));
        if (action !== 'unclaim') node.append(target);
        node.append(label('Private handover note (optional)', summary),
          action === 'unclaim' ? '' : mentionOwner,
          div('row actions', button('Cancel', () => editor.close()), save));
        node.onsubmit = async event => {
          event.preventDefault();
          const ownerId = target.chosen()[0]?.id;
          const saved = await act(action, { ownerVersion, ownerId, summary: summary.value.trim(),
            mentions: mentionOwner.querySelector('input').checked ? [ownerId] : undefined }, save);
          if (saved && editor.contains(node)) {
            editor.close();
            if (editor.contains(notice)) document.body.append(notice);
          }
        };
        editor.replaceChildren(div('editor-content', el('h1', { id: 'editor-title' }, name + ' ticket #' + ticket.id), node));
        editor.showModal();
      }
      const close = button('Close', () => {
        const reason = prompt('Close ticket #' + ticket.id + '? Enter a reason (optional).');
        if (reason !== null) act('close', { reason }, close);
      });
      const discord = external('https://discord.com/channels/' + guild.value + '/' + ticket.channelId, 'Open in Discord ↗');
      discord.className = 'discord-link';
      const info = button('Info', () => {
        workspace.classList.toggle('show-context');
        dismiss.focus();
      }, 'context-toggle');
      const dismiss = button('×', () => {
        workspace.classList.remove('show-context');
        info.focus();
      }, 'context-toggle');
      dismiss.ariaLabel = 'Close context';
      const details = div('');
      const level = el('select', {}, ...priorities.map(name => new Option(name, name)));
      level.onchange = async () => {
        if (!await act('metadata', { priority: level.value }, level)) level.value = ticket.priority;
      };
      const tags = div('ticket-tags');
      const entry = el('input', { placeholder: 'New or existing tag', maxLength: 32, required: true, ariaLabel: 'Tag name' });
      entry.setAttribute('list', catalog.id);
      const add = el('button', {}, 'Add');
      const tagForm = el('form', { className: 'tag-form' }, entry, add);
      tagForm.onsubmit = async e => {
        e.preventDefault();
        const tag = entry.value;
        if (await act('metadata', { tag }, add) && entry.value === tag) entry.value = '';
      };
      context.replaceChildren(div('row', el('h2', {}, 'Ticket info'), dismiss), label('Priority', level),
        el('h3', {}, 'Tags'), tags, tagForm, details, can('archive') ? previousCases(ticket.openerId) : '');
      context.scrollTop = 0;
      context.onkeydown = e => { if (e.key === 'Escape') dismiss.click(); };
      updateHeader = t => {
        const changed = JSON.stringify(ticket.unreadMentions) !== JSON.stringify(t.unreadMentions);
        ticket = t;
        if (changed) feed.merge([...feed.items.values()].filter(item => item.kind === 'note'));
        claim.textContent = t.claimed_by ? 'Unassign' : 'Claim';
        assign.textContent = t.claimed_by ? 'Transfer' : 'Assign';
        retry.hidden = !t.ownerSyncPending;
        title.replaceChildren(el('h2', {}, '#' + t.id + ' · ' + t.openerUsername),
          el('span', { className: 'pill' }, t.ticketTypeName));
        if (!level.disabled) level.value = t.priority;
        if (tags.dataset.names !== JSON.stringify(t.tags)) {
          tags.dataset.names = JSON.stringify(t.tags);
          tags.replaceChildren(...t.tags.map(tag => {
            const remove = button(tag + ' ×', () => act('metadata', { tag, remove: true }, remove));
            remove.ariaLabel = 'Remove tag ' + tag;
            return remove;
          }));
        }
        details.replaceChildren(ticketContext(t, openerId));
      };
      updateHeader(ticket);
      const head = div('row ticket-head', button('← Queue', reset, 'queue-back'), title, discord, claim, assign, retry, close, info);
      const timeline = div('timeline');
      const jump = button('Jump to latest ↓', null, 'jump');
      const state = el('small', { className: 'connection' }, 'Connecting…');
      const input = el('textarea', { rows: 2, required: true, maxLength: 1900, placeholder: 'Reply in Discord…', ariaLabel: 'Message' });
      const submit = el('button', { className: 'primary' }, 'Send reply');
      const picker = el('select', { ariaLabel: 'Insert Macro', hidden: true }, new Option('Macros', ''));
      api('macros?ticketId=' + ticket.id).then(rows => {
        for (const row of rows) picker.add(new Option(row.name, row.content));
        picker.hidden = mode !== 0 || !rows.length;
      }).catch(error => notify(error.message, true));
      function grow() {
        input.style.height = 'auto';
        input.style.height = input.scrollHeight + 'px';
      }
      input.oninput = grow;
      picker.onchange = () => {
        const text = picker.value;
        picker.value = '';
        if (!text) return;
        const { selectionStart, selectionEnd } = input;
        if (input.value.length + text.length - (selectionEnd - selectionStart) > 1900)
          return notify('The reply would exceed 1,900 characters.', true);
        input.setRangeText(text, selectionStart, selectionEnd, 'end');
        grow();
        input.focus();
      };
      const drafts = previous?.drafts ?? ['', ''];
      input.value = drafts[0];
      let mode = 0, target = previous?.target;
      const banner = div('reply-banner');
      function showTarget(value) {
        target = value;
        banner.hidden = !!mode || !target;
        banner.replaceChildren();
        const clear = button('×', () => { showTarget(); input.focus(); });
        clear.ariaLabel = 'Cancel reply';
        if (target) banner.append(el('span', {}, 'Replying to @' + target.authorName + ' — “' + target.preview + '”'),
          clear);
      }
      // Drafts saved before staff were picked by name hold a string here.
      const recipients = staffPicker('Mention staff', [ticket.id], { mention: true, max: 5,
        value: Array.isArray(previous?.recipients) ? previous.recipients : [] });
      recipients.hidden = true;
      const toggle = segments(['Reply', 'Staff note'], i => {
        drafts[mode] = input.value;
        mode = i;
        form.classList.toggle('private', !!mode);
        showTarget(target);
        recipients.hidden = !mode;
        picker.hidden = !!mode || picker.length < 2;
        input.value = drafts[i];
        input.placeholder = i ? 'Staff only — not visible in Discord' : 'Reply in Discord…';
        submit.textContent = i ? 'Add note' : 'Send reply';
        grow();
        input.focus();
      });
      const form = el('form', { className: 'composer' }, banner, div('row composer-top', toggle, picker), recipients, input,
        div('row composer-bottom', state, el('small', {}, 'Ctrl+Enter to send'), submit));
      pane.replaceChildren(head, div('feed', timeline, jump), form);
      if (!previous && !workspace.querySelector('.ticket-list').offsetWidth) discord.focus();
      showTarget(target);

      conversation = () => {
        drafts[mode] = input.value;
        return { id: ticket.id, note: mode === 1, drafts, target, recipients: recipients.chosen() };
      };
      if (previous?.note) toggle.children[1].click();
      grow();
      const feed = conversationFeed(timeline, jump, path, item => {
        if (input.readOnly) return;
        if (mode) toggle.children[0].click();
        showTarget({ id: item.id, authorName: item.authorName, preview: item.content.slice(0, 80) || 'Attachment' });
        input.focus();
      }, id => {
        if (!openerId && id) {
          openerId = id;
          updateHeader(ticket);
        }
      }, () => ticket.unreadMentions, (noteId, control) => act('read', { noteId }, control));
      input.onkeydown = e => {
        if (e.isComposing || input.readOnly) return;
        if (e.key === 'Escape' && !mode) {
          showTarget();
          rememberDashboard();
        }
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          if (!e.repeat) form.requestSubmit();
        }
      };
      form.onsubmit = e => {
        e.preventDefault();
        if (input.readOnly || !input.value.trim()) return;
        const payload = { content: input.value.trim() };
        if (mode && recipients.chosen().length) payload.mentions = recipients.chosen().map(person => person.id);
        if (!mode && target) payload.replyToMessageId = target.id;
        act(mode ? 'notes' : 'reply', payload, form);
      };
      function setBusy(control, busy) {
        if (control !== form) {
          control.disabled = busy;
          return;
        }
        input.readOnly = recipients.inert = toggle.inert = banner.inert = picker.disabled = submit.disabled = busy;
      }
      async function act(action, data, control) {
        setBusy(control, true);
        try {
          const result = await api(path + action, 'POST', data);
          if (control === form && source === stream) {
            input.value = '';
            if (mode) recipients.clear();
            if (!mode) showTarget();
            grow();
            rememberDashboard();
            feed.merge([result]);
            feed.latest();
            input.focus();
          }
          if (result.synced === false) notify('Owner saved. Retry the Discord update from the ticket header.', true);
          refresh();
          return true;
        } catch (error) {
          notify(error.message, true);
          if ('ownerVersion' in data) refresh();
        }
        finally { setBusy(control, false); }
      }
      const source = stream = new EventSource('/api/guilds/' + guild.value + '/' + path + 'stream');
      async function loadHistory() {
        // Keep events received while the history request was in flight.
        const before = new Map(feed.items);
        try {
          const history = await api(path + 'messages');
          if (source === stream) feed.merge(history.filter(item =>
            before.get(item.kind + item.id) === feed.items.get(item.kind + item.id)));
        } catch (error) { if (source === stream) notify('History unavailable. ' + error.message, true); }
      }
      source.onopen = () => {
        state.textContent = 'Live';
        state.classList.add('live');
        loadHistory();
      };
      source.onerror = () => {
        state.textContent = source.readyState === 2 ? 'Disconnected' : 'Reconnecting…';
        state.classList.remove('live');
        if (!feed.items.size) loadHistory();
      };
      for (const kind of ['note', 'message', 'note_update', 'message_update']) source.addEventListener(kind, e => {
        if (source !== stream) return;
        feed.merge([{ ...JSON.parse(e.data), kind }], true);
        refresh();
      });
      source.addEventListener('metadata', () => {
        if (source === stream) { refresh(); loadHistory(); }
      });
      source.addEventListener('status', e => {
        if (source !== stream) return;
        if (JSON.parse(e.data).status === 'closed') reset();
        else loadHistory();
        refresh();
      });
    }
  };
}

async function health() {
  if (!$('header').hidden && !document.hidden) {
    const status = $('#health');
    const result = await request('/health').catch(() => null);
    status.classList.toggle('ready', !!result?.botReady);
    status.textContent = result?.botReady ? 'Bot online' : result ? 'Bot offline' : 'Status unknown';
  }
  setTimeout(health, 30000);
}

async function show(index = current, saved, entering = false) {
  if (guild.value && !viewAllowed(views[index])) {
    index = views.findIndex(viewAllowed);
    saved = undefined;
  }
  snapshot = () => saved ?? {};
  editorSnapshot = undefined;
  stopInbox();
  badge.textContent = '';
  editor.close();
  servers.hidden = !!guild.value;
  window.scrollTo(0, 0);
  page.hidden = $('.tabs').hidden = !guild.value;
  $('#icon').replaceChildren(icons.get(guild.value)?.cloneNode(true) ?? 'R');
  current = index;
  const version = ++revision;
  rememberDashboard();
  if (!guild.value) { $('.ticket-nav').hidden = $('.config-nav').hidden = true; return; }
  if (can('work') && index !== 0 && views[index][1] !== overview) watchQueue();
  const [title, render] = views[index];
  const config = [settings, ticketTypes, panel, staffAccess].includes(render);
  const tickets = ![forums, monitors, selfRoles].includes(render);
  $('.ticket-nav').hidden = !tickets;
  $('.config-nav').hidden = !config;
  for (const item of document.querySelectorAll('nav button')) {
    item.hidden = item.dataset.group !== 'tickets' && !viewAllowed(views[item.dataset.view])
      || views[item.dataset.view][1] === setup && setupState?.done !== false;
    const active = item.dataset.group === 'tickets' ? tickets
      : item.dataset.group === 'config' ? config : Number(item.dataset.view) === index;
    if (active) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
  page.replaceChildren(el('h1', {}, title), el('p', {}, 'Loading…'));
  try {
    if (entering && can('configure') && render !== setup) {
      const state = await api('setup');
      if (version !== revision) return;
      if (!state.done) return show(views.findIndex(view => view[1] === setup));
    }
    const [options, state, content] = await Promise.all([
      ...(can('configure') ? [api('resources'), api('setup')] : [null, null]), render()]);
    if (version !== revision) return;
    resources = options;
    setupState = state;
    $('.setup-tab').hidden = !state || state.done;
    page.lastChild.remove();
    snapshot = () => ({});
    content(saved);
    const forms = [...page.querySelectorAll('form.card')].filter(node => !node.closest('.forum-editor'));
    const drafts = forms.map(node => trackForm(node, saved?.forms?.[node.dataset.action]));
    const viewSnapshot = snapshot;
    snapshot = () => ({
      ...viewSnapshot(),
      forms: Object.fromEntries(forms.map((node, i) => [node.dataset.action, drafts[i]()])),
    });
  } catch (error) {
    if (version !== revision) return;
    notify(error.message, true);
    page.replaceChildren(el('p', {}, error.message), button('Retry', () => show(index, saved, entering)));
  }
}

async function start() {
  const { user, guilds, inviteUrl, owner, pending } = await request('/api/me');
  const saved = takeDashboard(user.id, guilds);
  if (sessionStorage.getItem('inviteRelay')) {
    sessionStorage.removeItem('inviteRelay');
    location.replace(inviteUrl);
    return;
  }
  const avatar = user.avatar ? 'avatars/' + user.id + '/' + user.avatar : 'embed/avatars/0';
  const picture = el('img', { alt: '', src: 'https://cdn.discordapp.com/' + avatar + '.png?size=64' });
  picture.onerror = () => picture.replaceWith(el('b', {}, user.username.slice(0, 1).toUpperCase()));
  $('#account').append(picture,
    el('span', {}, '@' + user.username), button('Logout', async () => {
    try {
      await request('/auth/logout', 'POST');
      account = undefined;
      saveDashboard(null);
      location.reload();
    } catch (error) { notify(error.message, true); }
  }));
  $('#invite').href = inviteUrl;
  const adminLink = () => el('a', { className: 'admin-link', href: '/admin' }, 'Admin');
  if (owner) $('#invite').before(adminLink());
  const waiting = pending.length ? el('p', {}, 'Waiting for Relay’s owner to approve: ' + pending.join(', ')) : '';
  $('header').hidden = false;
  health();
  if (!guilds.length) {
    $('.switcher').hidden = true;
    welcome.replaceChildren(el('h1', {}, 'No servers available'), waiting, owner ? adminLink() : '',
      el('p', {}, 'Add Relay to a server you manage, then refresh this page.'),
      el('a', { className: 'primary', href: inviteUrl, target: '_blank', rel: 'noopener' }, 'Add Relay to Discord'));
    return;
  }
  welcome.hidden = true;
  guild.hidden = false;
  guild.add(new Option('All servers', ''));
  const grid = div('grid');
  servers.append(el('h1', {}, 'Select a server'), el('p', {}, 'Choose a Discord server to manage.'), waiting, grid,
    el('a', { className: 'invite', href: inviteUrl, target: '_blank', rel: 'noopener' }, '+ Invite Relay'));
  if (owner) servers.append(' ', adminLink());
  for (const g of guilds) {
    permissions.set(g.id, g.capabilities);
    guild.add(new Option(g.name, g.id));
    const icon = g.icon
      ? el('img', { alt: '', src: 'https://cdn.discordapp.com/icons/' + g.id + '/' + g.icon + '.png?size=64' })
      : el('b', {}, g.name.slice(0, 1));
    const card = button(g.name, () => {
      guild.value = g.id;
      show(0, undefined, true);
    });
    icons.set(g.id, icon);
    card.prepend(icon);
    grid.append(card);
  }
  guild.onchange = () => show(current, undefined, true);
  const ticketNav = el('nav', { className: 'ticket-nav', ariaLabel: 'Tickets', hidden: true });
  const configNav = el('nav', { className: 'config-nav', ariaLabel: 'Configuration', hidden: true });
  $('.subnav').append(ticketNav, configNav);
  function tab(nav, render, label, group) {
    const i = views.findIndex(view => view[1] === render);
    const [title] = views[i];
    const item = button(label ?? title, () => { if (current !== i) show(i); });
    item.dataset.view = i;
    if (group) item.dataset.group = group;
    item.addEventListener('click', () => item.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
    nav.append(item);
    return item;
  }
  tab($('nav'), inbox, 'Tickets', 'tickets').append(badge);
  tab($('nav'), forums);
  tab($('nav'), monitors);
  tab($('nav'), selfRoles);
  tab(ticketNav, setup).classList.add('setup-tab');
  tab(ticketNav, inbox);
  tab(ticketNav, overview);
  tab(ticketNav, transcripts);
  tab(ticketNav, settings, 'Configuration', 'config');
  tab(configNav, settings, 'Routing & macros');
  tab(configNav, ticketTypes, 'Ticket types & forms');
  tab(configNav, panel, 'Panels');
  tab(configNav, staffAccess);
  account = user.id;
  guild.value = saved?.guild ?? '';
  show(Math.max(0, views.findIndex(([title]) => title === saved?.view)), saved);
}

function busy(value) {
  $('header').inert = $('main').inert = editor.inert = value;
  editor.oncancel = value ? event => event.preventDefault() : null;
}

function form(action, save, ...extras) {
  const submit = el('button', { className: 'primary' }, action);
  const node = el('form', { className: 'card' }, div('actions', ...extras, submit));
  node.dataset.action = action;
  node.onsubmit = async event => {
    event.preventDefault();
    const data = new FormData(node);
    busy(true);
    submit.disabled = true;
    submit.textContent = 'Working…';
    try {
      const message = await save(Object.fromEntries(data), data);
      editor.close();
      notify(message);
      if (node.dataset.publish) {
        node.reset();
        rememberDashboard();
      }
      else if (node.dataset.keepDrafts) {
        const saved = snapshot();
        delete saved.forms[node.dataset.action];
        show(current, saved);
      } else show();
    } catch (error) {
      notify(error.message, true);
    } finally {
      busy(false);
      submit.disabled = false;
      submit.textContent = action;
    }
  };
  return node;
}

function removeButton(title, path, text = 'Remove') {
  return button(text, async () => {
    if (!confirm(title)) return;
    busy(true);
    try {
      await api(path, 'DELETE');
      editor.close();
      notify('Removed.');
      show();
    } catch (error) { notify(error.message, true); }
    finally { busy(false); }
  }, 'danger');
}

const channel = value => select('Text channel', 'channel_id', resources.channels, value);
const staff = (value, empty, title) => select(title, 'staff_role_id', resources.staffRoles, value, empty);

function editMacro(macro = {}, saved) {
  const name = field('Name', 'name', macro.name, 32, true);
  name.firstElementChild.pattern = '[a-z0-9_\\-]{1,32}';
  name.firstElementChild.title = 'Lowercase letters, digits, underscores and hyphens';
  const content = field('Reply', 'content', macro.content, 1900, true);
  const input = content.firstElementChild;
  const chips = ['{user}', '{ticket_id}', '{channel}', '{staff}'].map(token => button(token, () => {
    input.setRangeText(token, input.selectionStart, input.selectionEnd, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
  }));
  const node = form('Save macro', async values => {
    if (macro.id) await api('macros/' + macro.id, 'PUT', values);
    else await api('macros', 'POST', values);
    return 'Macro saved.';
  }, button('Cancel', () => editor.close()));
  const reply = div('sample-text');
  const example = { user: '@Alex', ticket_id: '#42', channel: '#ticket-help-alex', staff: '@Morgan' };
  node.prepend(name, content, div('row variables', ...chips), sample('Reply preview · sample ticket', reply));
  node.oninput = () => {
    reply.textContent = input.value.replace(/\{(user|ticket_id|channel|staff)\}/g, (_, key) => example[key])
      || 'Type a reply to preview it here.';
  };
  node.oninput();
  const title = el('h1', { id: 'editor-title' }, macro.id ? 'Edit macro' : 'New macro');
  editor.replaceChildren(resizeEdge(editor), div('editor-content', title, node));
  const draft = trackForm(node, saved?.fields);
  editorSnapshot = () => ({ id: macro.id, fields: draft() });
  editor.showModal();
  name.firstElementChild.focus();
}

const timers = [
  ['sla_alert_minutes', 'First-response alert (minutes)'],
  ['inactivity_warn_hours', 'Inactivity warning (hours)'],
  ['inactivity_close_hours', 'Auto-close (hours)'],
];

async function setup() {
  return () => {
    const { missing, steps } = setupState;
    const go = (text, render) => button(text, () => show(views.findIndex(view => view[1] === render)));
    const invite = new URL($('#invite').href);
    invite.searchParams.set('guild_id', guild.value);
    const rows = [
      [steps.permissions && steps.category, 'Give Relay the permissions it needs',
        missing.length ? 'Relay is missing: ' + missing.join(', ') + '. Approve them in Discord, then check again.'
          : steps.category ? 'Relay has everything it needs for tickets.'
          : 'Relay can’t see or manage your ticket category. In Discord, open the category’s permissions, add Relay’s role and allow View Channel and Manage Channels.',
        ...(missing.length ? [el('a', { href: invite, target: '_blank', rel: 'noopener noreferrer' }, 'Fix in Discord ↗')] : []),
        button('Check again', () => show())],
      [steps.routing, 'Choose where tickets go', 'Pick a category for new tickets, the role that answers them and a private log channel.',
        go('Open routing', settings)],
      [steps.types, 'Add a ticket type', 'Each type is a button members can press, such as “Ban appeal”.', go('Open ticket types', ticketTypes)],
      [steps.panel, 'Post the ticket panel', 'This is the message with the buttons. Members can’t open tickets until it’s posted.', go('Open panels', panel)],
    ];
    const next = rows.find(([done]) => !done);
    if (next) next[3].classList.add('primary');
    page.append(el('p', {}, next ? 'Do these once and members can start opening tickets. This page goes away when you’re done.'
      : 'All done. Members can open tickets from your panel.'),
      el('ol', { className: 'setup' }, ...rows.map(([done, title, text, ...actions]) => el('li', { className: done ? 'done' : '' },
        div('', el('h2', {}, title), el('p', {}, done ? 'Done' : text)), done ? '' : div('row', ...actions)))),
      next ? '' : go('Go to the inbox', inbox));
  };
}

async function staffAccess() {
  const grants = await api('access');
  return () => page.append(el('p', {}, 'Let your support team answer tickets here without giving them Manage Server.'), accessForm(grants));
}

function accessForm(grants) {
  const role = staff('', undefined, 'Staff role');
  const choices = { work: 'Inbox and ticket actions', archive: 'Archive and private history',
    reporting: 'Overview and reports', deleted: 'Include confirmed deleted channels in Archive or reports' };
  const node = form('Save access', async values => {
    await api('access/' + values.staff_role_id, 'PUT',
      Object.fromEntries(Object.keys(choices).map(key => [key, !!values[key]])));
    return 'Dashboard access saved.';
  });
  const list = div('macros');
  for (const grant of grants) {
    const name = resources.staffRoles.find(item => item.id === grant.role_id)?.name ?? grant.role_id;
    list.append(div('row', el('strong', {}, '@' + name),
      el('small', {}, Object.keys(choices).filter(key => grant[key]).join(', ')),
      removeButton('Revoke dashboard access for @' + name + '?', 'access/' + grant.role_id, 'Revoke')));
  }
  node.classList.add('access');
  node.prepend(el('small', {}, 'Each role applies only to its own tickets. Staff need channel visibility and message history. Configuration stays with server managers.'),
    grants.length ? list : el('p', {}, 'No roles have dashboard access.'), role,
    ...Object.entries(choices).map(([key, title]) => check(title, key, false)));
  role.firstElementChild.addEventListener('change', () => {
    const grant = grants.find(item => item.role_id === role.firstElementChild.value);
    for (const key of Object.keys(choices)) node.elements.namedItem(key).checked = !!grant?.[key];
  });
  return node;
}

async function settings() {
  const [data, macros] = await Promise.all([api('settings'), api('macros')]);
  return saved => {
    const node = form('Save changes', async values => {
      await api('settings', 'PUT', {
        ticket_category_id: values.ticket_category_id || null,
        ticket_log_channel_id: values.ticket_log_channel_id || null,
        staff_role_id: values.staff_role_id || null,
        dm_transcript_to_opener: !!values.dm,
        ...Object.fromEntries(timers.map(([key]) => [key, Number(values[key])])),
      });
      return 'Ticket settings saved.';
    });
    const ready = resources.categories.some(c => c.id === data.ticket_category_id)
      && resources.staffRoles.some(r => r.id === data.staff_role_id)
      && resources.logChannels.some(c => c.id === data.ticket_log_channel_id);
    function setting(wrapper, hint) {
      const [title, ...controls] = wrapper.childNodes;
      wrapper.className = 'setting';
      wrapper.replaceChildren(div('', title, el('small', {}, hint)), div('', ...controls));
      return wrapper;
    }
    node.classList.add('settings');
    node.prepend(el('h2', {}, 'Default routing'),
      setting(select('Ticket category', 'ticket_category_id', resources.categories, data.ticket_category_id, 'None'),
        'Where Relay creates new ticket channels.'),
      setting(staff(data.staff_role_id, 'None', 'Staff role'), 'Who can view and manage tickets.'),
      el('h2', {}, 'Closed tickets'),
      setting(select('Ticket log channel', 'ticket_log_channel_id', resources.logChannels, data.ticket_log_channel_id, 'None'),
        'Use a private text channel hidden from @everyone and separate from tickets.'),
      el('label', { className: 'setting' }, div('', 'DM transcript to opener',
        el('small', {}, 'Send a private copy when a ticket closes.')),
        check('', 'dm', data.dm_transcript_to_opener).firstChild));
    node.querySelector('.actions').before(el('h2', {}, 'Timers'),
      el('small', {}, 'Set a timer to 0 to disable it.'),
      ...timers.map(([name, title]) => {
        const row = label(title, el('input', { name, type: 'number', min: 0, required: true, value: data[name] }));
        row.className = 'timer';
        return row;
      }));
    const snapshot = () => JSON.stringify([...new FormData(node)]);
    const initial = snapshot();
    const save = node.querySelector('.primary');
    const state = el('small');
    save.before(state);
    node.oninput = node.onchange = () => {
      save.disabled = snapshot() === initial;
      state.textContent = save.disabled ? '' : 'Unsaved changes';
    };
    node.onchange();
    page.append(el('p', {}, 'Set the defaults for new tickets and choose where transcripts go.'));
    if (!ready) page.append(el('p', { className: 'late' }, 'Setup is not finished. Choose a ticket category, staff role and log channel.'));
    if (!resources.categories.length) page.append(el('p', {}, 'Create a category in Discord before routing new tickets.'));
    const add = button('New macro', () => editMacro());
    add.disabled = macros.length >= 50;
    const manager = div('card macros', div('row', el('h2', {}, 'Macros'), add),
      el('small', {}, macros.length + '/50 saved replies · Use /r in a ticket or insert a reply in Inbox.'));
    for (const m of macros) manager.append(div('row', el('code', {}, m.name),
      button('Edit', () => editMacro(m)), removeButton('Delete ' + m.name + '?', 'macros/' + m.id, 'Delete')));
    page.append(div('routing', node, manager));
    if (saved?.editor) {
      const item = saved.editor.id ? macros.find(row => row.id === saved.editor.id) : {};
      if (item) editMacro(item, saved.editor);
    }
  };
}

let ticketShortcodes;

function emojiField(title, name, value) {
  const emoji = field(title, name, value, 100);
  const input = emoji.firstElementChild;
  input.placeholder = '🔥 or :fire:';
  input.oninput = () => {
    const key = input.value.trim().toLowerCase();
    if (Object.hasOwn(ticketShortcodes, key)) input.value = ticketShortcodes[key];
  };
  return emoji;
}
async function ticketTypes() {
  const types = await api('ticket-types');
  ticketShortcodes ??= await api('ticket-shortcodes');
  return saved => {
    const list = div('types');
    for (const type of types) {
      const n = type.form_questions.length;
      list.append(div('row type', div('', el('h2', {}, [type.emoji, type.name].filter(Boolean).join(' ')),
        el('small', {}, ['#ticket-' + type.slug + '-user',
          type.category_id && (resources.categories.find(c => c.id === type.category_id)?.name ?? 'Category override'),
          type.staff_role_id && '@' + (resources.staffRoles.find(r => r.id === type.staff_role_id)?.name ?? type.staff_role_id),
          n + (n === 1 ? ' question' : ' questions')].filter(Boolean).join(' · '))),
        button('Edit', () => editType(type)),
        removeButton('Remove this ticket type? Existing panel buttons for it will stop working.', 'ticket-types/' + type.id, 'Delete')));
    }
    if (!types.length) list.append(el('p', {}, 'No ticket types yet. Add one so members can open tickets.'));
    const heading = div('heading', div('', page.firstChild,
      el('p', {}, 'Customize routing, welcome messages, and intake forms.')),
      button('+ New ticket type', () => editType(), 'primary'));
    page.append(heading, list);
    if (saved?.editor) {
      const item = saved.editor.id ? types.find(row => row.id === saved.editor.id) : {};
      if (item) editType(item, saved.editor);
    }
  };
}

function resizeEdge(drawer) {
  const edge = el('div', { className: 'resize-edge', tabIndex: 0, role: 'separator',
    ariaLabel: 'Editor width', ariaOrientation: 'vertical', title: 'Drag or use arrow keys to resize' });
  const min = 420;
  function resize(width) {
    drawer.style.width = Math.max(min, Math.min(window.innerWidth, width)) + 'px';
  }
  function updateRange() {
    edge.ariaValueMin = String(Math.min(min, window.innerWidth));
    edge.ariaValueMax = String(window.innerWidth);
    edge.ariaValueNow = String(drawer.offsetWidth);
  }
  const observer = new ResizeObserver(updateRange);
  observer.observe(drawer);
  window.addEventListener('resize', updateRange);
  drawer.addEventListener('close', () => {
    observer.disconnect();
    window.removeEventListener('resize', updateRange);
  }, { once: true });
  edge.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) return;
    const start = event.clientX + drawer.offsetWidth;
    edge.setPointerCapture(event.pointerId);
    edge.onpointermove = move => {
      if (move.pointerId === event.pointerId) resize(start - move.clientX);
    };
  };
  edge.onlostpointercapture = () => { edge.onpointermove = null; };
  edge.onkeydown = event => {
    const widths = { ArrowLeft: drawer.offsetWidth + 20, ArrowRight: drawer.offsetWidth - 20,
      Home: min, End: window.innerWidth };
    if (!Object.hasOwn(widths, event.key)) return;
    event.preventDefault();
    resize(widths[event.key]);
  };
  return edge;
}

function changedRows(original, rows) {
  return JSON.stringify(original) === JSON.stringify(rows) ? undefined : rows;
}

function editType(type = {}, saved) {
  const questions = div('stack');
  let nextQuestion = 0;
  function updateOrder() {
    add.disabled = questions.childElementCount >= 5;
    [...questions.children].forEach((group, i) => {
      group.querySelector('legend').textContent = 'Question ' + (i + 1);
      group.querySelector('.up').disabled = !group.previousElementSibling;
      group.querySelector('.down').disabled = !group.nextElementSibling;
    });
  }
  const add = button('Add question', () => addQuestion({}));
  function addQuestion(q) {
    if (questions.childElementCount >= 5) return;
    const group = el('fieldset', { className: 'stack' },
      el('legend'), div('row',
        button('Move up', () => {
          group.previousElementSibling?.before(group);
          updateOrder();
        }, 'up'),
        button('Move down', () => {
          group.nextElementSibling?.after(group);
          updateOrder();
        }, 'down')),
      div('grid', field('Label', 'label', q.label, 45, true), field('Placeholder', 'placeholder', q.placeholder, 100)),
      toggle('Answer length', 'style-' + nextQuestion++, [['short', 'Short'], ['paragraph', 'Paragraph']], q.style ?? 'short'),
      div('row', check('Required', 'mandatory', q.required ?? true), button('Remove question', () => {
        group.remove();
        updateOrder();
      })));
    questions.append(group);
    updateOrder();
  }
  questions.dataset.rows = '';
  const originalQuestions = type.form_questions ?? [];
  (saved?.questions ?? originalQuestions).slice(0, 5).forEach(addQuestion);
  const path = type.id ? 'ticket-types/' + type.id : 'ticket-types';
  const actions = [button('Cancel', () => editor.close())];
  if (type.id) actions.unshift(removeButton('Remove this ticket type? Existing panel buttons for it will stop working.', path));
  const readQuestions = () => [...questions.children].map(group => ({
    label: group.elements.namedItem('label').value,
    placeholder: group.elements.namedItem('placeholder').value,
    style: group.querySelector('input[type=radio]:checked').value,
    required: group.elements.namedItem('mandatory').checked,
  }));
  const node = form('Save ticket type', async values => {
    const form_questions = readQuestions();
    await api(path, type.id ? 'PUT' : 'POST', {
      name: values.name, slug: values.slug, emoji: values.emoji, description: values.description,
      category_id: values.category_id, staff_role_id: values.staff_role_id,
      button_style: values.button_style, welcome_message: values.welcome_message,
      sort_order: Number(values.sort_order), allow_opener_close: !!values.close, form_questions,
    });
    return 'Ticket type saved.';
  }, ...actions);
  const slug = el('input', { name: 'slug', required: true, maxLength: 80, value: type.slug ?? '',
    pattern: '[a-z0-9_\\-]+', title: 'Use lowercase letters, digits, underscores, or hyphens.' });
  const name = field('Name', 'name', type.name, 100, true);
  let custom = saved?.custom ?? !!type.id;
  slug.oninput = () => { custom = !!slug.value; };
  name.oninput = event => {
    if (!custom) slug.value = event.target.value.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9_-]/g, '').slice(0, 80);
  };
  const emoji = emojiField('Emoji', 'emoji', type.emoji);
  const preview = div('mini');
  const welcomeEmbed = div('embed');
  node.prepend(preview, el('h2', {}, '1. Identity & Button'), div('grid', name, label('Channel slug', slug)),
    div('grid triple', emoji,
      select('Button style', 'button_style', ['Primary', 'Secondary', 'Success', 'Danger'], type.button_style ?? 'Primary'),
      label('Sort order', el('input', { name: 'sort_order', type: 'number', value: type.sort_order ?? 0 }))),
    field('Description', 'description', type.description, 4096),
    el('h2', {}, '2. Discord Routing'),
    div('grid', select('Category Override', 'category_id', resources.categories, type.category_id, 'Use Default Category'),
      staff(type.staff_role_id, 'Use Default Staff Role', 'Staff Role Override')),
    field('Welcome message', 'welcome_message', type.welcome_message, 4096),
    sample('Welcome preview · sample ticket', welcomeEmbed,
      div('row', discordButton({ name: 'Claim' }), discordButton({ name: 'Close', button_style: 'Danger' }))),
    check('Allow the opener to close the ticket', 'close', type.allow_opener_close ?? true),
    el('h2', {}, '3. Pre-Ticket Intake Form (0–5 questions)'), questions, add);
  node.oninput = () => {
    const values = Object.fromEntries(new FormData(node));
    const staffRole = node.elements.namedItem('staff_role_id');
    welcomeEmbed.replaceChildren(el('strong', {}, '#42 · ' + (values.name || 'Ticket')),
      'Welcome, @Alex · Staff ' + (staffRole.value ? staffRole.selectedOptions[0].text : '@Staff'),
      '\n\n' + (values.welcome_message.trim() || 'Share the details of your request here.'));
    preview.replaceChildren(discordButton(values), el('code', {}, '#ticket-' + (slug.value || 'slug') + '-player'));
  };
  node.oninput();
  const title = el('h1', { id: 'editor-title' }, type.id ? 'Edit ticket type' : 'New ticket type');
  editor.replaceChildren(resizeEdge(editor), div('editor-content', title, node));
  const draft = trackForm(node, saved?.fields);
  editorSnapshot = () => ({
    id: type.id, questions: changedRows(originalQuestions, readQuestions()), custom, fields: draft(),
  });
  editor.showModal();
  name.firstElementChild.focus();
}

async function panel() {
  const types = await api('ticket-types');
  return () => publishForm(types, false);
}

function toggle(title, name, choices, value) {
  const group = el('fieldset', { className: 'toggle' }, el('legend', {}, title));
  for (const [id, text] of choices) {
    group.append(el('label', {}, el('input', { type: 'radio', name, value: id, defaultChecked: value === id }), text));
  }
  return group;
}

function sample(title, ...children) {
  return div('sample message', el('small', {}, title), ...children);
}

function discordButton(item) {
  return el('span', { className: 'discord ' + (item.button_style ?? 'Secondary') },
    [item.emoji, item.name.slice(0, 80) || 'Ticket'].filter(Boolean).join(' '));
}

function withPreview(node, render) {
  const message = div('message');
  const update = () => render(message, new FormData(node));
  node.oninput = update;
  node.onreset = () => queueMicrotask(update);
  update();
  return div('split', node, div('preview', el('small', {}, 'Discord preview'),
    div('author', 'Relay', el('b', {}, 'APP')), message));
}

function panelAppearance(selfRoles) {
  const imageField = (title, name) => label(title, el('input', {
    name, type: 'url', maxLength: 2048, placeholder: 'https://…', pattern: 'https://.+',
  }));
  return el('fieldset', { className: 'stack' }, el('legend', {}, 'Appearance'),
    div('role-fields', label('Accent color', el('input', { type: 'color', name: 'color', defaultValue: selfRoles ? '#f4b942' : '#111114' })),
      ...(selfRoles ? [select('Buttons per row', 'buttons_per_row', ['5', '4', '3', '2', '1'], '5')] : [])),
    imageField('Thumbnail URL', 'thumbnail'), imageField('Banner URL', 'image'),
    label('Footer', el('input', { name: 'footer', maxLength: 2048 })));
}

function roleChoice(item) {
  const choice = check(el('code', {}, '@' + item.name), 'choice', false, item.id);
  const control = choice.firstElementChild;
  const settings = div('stack role-options',
    label('Button label', el('input', { name: 'label_' + item.id, placeholder: item.name, maxLength: 80 })),
    div('role-fields', label('Emoji', el('input', { name: 'emoji_' + item.id, maxLength: 100, placeholder: '🔥 or :fire:' })),
      select('Button color', 'style_' + item.id, [
        { id: 'Secondary', name: 'Gray' }, { id: 'Primary', name: 'Blurple' },
        { id: 'Success', name: 'Green' }, { id: 'Danger', name: 'Red' },
      ], 'Secondary')));
  settings.hidden = true;
  control.onchange = () => { settings.hidden = !control.checked; };
  return div('stack', choice, settings);
}

function roleButtonOptions(data, id) {
  const emoji = data.get('emoji_' + id).trim();
  return { label: data.get('label_' + id).trim(), style: data.get('style_' + id),
    emoji: Object.hasOwn(ticketShortcodes, emoji.toLowerCase()) ? ticketShortcodes[emoji.toLowerCase()] : emoji };
}

function previewPanelEmbed(embed, data) {
  embed.style.borderLeftColor = data.get('color');
  for (const name of ['thumbnail', 'image']) {
    const src = data.get(name);
    if (!src.startsWith('https://') || !URL.canParse(src)) continue;
    const img = el('img', { className: name, alt: name, referrerPolicy: 'no-referrer', src });
    if (name === 'thumbnail') embed.prepend(img);
    else embed.append(img);
  }
  if (data.get('footer')) embed.append(el('small', {}, data.get('footer')));
}

function publishForm(items, selfRoles) {
  if (!resources.channels.length) {
    page.append(div('card blank', 'Create a text channel in Discord to publish a panel.'));
    return;
  }
  const limit = selfRoles ? 5 : 25;
  const title = selfRoles ? 'Roles' : 'Ticket types';
  if (!items.length) {
    page.append(div('card blank', selfRoles ? 'No assignable roles are available.' : 'Create a ticket type before publishing a panel.'));
    return;
  }
  const node = form(selfRoles ? 'Publish Self-Role Panel' : 'Publish panel', async (values, data) => {
    const ids = data.getAll('choice');
    if (!ids.length || ids.length > limit) throw new Error('Choose between 1 and ' + limit + ' options.');
    await api(selfRoles ? 'roles/publish' : 'panels/publish', 'POST', {
      channel_id: values.channel_id, title: values.title, description: values.description,
      color: values.color, footer: values.footer, thumbnail: values.thumbnail, image: values.image,
      ...(selfRoles ? { role_ids: ids, buttons_per_row: Number(values.buttons_per_row),
        buttons: Object.fromEntries(ids.map(id => [id, roleButtonOptions(data, id)])) } : { type_ids: ids.map(Number), layout: values.layout }),
    });
    return 'Panel published to Discord.';
  });
  node.dataset.publish = 'true';
  const destination = div('stack', channel());
  if (!selfRoles) destination.append(toggle('Layout', 'layout', [['buttons', 'Buttons'], ['select', 'Dropdown Select']], 'buttons'));
  node.prepend(destination, field('Panel Title', 'title', '', 256, true),
    field('Panel Description', 'description', '', 4096, !selfRoles),
    panelAppearance(selfRoles),
    el('fieldset', { className: 'stack' }, el('legend', {}, title + ' · up to ' + limit),
      ...items.map(item => selfRoles ? roleChoice(item) : check(item.name, 'choice', false, item.id))));
  page.append(el('p', {}, selfRoles ? 'Post buttons that let members add or remove roles. Requires Manage Roles.'
    : 'Post a message where members can open a ticket.'), withPreview(node, (message, data) => {
    const selected = data.getAll('choice');
    const choices = items.filter(item => selected.includes(String(item.id)));
    message.replaceChildren(div('embed', el('strong', {}, data.get('title') || 'Panel title'),
      div('', data.get('description') || (selfRoles ? 'Select a role to add or remove it.' : 'Panel description'))));
    previewPanelEmbed(message.firstElementChild, data);
    message.classList.add('panel-preview');
    if (selfRoles) {
      for (const choice of node.querySelectorAll('[name=choice]')) {
        choice.onchange();
        choice.disabled = !choice.checked && selected.length >= limit;
      }
    }
    if (data.get('layout') === 'select') {
      const menu = el('select', { ariaLabel: 'Ticket type preview' }, new Option('Choose a ticket type', ''));
      for (const item of choices) menu.add(new Option([item.emoji, item.name].filter(Boolean).join(' '), item.id));
      message.append(menu);
    } else {
      const width = Number(data.get('buttons_per_row')) || 5;
      const buttons = choices.map(item => {
        if (!selfRoles) return discordButton(item);
        const { label, emoji, style } = roleButtonOptions(data, item.id);
        return discordButton({ name: label || item.name, emoji, button_style: style });
      });
      for (let i = 0; i < buttons.length; i += width) message.append(div('row', ...buttons.slice(i, i + width)));
    }
  }));
}

async function overview() {
  return saved => {
    const time = seconds => seconds == null ? '—' : seconds < 60 ? Math.round(seconds) + 's'
      : seconds < 3600 ? Math.round(seconds / 60) + 'm' : (seconds / 3600).toFixed(1) + 'h';
    const live = div('live-queues');
    const report = div('report');
    const range = el('select', { ariaLabel: 'Reporting period' },
      ...[7, 30, 90].map(days => new Option('Last ' + days + ' days', days)));
    range.value = saved?.days || '30';
    snapshot = () => ({ days: range.value });
    page.append(div('row overview-heading', el('h2', {}, 'Live queues'), el('small', {}, 'Updates every 15s')),
      live, div('row overview-heading', el('h2', {}, 'Activity'), range), report);

    async function drill(filters) {
      await show(0, filters);
      page.querySelector('.ticket-list input')?.focus();
    }
    function renderLive({ counts, workload, longestWaitMs }) {
      badge.textContent = counts.all;
      const link = (key, title, value, filters) => {
        const node = button('', () => drill(filters), 'card');
        node.disabled = !can('work');
        node.dataset.queue = key;
        node.append(el('small', {}, title), el('strong', {}, value));
        return node;
      };
      const focused = live.contains(document.activeElement) && document.activeElement.dataset.queue;
      const owners = workload.map(row => {
        const node = button(row.username, () => drill({ owner: row.userId }));
        node.disabled = !can('work');
        node.dataset.queue = row.userId;
        node.append(el('code', {}, row.count));
        return node;
      });
      live.replaceChildren(div('metrics', link('all', 'Open backlog', counts.all, {}),
        link('unassigned', 'Unassigned', counts.unassigned, { owner: 'unassigned' }),
        link('overdue', 'Overdue', counts.overdue, { response: 'overdue' }),
        link('wait', 'Longest wait', time(longestWaitMs == null ? null : longestWaitMs / 1000),
          { response: 'staff', choices: { sort: 'wait' } })),
        div('row workload', el('strong', {}, 'Open by owner'), ...owners,
          owners.length ? '' : el('small', {}, 'No assigned tickets.')));
      if (focused) (live.querySelector('[data-queue="' + CSS.escape(focused) + '"]') ?? live.querySelector('button'))
        .focus({ preventScroll: true });
    }

    function renderReport(stats) {
      const metric = (title, value, detail) => div('card', el('small', {}, title), el('strong', {}, value),
        el('small', {}, detail));
      const headings = ['Staff', 'First replies', 'Avg first reply', 'Manual closes'];
      const rows = stats.staffLeaderboard.filter(row => row.firstReplies || row.closedCount).map(row =>
        el('tr', {}, ...[row.username, row.firstReplies, time(row.avgResponseSeconds) + ' (n=' + row.responseSamples + ')',
          row.closedCount].map((value, i) => {
          const cell = el('td', {}, value);
          cell.dataset.label = headings[i];
          return cell;
        })));
      const { staff, opener, automated, unknown } = stats.closures;
      report.replaceChildren(div('metrics',
        metric('Opened', stats.openedInWindow, 'Closed · ' + stats.closedInWindow),
        metric('Avg first reply', time(stats.avgFirstResponseSeconds), stats.responseSamples + ' measured'),
        metric('Avg resolution', time(stats.avgResolutionSeconds), stats.resolutionSamples + ' measured'),
        metric('SLA misses', stats.slaBreachCount, stats.slaSamples + ' assessed')),
        div('card performance', el('h2', {}, 'Staff activity'),
          el('p', {}, 'First replies and SLA misses use the opening date. Closures and resolution times use the closing date.'),
          div('closure-totals', 'Closures · ' + staff + ' by staff · ' + opener + ' by openers · ' +
            automated + ' automated · ' + unknown + ' unknown'),
          rows.length ? el('table', {}, el('thead', {}, el('tr', {}, ...headings.map(h => el('th', {}, h)))),
            el('tbody', {}, ...rows)) : el('small', {}, 'No staff activity in this period.'),
          el('p', {}, 'Unknown first responder · ' + stats.unknownResponders + '  /  Unknown SLA target · ' + stats.unknownTargets)));
    }

    let sequence = 0, timer;
    async function refresh(full) {
      clearTimeout(timer);
      const id = ++sequence;
      if (full) report.replaceChildren('Loading activity…');
      try {
        const stats = await api(full ? 'analytics?days=' + range.value : 'analytics?live=1');
        if (sequence !== id || !live.isConnected) return;
        renderLive(stats);
        if (full) renderReport(stats);
      } catch (error) {
        if (sequence !== id || !live.isConnected) return;
        live.replaceChildren(error.message, button('Retry', () => refresh(true)));
        sequence++;
        if (full) report.replaceChildren('Activity unavailable.');
        return;
      } finally {
        if (sequence === id && live.isConnected) timer = setTimeout(() => refresh(false), 15000);
      }
    }
    live.append('Loading queues…');
    range.onchange = () => refresh(true);
    stopInbox = () => { sequence++; clearTimeout(timer); };
    refresh(true);
  };
}

function caseCard(ticket) {
  const date = seconds => seconds == null ? 'Unknown date' : new Date(seconds * 1000).toLocaleString();
  const notes = div('case-notes');
  const history = el('details', {}, el('summary', {}, 'Private notes and handovers'), notes);
  history.ontoggle = async () => {
    if (!history.open || notes.hasChildNodes()) return;
    notes.append('Loading…');
    try {
      const items = await api('tickets/closed/' + ticket.id + '/history');
      notes.replaceChildren(...items.map(item => div('case-entry',
        el('small', {}, item.author + ' · ' + item.created_at + ' UTC'), div('', item.content))));
      if (!items.length) notes.append('No private history.');
    } catch (error) {
      notes.replaceChildren(error.message, button('Retry', () => {
        notes.replaceChildren();
        history.ontoggle();
      }));
    }
  };
  return el('article', { className: 'case-card' },
    el('strong', {}, '#' + ticket.id + ' · ' + (ticket.type_name || 'Deleted or unspecified type')),
    el('small', {}, 'Opened ' + date(ticket.created_at) + ' by ' + ticket.opener_name),
    el('small', {}, 'Owner · ' + (ticket.owner_name || 'Unassigned')),
    div('', 'Closed ' + date(ticket.closed_at) + ' by ' + (ticket.closer_name || 'unknown user')),
    div('', 'Reason · ' + (ticket.close_reason || 'No reason recorded')),
    ...(ticket.snippet ? [div('case-snippet', ticket.snippet.replaceAll('&lt;', '<').replaceAll('&gt;', '>')
      .replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&'))] : []),
    ticket.url ? el('a', { className: 'link', href: ticket.url, target: '_blank', rel: 'noopener' }, 'Open transcript ↗')
      : el('small', {}, ticket.unavailable), history);
}

function caseList() {
  const list = div('case-list');
  const status = el('span', { role: 'status', tabIndex: -1 });
  const previous = button('Previous', () => load(filters, currentPage - 1, true));
  const next = button('Next', () => load(filters, currentPage + 1, true));
  const nav = div('row case-pages', previous, next);
  let filters, currentPage, version = 0;
  async function load(query, number = 1, focus = false) {
    const requestId = ++version;
    filters = query;
    currentPage = number;
    nav.hidden = true;
    list.replaceChildren();
    status.textContent = 'Loading cases…';
    if (focus) status.focus();
    try {
      const result = await api('tickets/closed?' + new URLSearchParams({ ...query, page: number }));
      if (requestId !== version) return;
      status.textContent = result.tickets.length ? 'Page ' + number : 'No closed tickets found.';
      if (result.coverage) {
        const { indexed, pending, skipped } = result.coverage;
        status.append(el('small', {}, ' · Transcript search · ' + indexed + ' indexed · ' + pending + ' pending · ' + skipped + ' skipped'));
      }
      list.replaceChildren(...result.tickets.map(caseCard));
      previous.disabled = number === 1;
      next.disabled = !result.hasNext;
      nav.hidden = previous.disabled && next.disabled;
    } catch (error) {
      if (requestId !== version) return;
      status.replaceChildren(error.message, button('Retry', () => load(query, number, true)));
    }
  }
  return { node: div('case-results', status, list, nav), load, state: () => ({ filters, number: currentPage }) };
}

function previousCases(opener) {
  const cases = caseList();
  const section = el('details', { className: 'previous-cases' }, el('summary', {}, 'Previous cases'), cases.node);
  section.ontoggle = () => {
    if (!section.open) return;
    section.ontoggle = null;
    cases.load({ opener });
  };
  return section;
}

async function transcripts() {
  const types = can('configure') ? await api('ticket-types') : null;
  return saved => {
    const cases = caseList();
    const filters = saved?.filters ?? { search: saved?.search || '', type: saved?.type || '' };
    const input = (title, name, type = 'text') => label(title, el('input', { type, name, value: filters[name] || '' }));
    const summary = el('summary'), more = el('details', { className: 'queue-more' });
    const form = el('form', { className: 'archive-filters' },
      label('Search closed tickets', el('input', { type: 'search', name: 'query', maxLength: 200,
        value: filters.phrase || filters.search || '', placeholder: 'Words from the chat, a ticket number or a user ID' })),
      div('row', el('button', { className: 'primary' }, 'Search'), button('Clear', () => {
        for (const control of form.elements) if (control.name) control.value = '';
        form.requestSubmit();
      })), more);
    more.append(summary, div('archive-more', input('Closed from (UTC)', 'from', 'date'), input('Through (UTC)', 'to', 'date'),
      !types ? input('Ticket type ID', 'type') : select('Ticket type', 'type', [...types, { id: 'missing', name: 'Deleted or unspecified' }], filters.type, 'All types'),
      input('Owner ID', 'owner'), input('Closer ID', 'closer'), input('Exact tag', 'tag')));
    function count({ phrase, search, ...rest }) {
      const active = Object.values(rest).filter(Boolean).length;
      summary.textContent = active ? 'More filters (' + active + ')' : 'More filters';
      return active;
    }
    more.open = count(filters) > 0;
    form.onsubmit = event => {
      event.preventDefault();
      const { query, ...rest } = Object.fromEntries(new FormData(form));
      const id = query.trim().match(/^#?(\d{1,20})$/)?.[1];
      count(rest);
      cases.load({ ...rest, phrase: id ? '' : query, search: id ?? '' });
    };
    snapshot = cases.state;
    page.append(form, cases.node);
    cases.load(filters, saved?.number);
  };
}

async function monitors() {
  const rows = await api('monitors');
  return () => {
    const list = div('monitors', el('h2', {}, 'Running now'));
    if (!rows.length) list.append(el('small', {}, 'No monitors yet.'));
    for (const row of rows) {
      const uptime = row.uptime_24h == null ? '—' : row.uptime_24h.toFixed(2) + '%';
      list.append(div('monitor',
        div('row', el('strong', {}, row.name), el('small', {}, '#' + row.id),
          el('b', { className: 'state ' + row.last_status }, row.last_status.toUpperCase())),
        el('code', {}, row.target),
        div('row', el('small', {}, (row.last_latency_ms == null ? '—' : row.last_latency_ms + ' ms') + ' · 24h uptime ' + uptime),
          removeButton('Remove this monitor and its check history?', 'monitors/' + row.id))));
    }
    const type = select('Monitor type', 'type', [
      { id: 'http', name: 'HTTP Endpoint' }, { id: 'minecraft', name: 'Game Server · Minecraft Java' },
    ], 'http');
    const target = el('input', { name: 'target', required: true });
    const status = label('Expected HTTP status (0 for any 2xx)', el('input', {
      name: 'expected_status', type: 'number', min: 0, max: 599, value: 200, required: true,
    }));
    const picker = type.firstElementChild;
    picker.onchange = () => {
      const http = picker.value === 'http';
      target.type = http ? 'url' : 'text';
      target.maxLength = http ? 2048 : 256;
      target.placeholder = http ? 'https://example.com/health' : 'play.example.com:25565';
      status.hidden = status.firstElementChild.disabled = !http;
    };
    picker.onchange();
    const node = form('Add monitor', async values => {
      if (values.type === 'http') values.expected_status = Number(values.expected_status);
      await api('monitors', 'POST', values);
      return 'Monitor published.';
    });
    node.prepend(type, field('Display name', 'name', '', 256, true), label('Target', target), status,
      channel(), select('Outage and recovery alerts', 'alert_channel_id', resources.channels, '', 'Disabled'));
    if (!resources.channels.length) {
      node.querySelector('.primary').disabled = true;
      node.prepend(el('p', {}, 'Create a text channel in Discord to start monitoring.'));
    }
    const statusEmbed = div('embed');
    const destination = el('small');
    node.querySelector('.actions').before(sample('Discord preview · sample data', statusEmbed, destination));
    node.oninput = () => {
      const data = new FormData(node);
      const http = data.get('type') === 'http';
      const code = Number(data.get('expected_status')) || 200;
      statusEmbed.replaceChildren(el('strong', {}, data.get('name') || 'Monitor name'),
        'Status   UP     Latency   42 ms     24h uptime   99.95%\n',
        http ? 'HTTP   ' + code : 'Players   12/50', '\nLast updated   just now');
      statusEmbed.style.borderColor = '#22c55e';
      const alerts = node.elements.namedItem('alert_channel_id');
      destination.textContent = alerts.value ? 'Outage and recovery alerts → ' + alerts.selectedOptions[0].text : 'Alerts disabled';
    };
    node.oninput();
    page.append(el('p', {}, 'Check a website or game server and post its status in Discord.'), div('split', node, list));
  };
}

async function selfRoles() {
  const [settings, shortcodes] = await Promise.all([api('roles/settings'), ticketShortcodes ?? api('ticket-shortcodes')]);
  ticketShortcodes = shortcodes;
  return () => {
    const cooldown = form('Save cooldown', async values => {
      await api('roles/settings', 'PUT', { cooldown_seconds: Number(values.cooldown_seconds) });
      return 'Self-role cooldown saved.';
    });
    cooldown.dataset.keepDrafts = 'true';
    cooldown.prepend(el('h2', {}, 'Cooldown'), label('Cooldown in seconds', el('input', { name: 'cooldown_seconds', type: 'number',
      min: 0, max: 3600, required: true, value: settings.cooldown_seconds })),
      el('small', {}, 'Applies per member and role across all panels, including existing messages. Set to 0 to disable or up to 3600 seconds.'));
    publishForm(resources.roles, true);
    page.append(cooldown);
  };
}

start().catch(error => {
  if (welcome.querySelector('a')) return;
  notify(error.message, true);
  welcome.replaceChildren(el('p', {}, error.message), button('Retry', () => location.reload()));
});

async function forums() {
  const [rules, shortcodes] = await Promise.all([api('forum-rules'), ticketShortcodes ?? api('ticket-shortcodes')]);
  ticketShortcodes = shortcodes;
  return saved => {
    const choices = resources.forums;
    const findRule = id => rules.find(r => r.channel_id === id);
    const picker = select('Forum channel', 'forum', choices.map(f => ({
      id: f.id, name: '#' + f.name + (findRule(f.id) ? ' · Configured' : ''),
    })), choices.find(f => f.id === (saved?.forum ?? selectedForum.get(guild.value)))?.id ?? choices[0]?.id);
    const panel = div('forum-editor');
    function load() {
      const forum = choices.find(f => f.id === picker.firstElementChild.value);
      const rule = findRule(forum.id);
      const draft = saved?.forum === forum.id && saved.rule === rule?.id ? saved : undefined;
      saved = undefined;
      selectedForum.set(guild.value, forum.id);
      panel.replaceChildren(forumForm(forum, rule, draft));
    }
    if (choices.length) {
      picker.firstElementChild.onchange = load;
      page.append(picker, panel);
      load();
    } else page.append(el('p', {}, 'Create a forum channel in Discord to configure automation.'));
    for (const rule of rules.filter(r => !choices.some(f => f.id === r.channel_id))) {
      page.append(div('row', 'Unavailable forum · ' + rule.channel_id,
        removeButton('Delete this rule?', 'forum-rules/' + rule.id)));
    }
  };
}

// Match the bot's handling of custom emoji IDs and Unicode presentation variants.
function forumEmojiKey(value) {
  return /^<a?:\w+:(\d+)>$/.exec(value)?.[1] ?? value.normalize('NFC').replace(/[\uFE0E\uFE0F]/g, '');
}

function forumForm(forum, rule = {}, saved) {
  const tag = (name, value) => select('Tag to apply', name, forum.availableTags, value, 'None');
  const buttons = div('forum-buttons');
  const add = button('Add button', () => appendButton({}));
  function appendButton(action) {
    const preview = div('row button-sample');
    const row = div('card', div('grid',
      field('Label', 'label', action.label, 80, true), tag('tagId', action.tagId),
      select('Style', 'style', ['Secondary', 'Primary', 'Success', 'Danger'], action.style || 'Secondary'),
      select('Send post link to', 'forwardChannelId', resources.channels, action.forwardChannelId, 'None'),
      div('row', check('Lock', 'lock', action.lock), check('Archive', 'archive', action.archive))),
      div('row button-footer', preview, button('Remove button', () => {
        row.remove();
        add.disabled = false;
      }, 'danger')));
    row.oninput = () => {
      const action = readButton(row);
      const effects = [
        action.tagId && 'Apply ' + row.querySelector('[name=tagId]').selectedOptions[0].text,
        action.forwardChannelId && 'Link to ' + row.querySelector('[name=forwardChannelId]').selectedOptions[0].text,
        action.lock && 'Lock', action.archive && 'Archive',
      ].filter(Boolean);
      preview.replaceChildren(el('small', {}, 'Preview'),
        discordButton({ name: action.label.trim() || 'Button label', button_style: action.style }),
        el('small', {}, effects.join(' · ') || 'No action selected'));
    };
    row.oninput();
    buttons.append(row);
    add.disabled = buttons.childElementCount >= 4;
  }
  buttons.dataset.rows = '';
  const originalButtons = rule.resolution_buttons ?? [];
  (saved?.buttons ?? originalButtons).slice(0, 4).forEach(appendButton);
  const extras = rule.id ? [removeButton('Delete this forum rule?', 'forum-rules/' + rule.id, 'Delete rule')] : [];
  function readButton(row) {
    const input = name => row.querySelector('[name="' + name + '"]');
    return { label: input('label').value, tagId: input('tagId').value, style: input('style').value,
      forwardChannelId: input('forwardChannelId').value,
      lock: input('lock').checked, archive: input('archive').checked };
  }
  const readButtons = () => [...buttons.children].map(readButton);
  const node = form('Save rule', async (values, data) => {
    const resolution_buttons = readButtons();
    const payload = {
      channel_id: forum.id, enabled: data.has('enabled'), resolution_buttons,
      auto_reactions: data.getAll('emoji').map(e => e.trim()).filter(Boolean),
      restrict_starter_reactions: data.has('restrict'), upvote_emoji: values.vote.trim(),
      upvote_threshold: Number(values.threshold), upvote_tag_id: values.voteTag,
      upvote_forward_channel_id: values.forward,
    };
    await api(rule.id ? 'forum-rules/' + rule.id : 'forum-rules', rule.id ? 'PUT' : 'POST', payload);
    selectedForum.set(guild.value, forum.id);
    return 'Forum rule saved.';
  }, ...extras);
  const reactions = div('row');
  const outcome = el('span');
  node.prepend(check('Enable automation', 'enabled', rule.enabled ?? true),
    el('h2', {}, 'Auto-reactions'),
    el('small', {}, 'Enter one emoji, shortcode like :wrench:, or custom emoji ID per field. Leave unused fields blank.'),
    div('forum-emoji', ...Array.from({ length: 5 }, (_, i) =>
      emojiField('Emoji ' + (i + 1), 'emoji', rule.auto_reactions?.[i]))),
    check('Lock starter reactions to approved list only', 'restrict', rule.restrict_starter_reactions),
    sample('Starter post preview', reactions),
    div('row', el('h2', {}, 'One-click staff resolution buttons'), add), buttons,
    el('small', {}, 'Staff buttons share each post once per destination channel.'),
    el('h2', {}, 'Upvote threshold'),
    el('small', {}, 'The upvote tag is removed below the threshold. Posts are forwarded only once.'),
    div('grid', emojiField('Upvote emoji', 'vote', rule.upvote_emoji),
      label('Votes needed (0 disables)', el('input', { type: 'number', name: 'threshold',
        min: 0, required: true, value: rule.upvote_threshold ?? 0 })),
      tag('voteTag', rule.upvote_tag_id),
      select('Forward channel', 'forward', resources.channels, rule.upvote_forward_channel_id, 'None')),
    sample('Upvote preview', outcome));
  node.oninput = () => {
    const data = new FormData(node);
    const emoji = data.getAll('emoji').map(value => value.trim()).filter(Boolean);
    reactions.replaceChildren(...emoji.map(value => el('span', { className: 'reaction' }, value + '  1')));
    if (!emoji.length) reactions.append('No automatic reactions');
    if (data.has('restrict')) reactions.append(el('small', {}, 'Only listed reactions allowed'));
    const count = Number(data.get('threshold'));
    const vote = data.get('vote').trim();
    const effects = [];
    if (data.get('voteTag')) effects.push('apply ' + node.elements.voteTag.selectedOptions[0].text);
    if (data.get('forward')) effects.push('forward to ' + node.elements.forward.selectedOptions[0].text);
    if (!count) outcome.textContent = 'Upvote automation disabled';
    else if (!vote) outcome.textContent = 'Choose an upvote emoji.';
    else if (data.has('restrict') && !emoji.map(forumEmojiKey).includes(forumEmojiKey(vote))) outcome.textContent = 'Add the upvote emoji to the approved reactions.';
    else if (!effects.length) outcome.textContent = 'Choose a tag or forwarding channel.';
    else outcome.textContent = 'At ' + count + ' ' + vote + ', ' + effects.join(' and ') + '.';
    if (!data.has('enabled')) {
      reactions.prepend(el('small', {}, 'Automation paused'));
      outcome.prepend('Automation paused · ');
    }
  };
  node.oninput();
  const draft = trackForm(node, saved?.fields);
  snapshot = () => ({
    forum: forum.id, rule: rule.id, buttons: changedRows(originalButtons, readButtons()), fields: draft(),
  });
  return node;
}
