// The sidebar's tabs (WAI-ARIA tabs pattern, automatic activation): a tablist
// of buttons, one tabpanel each, arrow keys / Home / End to move between them.
// The open tab is kept in the URL hash (#tab=head, so a link opens on it) and
// in localStorage (so a reload does too). A hash wins over storage; a page
// opened on ?step=n is the build tutorial and opens on Build.
const KEY = 'laika.robot.sidebar-tab';

export function mountTabs(root, { initial = 'build', onChange } = {}) {
  const tabs = [...root.querySelectorAll('[role=tab]')];
  const ids = tabs.map((t) => t.dataset.tab);
  const panel = (id) => document.getElementById(`tab-${id}`);
  let current = null;

  const fromHash = () => {
    const id = new URLSearchParams(location.hash.slice(1)).get('tab');
    return ids.includes(id) ? id : null;
  };

  function select(id, { focus = false, remember = true } = {}) {
    if (!ids.includes(id)) return current;
    for (const t of tabs) {
      const on = t.dataset.tab === id;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      panel(t.dataset.tab).hidden = !on;
    }
    if (focus) tabs[ids.indexOf(id)].focus();
    tabs[ids.indexOf(id)].scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    if (id === current) return id;
    current = id;
    if (remember) {
      try { localStorage.setItem(KEY, id); } catch { /* private mode: the hash still works */ }
      const p = new URLSearchParams(location.hash.slice(1));
      p.set('tab', id);
      history.replaceState(null, '', `${location.pathname}${location.search}#${p}`);
    }
    onChange?.(id);
    return id;
  }

  root.addEventListener('click', (e) => {
    const t = e.target.closest('[role=tab]');
    if (t) select(t.dataset.tab);
  });
  root.addEventListener('keydown', (e) => {
    const i = ids.indexOf(e.target.dataset?.tab);
    if (i < 0) return;
    const to = e.key === 'ArrowRight' ? (i + 1) % ids.length
      : e.key === 'ArrowLeft' ? (i + ids.length - 1) % ids.length
      : e.key === 'Home' ? 0 : e.key === 'End' ? ids.length - 1 : -1;
    // The arrows also drive the robot (window-level keys); on a tab they only navigate.
    if (to >= 0 || e.key === ' ' || e.key === 'Enter') e.stopPropagation();
    if (to >= 0) { e.preventDefault(); select(ids[to], { focus: true }); }
  });
  addEventListener('hashchange', () => { const id = fromHash(); if (id) select(id, { remember: false }); });

  let stored = null;
  try { stored = localStorage.getItem(KEY); } catch { /* ignore */ }
  const start = fromHash()
    ?? (new URLSearchParams(location.search).has('step') ? 'build' : null)
    ?? (ids.includes(stored) ? stored : initial);
  select(start);
  return { select, get current() { return current; }, ids };
}
