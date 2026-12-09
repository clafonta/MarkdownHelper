/**
 * Web build extras, loaded after renderer.js: the phone layout's sidebar drawer (a ☰ button in the
 * header), a GitHub settings button next to Sync, a default view of Preview only on narrow
 * screens, and the service worker that makes the app work offline.
 */
(function () {
  const narrow = window.matchMedia('(max-width: 760px)');
  const body = document.body;
  const sidebar = document.getElementById('sidebar');

  // ☰: show / hide the sidebar as a drawer over the panes (phone layout only).
  const menuBtn = document.createElement('button');
  menuBtn.type = 'button';
  menuBtn.className = 'header-btn web-drawer-btn';
  menuBtn.setAttribute('aria-label', 'Notes');
  menuBtn.title = 'Notes';
  menuBtn.innerHTML = '<svg class="view-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg>';
  document.querySelector('.app-header').prepend(menuBtn);
  const setDrawer = (open) => body.classList.toggle('drawer-open', open);
  menuBtn.addEventListener('click', () => setDrawer(!body.classList.contains('drawer-open')));
  // Opening something from the sidebar closes the drawer (not while typing a name or searching).
  sidebar.addEventListener('click', (e) => {
    if (!narrow.matches) return;
    if (e.target.closest('.tree-file, .search-line, .search-file')) setTimeout(() => setDrawer(false), 50);
  });
  document.querySelector('.workspace').addEventListener('pointerdown', (e) => {
    if (narrow.matches && body.classList.contains('drawer-open') && !sidebar.contains(e.target)) setDrawer(false);
  });

  // GitHub settings (⚙) next to Sync.
  const sync = document.getElementById('git-sync');
  if (sync && window.markdownHelper.gitSettings) {
    const gear = document.createElement('button');
    gear.type = 'button';
    gear.className = 'icon-btn web-git-settings';
    gear.title = 'GitHub settings';
    gear.setAttribute('aria-label', 'GitHub settings');
    gear.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>';
    sync.after(gear);
    gear.addEventListener('click', async () => {
      await window.markdownHelper.gitSettings();
      window.dispatchEvent(new Event('focus')); // refreshes the Git bar
    });
  }

  // Phones start in Preview only (two panes don't fit); the user's own choice is kept after that.
  try {
    if (narrow.matches && !localStorage.getItem('markdown-helper:view')) {
      document.querySelector('.view-btn[data-view="preview"]')?.click();
    }
  } catch { /* no storage */ }

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch((err) => console.error('Offline support unavailable:', err));
  }
})();
