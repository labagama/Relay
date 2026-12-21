// A web reply can arrive in the POST result, gateway echo and reconnect history.
export function mergeItems(items, events) {
  for (const item of events) items.set(item.kind + item.id, item);
  return [...items.values()].sort((a, b) => a.timestamp - b.timestamp);
}

export function renderItem(item) {
  const note = item.kind === 'note';
  const card = document.createElement('article');
  card.className = note ? 'internal' : item.staff ? 'staff' : 'customer';
  const author = document.createElement('strong');
  author.textContent = item.author;
  const meta = document.createElement('small');
  meta.textContent = (note ? 'Internal Note' : item.staff ? 'Staff' : 'Discord') +
    ' · ' + new Date(item.timestamp).toLocaleString();
  const body = document.createElement('div');
  body.textContent = item.content;
  card.append(author, meta, body);
  if (note) {
    const hint = document.createElement('small');
    hint.textContent = 'Staff only — not visible in Discord';
    card.append(hint);
  }
  for (const file of item.attachments ?? []) {
    if (!/^https:\/\//i.test(file.url)) continue;
    const link = document.createElement('a');
    link.href = file.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = file.name;
    card.append(link);
  }
  return card;
}

export function handleComposerKey(event) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  const input = event.currentTarget;
  if (!event.repeat && !input.readOnly) input.form.requestSubmit();
}
