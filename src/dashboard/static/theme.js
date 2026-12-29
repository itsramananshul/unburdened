// The colour theme. Loaded in <head> before the page is drawn, so a saved choice never flashes.
// Without a choice the page follows the system. window.ubTheme: { current(), chosen(), set(v) }.
'use strict';

(() => {
  const KEY = 'ub-theme';
  const BAR = { light: '#ffffff', dark: '#1b1b1f' };
  const root = document.documentElement;
  const system = window.matchMedia('(prefers-color-scheme: dark)');

  function chosen() {
    try {
      const v = localStorage.getItem(KEY);
      return v === 'light' || v === 'dark' ? v : null;
    } catch {
      return null;
    }
  }
  let choice = chosen();
  const current = () => choice || (system.matches ? 'dark' : 'light');

  function apply() {
    if (choice) root.dataset.theme = choice;
    else delete root.dataset.theme;
    for (const m of document.querySelectorAll('meta[name="theme-color"]')) m.content = BAR[choice || (/dark/.test(m.media) ? 'dark' : 'light')];
  }
  /** "light", "dark", or null to follow the system again. */
  function set(value) {
    choice = value === 'light' || value === 'dark' ? value : null;
    try {
      if (choice) localStorage.setItem(KEY, choice);
      else localStorage.removeItem(KEY);
    } catch {
      /* private mode: the choice lasts for this page only */
    }
    apply();
  }
  window.addEventListener('storage', (e) => {
    if (e.key !== KEY) return;
    choice = chosen();
    apply();
  });
  apply();
  window.ubTheme = { current, chosen: () => choice, set };
})();
