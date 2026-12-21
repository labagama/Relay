import { takeDashboard, saveDashboard, trackForm } from './refresh.js?v=2';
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
  if (isChannel || isRole || choices === resources?.categories) {
    const tag = el('code');
    control.onchange = () => {
      tag.hidden = !control.value;
      tag.textContent = control.value;
    };
    control.onchange();
    wrapper.append(tag);
  }
  return wrapper;
}

let timer;
function notify(message, error = false) {
  (editor.open ? editor : document.body).append(notice);
  clearTimeout(timer);
  notice.className = error ? 'danger' : '';
  notice.textContent = message;
  timer = setTimeout(() => notice.replaceChildren(), 5000);
}

async function request(path, method = 'GET', data) {
  const response = await fetch(path, {
    method, signal: AbortSignal.timeout(30000),
    headers: data && { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (response.status === 401) {
    login();
    throw new Error('Sign in to continue.');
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
  guild.hidden = servers.hidden = $('.tabs').hidden = page.hidden = true;
  $('#account').replaceChildren();
  welcome.hidden = false;
  welcome.innerHTML = `
    <div class="band"></div>
    <h1>Self-hosted Discord helpdesk &amp; community ops platform</h1>
    <p>Manage tickets, forums, uptime and self-roles from one inbox and dashboard. One Docker container, zero paywalls.</p>
    <a class="primary" href="/auth/login">Sign in with Discord</a>
    <a class="invite" href="/auth/login">Invite Relay ↗</a>`;
  $('.band').append($('.brand').cloneNode(true));
  // The invite URL is only available after OAuth.
  $('.invite').onclick = () => sessionStorage.setItem('inviteRelay', '1');
  $('#welcome .primary').onclick = () => sessionStorage.removeItem('inviteRelay');
}

const views = [
  ['Inbox', inbox, 'M3 13l4-9h10l4 9v7H3zM3 13h5l2 3h4l2-3h5'],
  ['Routing & Defaults', settings, 'M3 6h18M3 18h18M8 3v6M16 15v6'],
  ['Ticket Types', ticketTypes, 'M3 5h18v5a2 2 0 0 0 0 4v5H3v-5a2 2 0 0 0 0-4zM15 8v2m0 4v2'],
  ['Publish Panel', panel, 'M3 4h18v16H3zM3 10h18M10 10v10'],
  ['Transcripts & Analytics', transcripts, 'M5 3h14v18H5zM9 8h6M9 12h6M9 16h4'],
  ['Forums', forums, 'M3 4h18v13H9l-6 4zM7 9h10M7 13h6'],
  ['Monitors & Roles', statusMonitor, 'M2 12h5l3-9 4 18 3-9h5'],
];

let current = 0;
let revision = 0;
let resources;
const selectedForum = new Map();
const api = (path, method, data) => request('/api/guilds/' + guild.value + '/' + path, method, data);

const icons = new Map();
const badge = el('code', { className: 'inbox-count' });
let stopInbox = () => {};

function watchQueue(update, disconnect = () => {}) {
  let stopped = false;
  let sequence = 0;
  async function refresh() {
    if (stopped) return;
    const requestId = ++sequence;
    try {
      const tickets = await api('tickets/open');
      if (stopped || requestId !== sequence) return;
      badge.textContent = tickets.length;
      update(tickets);
    } catch (error) {
      if (!stopped) notify(error.message, true);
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
    ['Status', t.claimed_by ? 'Claimed by @' + t.claimedByUsername : 'Open'],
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

function conversationFeed(timeline, jump, path, reply, identify) {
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
    const note = item.kind === 'note';
    const meta = div('row byline', el('strong', {}, item.authorName));
    if (note || item.isStaffReply || item.staff || item.isBot) {
      meta.append(el('span', { className: item.isBot && !item.isStaffReply ? 'pill' : 'staff-label' },
        note ? 'Internal note · Staff only' : item.isStaffReply || item.staff ? 'Staff' : 'Bot'));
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
        original.animate([{ background: 'rgba(245,165,36,.28)' }, { background: 'transparent' }], 1500);
      }, 'quote'));
    }
    const body = messageBody(item);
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

async function inbox() {
  return saved => {
    const queue = div('queue', 'Loading tickets…');
    const pane = div('conversation');
    const context = el('aside', { className: 'ticket-context' });
    const search = el('input', { type: 'search', placeholder: 'Search #ID, user, type...', ariaLabel: 'Search tickets', value: saved?.search ?? '' });
    let tickets = [], selected, stream, filter = 0, updateHeader, conversation;
    let resume = saved?.conversation;
    const filters = segments(['All', 'Unclaimed', 'Waiting'], i => { filter = i; draw(); });
    const ticketDrafts = new Map();
    const workspace = div('inbox', div('ticket-list', search, filters, queue), pane, context);
    page.append(workspace);
    search.oninput = draw;
    if (saved?.filter) filters.children[saved.filter]?.click();
    snapshot = () => ({ filter, search: search.value, conversation: selected ? conversation() : resume });
    function reset() {
      if (selected) ticketDrafts.set(selected, conversation());
      stream?.close();
      stream = selected = undefined;
      workspace.classList.remove('active', 'show-context');
      context.replaceChildren();
      pane.replaceChildren(div('blank', el('h2', {}, tickets.length ? 'Select a ticket' : 'Inbox clear'),
        el('p', {}, tickets.length ? 'Choose a conversation from the queue.' : 'New tickets will appear here.')));
      draw();
    }
    const refresh = watchQueue(rows => {
      tickets = rows;
      const ticket = rows.find(t => t.id === resume?.id);
      if (ticket) open(ticket, resume);
      resume = undefined;
      const active = rows.find(t => t.id === selected);
      if (!active) return reset();
      updateHeader(active);
      draw();
    }, () => stream?.close());

    function draw() {
      queue.replaceChildren();
      const query = search.value.trim().toLowerCase();
      for (const t of tickets) {
        if ((filter === 1 && t.claimed_by) || (filter === 2 && !t.waiting)) continue;
        if (!('#' + t.id + ' ' + t.openerUsername + ' ' + t.ticketTypeName).toLowerCase().includes(query)) continue;
        const row = button('', () => open(t), 'ticket-row');
        row.setAttribute('aria-pressed', String(t.id === selected));
        const dot = el('span', { className: t.waiting ? 'dot waiting' : 'dot', title: t.waiting ? 'Waiting on staff' : 'Answered' });
        row.append(div('row', avatar(t.openerUsername, t.openerAvatar), el('code', {}, '#' + t.id),
          el('strong', {}, t.openerUsername), el('small', {}, relativeTime(t.lastMessageAt || t.createdAt))),
          div('snippet', t.lastMessagePreview || (t.lastMessageAt ? 'Discord message' : 'No messages yet')),
          div('row', el('span', { className: 'pill' }, t.ticketTypeName), dot));
        queue.append(row);
      }
      if (!queue.childElementCount) queue.append(div('blank', 'No tickets in this queue.'));
    }

    function open(ticket, previous) {
      if (ticket.id === selected) return;
      if (selected) ticketDrafts.set(selected, conversation());
      previous ??= ticketDrafts.get(ticket.id);
      stream?.close();
      selected = ticket.id;
      workspace.classList.add('active');
      workspace.classList.remove('show-context');
      draw();
      const path = 'tickets/' + selected + '/';
      const title = div('ticket-title');
      let openerId;
      const claim = button('Claim', () => act(ticket.claimed_by ? 'unclaim' : 'claim', {}, claim));
      const close = button('Close', () => {
        const reason = prompt('Close ticket #' + ticket.id + '? Enter a reason (optional).');
        if (reason !== null) act('close', { reason }, close);
      });
      const discord = external('https://discord.com/channels/' + guild.value + '/' + ticket.channelId, 'Open in Discord ↗');
      const info = button('Context', () => {
        workspace.classList.toggle('show-context');
        dismiss.focus();
      }, 'context-toggle');
      const dismiss = button('×', () => {
        workspace.classList.remove('show-context');
        info.focus();
      }, 'context-toggle');
      dismiss.ariaLabel = 'Close context';
      const details = div('');
      context.replaceChildren(div('row', el('h2', {}, 'Context'), dismiss), details);
      context.scrollTop = 0;
      context.onkeydown = e => { if (e.key === 'Escape') dismiss.click(); };
      updateHeader = t => {
        ticket = t;
        claim.textContent = t.claimed_by ? 'Unclaim' : 'Claim';
        title.replaceChildren(el('h2', {}, '#' + t.id + ' · ' + t.openerUsername),
          el('span', { className: 'pill' }, t.ticketTypeName));
        details.replaceChildren(ticketContext(t, openerId));
      };
      updateHeader(ticket);
      const head = div('row ticket-head', button('← Queue', reset, 'queue-back'), title, discord, claim, close, info);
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
      const toggle = segments(['Reply', 'Internal Note'], i => {
        drafts[mode] = input.value;
        mode = i;
        form.classList.toggle('private', !!mode);
        showTarget(target);
        picker.hidden = !!mode || picker.length < 2;
        input.value = drafts[i];
        input.placeholder = i ? 'Staff only — not visible in Discord' : 'Reply in Discord…';
        submit.textContent = i ? 'Add note' : 'Send reply';
        grow();
        input.focus();
      });
      const form = el('form', { className: 'composer' }, banner, div('row composer-top', toggle, picker), input,
        div('row composer-bottom', state, el('small', {}, 'Ctrl+Enter to send'), submit));
      pane.replaceChildren(head, div('feed', timeline, jump), form);
      showTarget(target);
      if (previous?.note) toggle.children[1].click();
      grow();
      conversation = () => {
        drafts[mode] = input.value;
        return { id: ticket.id, note: mode === 1, drafts, target };
      };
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
      });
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
        if (!mode && target) payload.replyToMessageId = target.id;
        act(mode ? 'notes' : 'reply', payload, form);
      };
      function setBusy(control, busy) {
        if (control !== form) {
          control.disabled = busy;
          return;
        }
        input.readOnly = toggle.inert = banner.inert = picker.disabled = submit.disabled = busy;
      }
      async function act(action, data, control) {
        setBusy(control, true);
        try {
          const result = await api(path + action, 'POST', data);
          if (control === form && source === stream) {
            input.value = '';
            if (!mode) showTarget();
            grow();
            rememberDashboard();
            feed.merge([result]);
            feed.latest();
            input.focus();
          }
          refresh();
        } catch (error) { notify(error.message, true); }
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
        if (kind.startsWith('message')) refresh();
      });
      source.addEventListener('status', e => {
        if (source !== stream) return;
        if (JSON.parse(e.data).status === 'closed') reset();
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

async function show(index = current, saved) {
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
  if (!guild.value) return;
  if (index !== 0) watchQueue(() => {});
  const [title, render] = views[index];
  [...$('nav').querySelectorAll('button')].forEach((item, i) => {
    if (i === index) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  });
  page.replaceChildren(el('h1', {}, title), el('p', {}, 'Loading…'));
  try {
    const [options, content] = await Promise.all([api('resources'), render()]);
    if (version !== revision) return;
    resources = options;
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
    page.replaceChildren(el('p', {}, error.message), button('Retry', () => show()));
  }
}

async function start() {
  const { user, guilds, inviteUrl } = await request('/api/me');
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
  $('header').hidden = false;
  health();
  if (!guilds.length) {
    $('.switcher').hidden = true;
    welcome.replaceChildren(el('h1', {}, 'No servers available'),
      el('p', {}, 'Add Relay to a server you manage, then refresh this page.'),
      el('a', { className: 'primary', href: inviteUrl, target: '_blank', rel: 'noopener' }, 'Add Relay to Discord'));
    return;
  }
  welcome.hidden = true;
  guild.hidden = false;
  guild.add(new Option('All servers', ''));
  const grid = div('grid');
  servers.append(el('h1', {}, 'Select a server'), el('p', {}, 'Choose a Discord server to manage.'), grid,
    el('a', { className: 'invite', href: inviteUrl, target: '_blank', rel: 'noopener' }, '+ Invite Relay'));
  for (const g of guilds) {
    guild.add(new Option(g.name, g.id));
    const icon = g.icon
      ? el('img', { alt: '', src: 'https://cdn.discordapp.com/icons/' + g.id + '/' + g.icon + '.png?size=64' })
      : el('b', {}, g.name.slice(0, 1));
    const card = button(g.name, () => {
      guild.value = g.id;
      show(0);
    });
    icons.set(g.id, icon);
    card.prepend(icon);
    grid.append(card);
  }
  guild.onchange = () => show();
  views.forEach(([title, , path], i) => {
    const item = button(title, () => show(i));
    if (i === 0) item.append(badge);
    item.insertAdjacentHTML('afterbegin', `<svg width="18" height="18" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"
      aria-hidden="true"><path d="${path}"/></svg>`);
    item.addEventListener('click', () => item.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
    $('nav').append(item);
  });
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
    function route(title, choices, id, prefix = '') {
      const match = choices.find(item => item.id === id);
      return div('', title, match ? el('code', {}, prefix + match.name) : el('small', {}, id ? 'Unavailable' : 'Not set'));
    }
    const count = (title, path) => {
      const value = el('code', {}, '…');
      api(path).then(rows => {
        value.textContent = rows.length === 100 && path === 'transcripts' ? '100+' : rows.length;
      }).catch(() => { value.textContent = 'Unavailable'; });
      return div('', title, value);
    };
    const ready = resources.categories.some(c => c.id === data.ticket_category_id)
      && resources.staffRoles.some(r => r.id === data.staff_role_id)
      && resources.logChannels.some(c => c.id === data.ticket_log_channel_id);
    const summary = div('summary',
      el('h2', { className: 'band' }, 'Server Overview',
        el('code', { title: 'Ticket routing' }, ready ? 'Ready' : 'Incomplete')),
      route('Ticket category', resources.categories, data.ticket_category_id),
      route('Staff role', resources.staffRoles, data.staff_role_id, '@'),
      route('Log channel', resources.logChannels, data.ticket_log_channel_id, '#'),
      count('Ticket types', 'ticket-types'), count('Transcripts', 'transcripts'));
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
    node.querySelector('.actions').before(el('h2', {}, 'SLA & Auto-Close'),
      el('small', {}, 'Set a timer to 0 to disable it.'),
      ...timers.map(([name, title]) => label(title, el('input', {
        name, type: 'number', min: 0, required: true, value: data[name],
      }))));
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
    if (!resources.categories.length) page.append(el('p', {}, 'Create a category in Discord before routing new tickets.'));
    const add = button('New macro', () => editMacro(), 'primary');
    add.disabled = macros.length >= 50;
    const manager = div('card macros', div('row', el('h2', {}, 'Macros'), add),
      el('small', {}, macros.length + '/50 saved replies · Use /r in a ticket or insert a reply in Inbox.'));
    for (const m of macros) manager.append(div('row', el('code', {}, m.name),
      button('Edit', () => editMacro(m)), removeButton('Delete ' + m.name + '?', 'macros/' + m.id, 'Delete')));
    page.append(div('routing', node, div('', summary, manager)));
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
    const list = div('grid types');
    for (const type of types) {
      const badges = div('badges');
      if (type.category_id) badges.append(el('span', {}, resources.categories.find(c => c.id === type.category_id)?.name ?? 'Category override'));
      if (type.staff_role_id) badges.append(el('span', {}, '@' + (resources.staffRoles.find(r => r.id === type.staff_role_id)?.name ?? type.staff_role_id)));
      const n = type.form_questions.length;
      badges.append(el('span', {}, n + (n === 1 ? ' question' : ' questions')));
      list.append(div('card type', div('', el('h2', {}, [type.emoji, type.name].filter(Boolean).join(' ')),
        el('code', {}, '#ticket-' + type.slug + '-user')), badges,
        div('row', button('Edit', () => editType(type)),
          removeButton('Remove this ticket type? Existing panel buttons for it will stop working.', 'ticket-types/' + type.id, 'Delete'))));
    }
    if (!types.length) {
      list.className = 'card empty';
      const canvas = div('band');
      canvas.append($('nav button:nth-child(2) svg').cloneNode(true));
      list.append(canvas, 'Create a ticket type to start accepting requests.',
        button('Create first ticket type', () => editType(), 'primary'));
    }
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
  node.onreset = () => queueMicrotask(() => {
    node.elements.channel_id.onchange();
    update();
  });
  update();
  return div('split', node, div('preview', el('small', {}, 'Discord preview'),
    div('author', 'Relay', el('b', {}, 'APP')), message));
}

function roleAppearance() {
  const imageField = (title, name) => label(title, el('input', {
    name, type: 'url', maxLength: 2048, placeholder: 'https://…', pattern: 'https://.+',
  }));
  return el('fieldset', { className: 'stack' }, el('legend', {}, 'Appearance'),
    div('role-fields', label('Accent color', el('input', { type: 'color', name: 'color', defaultValue: '#f5a524' })),
      select('Buttons per row', 'buttons_per_row', ['5', '4', '3', '2', '1'], '5')),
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

function previewRoleEmbed(embed, data) {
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

function publishForm(items, selfRoles, target = page) {
  if (!resources.channels.length) {
    target.append(div('card blank', 'Create a text channel in Discord to publish a panel.'));
    return;
  }
  const limit = selfRoles ? 5 : 25;
  const title = selfRoles ? 'Roles' : 'Ticket types';
  if (!items.length) {
    target.append(div('card blank', selfRoles ? 'No assignable roles are available.' : 'Create a ticket type before publishing a panel.'));
    return;
  }
  const node = form(selfRoles ? 'Publish Self-Role Panel' : 'Publish panel', async (values, data) => {
    const ids = data.getAll('choice');
    if (!ids.length || ids.length > limit) throw new Error('Choose between 1 and ' + limit + ' options.');
    await api(selfRoles ? 'roles/publish' : 'panels/publish', 'POST', {
      channel_id: values.channel_id, title: values.title, description: values.description,
      ...(selfRoles ? { role_ids: ids, color: values.color, footer: values.footer,
        thumbnail: values.thumbnail, image: values.image, buttons_per_row: Number(values.buttons_per_row),
        buttons: Object.fromEntries(ids.map(id => [id, roleButtonOptions(data, id)])) } : { type_ids: ids.map(Number), layout: values.layout }),
    });
    return 'Panel published to Discord.';
  });
  node.dataset.publish = 'true';
  const destination = div('stack', channel());
  if (!selfRoles) destination.append(toggle('Layout', 'layout', [['buttons', 'Buttons'], ['select', 'Dropdown Select']], 'buttons'));
  node.prepend(destination, field('Panel Title', 'title', '', 256, true),
    field('Panel Description', 'description', '', 4096, !selfRoles),
    ...(selfRoles ? [roleAppearance()] : []),
    el('fieldset', { className: 'stack' }, el('legend', {}, title + ' · up to ' + limit),
      ...items.map(item => selfRoles ? roleChoice(item) : check(item.name, 'choice', false, item.id))));
  target.append(el('p', {}, selfRoles ? 'Post buttons that let members add or remove roles. Requires Manage Roles.'
    : 'Post a message where members can open a ticket.'), withPreview(node, (message, data) => {
    const selected = data.getAll('choice');
    const choices = items.filter(item => selected.includes(String(item.id)));
    message.replaceChildren(div('embed', el('strong', {}, data.get('title') || 'Panel title'),
      div('', data.get('description') || (selfRoles ? 'Select a role to add or remove it.' : 'Panel description'))));
    if (selfRoles) {
      previewRoleEmbed(message.firstElementChild, data);
      message.classList.add('role-preview');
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

async function transcripts() {
  const [tickets, types, stats] = await Promise.all([api('transcripts'), api('ticket-types'), api('analytics?days=30')]);
  const names = new Map(types.map(type => [type.id, type.name]));
  const typeName = id => names.get(id) ?? (id ? 'Type #' + id : 'Unspecified');
  return saved => {
    const time = seconds => seconds == null ? '—' : seconds < 60 ? Math.round(seconds) + 's'
      : seconds < 3600 ? Math.round(seconds / 60) + 'm' : (seconds / 3600).toFixed(1) + 'h';
    const metric = (title, value) => div('card', el('small', {}, title), el('strong', {}, value));
    const headings = ['Staff', 'Claimed', 'Closed', 'Avg response (est.)'];
    const rows = stats.staffLeaderboard.map(row => el('tr', {},
      ...[row.username, row.claimedCount, row.closedCount, time(row.avgResponseSeconds)].map((value, i) => {
        const cell = el('td', {}, value);
        cell.dataset.label = headings[i];
        return cell;
      })));
    page.append(div('metrics', metric('Open Backlog', stats.openCount), metric('Closed (30d)', stats.closedInWindow),
      metric('Avg First Response', time(stats.avgFirstResponseSeconds)), metric('SLA Breaches', stats.slaBreachCount)),
      el('details', { className: 'card performance' }, el('summary', {}, 'Staff Performance · 30 days'),
        el('p', {}, 'Claims use ticket creation dates. First responses are attributed to the claimant or, for unclaimed tickets, the closer.'),
        rows.length ? el('table', {}, el('thead', {}, el('tr', {}, ...headings.map(h => el('th', {}, h)))),
          el('tbody', {}, ...rows)) : el('small', {}, 'No staff activity in this period.')),
      el('h2', {}, 'Transcripts'));
    if (!tickets.length) {
      page.append(div('card blank', 'No transcripts yet. Closed tickets with transcripts will appear here.'));
      return;
    }
    const search = el('input', { type: 'search', placeholder: 'Search IDs, types, or reasons…' });
    const ids = [...new Set(tickets.map(ticket => ticket.ticket_type_id))];
    const filter = select('Ticket type', 'filter', ids.map(id => ({ id: String(id), name: typeName(id) })), '', 'All types');
    const picker = filter.querySelector('select');
    const columns = ['ID', 'Type', 'Opener', 'Closer', 'Reason', 'Closed at', 'Transcript'];
    const body = el('tbody');
    const table = el('table', {}, el('thead', {}, el('tr', {},
      ...columns.map(text => el('th', { scope: 'col' }, text)))), body);
    const empty = el('p', {}, 'No matching tickets.');
    function refresh() {
      body.replaceChildren();
      for (const ticket of tickets) {
        const { id, ticket_type_id, opener_id, closed_by, close_reason, closed_at, url } = ticket;
        if (picker.value && String(ticket_type_id) !== picker.value) continue;
        const values = ['#' + id, typeName(ticket_type_id), opener_id, closed_by || '—',
          close_reason || '—', new Date(closed_at * 1000).toLocaleString()];
        const formatted = '#' + String(id).padStart(3, '0');
        if (![...values, formatted].join(' ').toLowerCase().includes(search.value.trim().toLowerCase())) continue;
        values[0] = formatted;
        const link = /^\/t\/[a-f0-9]{32}$/.test(url)
          ? el('a', { className: 'link', href: url, target: '_blank', rel: 'noopener' }, 'Open ↗')
          : 'Unavailable';
        const cells = [...values, link].map((value, i) => {
          const cell = el('td', {}, [0].includes(i) ? el('code', {}, value)
            : i === 1 ? el('span', { className: 'pill' }, value)
            : i === 4 && !close_reason ? el('em', {}, 'No reason') : value);
          cell.dataset.label = columns[i];
          return cell;
        });
        body.append(el('tr', {}, ...cells));
      }
      empty.hidden = !!body.childElementCount;
      table.hidden = !empty.hidden;
    }
    search.value = saved?.search ?? '';
    if (ids.some(id => String(id) === saved?.type)) picker.value = saved.type;
    snapshot = () => ({ search: search.value, type: picker.value });
    search.oninput = picker.onchange = refresh;
    page.append(el('p', {}, 'Up to 100 recent closed tickets.'), div('grid filters', label('Search', search), filter), table, empty);
    refresh();
  };
}

async function statusMonitor() {
  const [monitors, settings, shortcodes] = await Promise.all([
    api('monitors'), api('roles/settings'), ticketShortcodes ?? api('ticket-shortcodes'),
  ]);
  ticketShortcodes = shortcodes;
  return () => {
    const list = div('utility monitors', el('h2', {}, 'Uptime monitors'));
    const roles = div('utility', el('h2', {}, 'Self-roles'));
    page.append(el('p', {}, 'Publish live status updates and let members manage their roles.'),
      div('grid utilities', list, roles));
    for (const row of monitors) {
      const uptime = row.uptime_24h == null ? '—' : row.uptime_24h.toFixed(2) + '%';
      list.append(div('card monitor',
        div('row', el('strong', {}, row.name), el('small', {}, '#' + row.id),
          el('b', { className: 'state ' + row.last_status }, row.last_status.toUpperCase())),
        el('code', {}, row.target),
        div('badges', el('span', {}, row.last_latency_ms == null ? '—' : row.last_latency_ms + ' ms'),
          el('span', {}, '24h uptime ' + uptime),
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
    list.append(node);
    const cooldown = form('Save cooldown', async values => {
      await api('roles/settings', 'PUT', { cooldown_seconds: Number(values.cooldown_seconds) });
      return 'Self-role cooldown saved.';
    });
    cooldown.dataset.keepDrafts = 'true';
    cooldown.prepend(label('Cooldown in seconds', el('input', { name: 'cooldown_seconds', type: 'number',
      min: 0, max: 3600, required: true, value: settings.cooldown_seconds })),
      el('small', {}, 'Applies per member and role across all panels, including existing messages. Set to 0 to disable or up to 3600 seconds.'));
    roles.append(cooldown, el('h3', {}, 'New role panel'));
    publishForm(resources.roles, true, roles);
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
