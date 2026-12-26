const key = 'relay.dashboard.v1';

export function takeDashboard(user, guilds) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key));
    sessionStorage.removeItem(key);
    // A reload keeps the current history entry even without Navigation Timing.
    // Only the marker lives in history. Draft contents stay in sessionStorage.
    const sameEntry = history.state?.relayDashboard === true;
    if (!sameEntry) history.replaceState({ ...history.state, relayDashboard: true }, '');
    const guild = guilds.find(g => g.id === saved?.guild);
    if ((sameEntry || performance.getEntriesByType('navigation')[0]?.type === 'reload') &&
        saved?.user === user && guild) {
      const access = guild.capabilities;
      if (access && !access.configure) {
        const key = { Inbox: 'work', Archive: 'archive', Overview: 'reporting' }[saved.view];
        if (!key || !access[key]) return { user, guild: guild.id };
      }
      return saved;
    }
  } catch { /* Storage may be disabled. */ }
}

export function saveDashboard(state) {
  try {
    if (state) sessionStorage.setItem(key, JSON.stringify(state));
    else sessionStorage.removeItem(key);
  } catch { /* Storage may be disabled or full. */ }
}

// Match repeated fields by occurrence and options by ID, even if Discord reordered them.
function fields(form) {
  const counts = new Map();
  const result = new Map();
  for (const control of form.elements) {
    if (!control.name || control.closest('[data-rows]')) continue;
    const option = ['radio', 'checkbox'].includes(control.type);
    const name = JSON.stringify([control.name, option ? control.value : null]);
    const index = counts.get(name) ?? 0;
    counts.set(name, index + 1);
    const property = option ? 'checked' : 'value';
    result.set(name + index, { control, property, initial: control[property] });
  }
  return result;
}

// Save only edits so untouched settings still reflect changes by other admins.
export function trackForm(form, saved) {
  const controls = fields(form);
  for (const [id, { control, property }] of controls) {
    if (!Object.hasOwn(saved ?? {}, id)) continue;
    const value = saved[id];
    if (control.options && !Array.from(control.options).some(o => o.value === value)) continue;
    control[property] = value;
    control.onchange?.();
  }
  if (saved) form.oninput?.();
  return () => {
    const changes = {};
    for (const [id, { control, property, initial }] of controls) {
      if (control[property] !== initial) changes[id] = control[property];
    }
    return changes;
  };
}
