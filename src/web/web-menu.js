/**
 * Draws a menu template (Electron's format, from menus.js) as an HTML popup, for the web build
 * where there are no native menus. showMenu(template, x, y) → Promise that resolves when the
 * menu closes. Items: separators, disabled headings, checkmarks, sublabels (the Markdown an item
 * writes), accelerators, submenus (open on hover, or on tap). `role` items (Cut, Copy, Paste)
 * are left out: the browser's own menu and keys do those. The menu never takes the focus (a
 * click on it is prevented from doing so), so the editor's or the preview's selection, which
 * the picked command acts on, stays where it was. Esc closes it.
 */
(function (root) {
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const keyLabel = (acc) => acc
    .replace(/CmdOrCtrl\+?/g, isMac ? '⌘' : 'Ctrl+')
    .replace(/Shift\+?/g, isMac ? '⇧' : 'Shift+')
    .replace(/Alt\+?/g, isMac ? '⌥' : 'Alt+')
    .replace(/Ctrl\+?/g, isMac ? '⌃' : 'Ctrl+');

  function clean(template) {
    const items = template.filter((item) => !item.role);
    // No separators at the ends or twice in a row (left behind by removed role items).
    return items.filter((item, i) => item.type !== 'separator'
      || (i > 0 && i < items.length - 1 && items[i - 1].type !== 'separator'));
  }

  let open = null; // { root, resolve, previousFocus }

  function close() {
    if (!open) return;
    const { root: el, resolve } = open;
    open = null;
    el.remove();
    document.removeEventListener('pointerdown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('blur', close);
    window.removeEventListener('resize', close);
    resolve(null);
  }

  function onKey(e) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
  }

  function onOutside(e) {
    if (open && !open.root.contains(e.target)) close();
  }

  function build(template, level) {
    const list = document.createElement('div');
    list.className = 'web-menu';
    list.setAttribute('role', 'menu');
    list.dataset.level = String(level);
    for (const item of clean(template)) {
      if (item.type === 'separator') {
        list.append(Object.assign(document.createElement('div'), { className: 'web-menu-sep', role: 'separator' }));
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'web-menu-item';
      btn.setAttribute('role', item.type === 'checkbox' ? 'menuitemcheckbox' : 'menuitem');
      const enabled = item.enabled !== false;
      if (!enabled && !item.submenu && !item.click) btn.classList.add('web-menu-heading');
      btn.disabled = !enabled;
      if (item.type === 'checkbox') btn.setAttribute('aria-checked', String(!!item.checked));
      const check = Object.assign(document.createElement('span'), { className: 'web-menu-check', textContent: item.checked ? '✓' : '' });
      const label = Object.assign(document.createElement('span'), { className: 'web-menu-label', textContent: item.label || '' });
      btn.append(check, label);
      if (item.sublabel) btn.append(Object.assign(document.createElement('span'), { className: 'web-menu-sub', textContent: item.sublabel }));
      if (item.accelerator) btn.append(Object.assign(document.createElement('span'), { className: 'web-menu-key', textContent: keyLabel(item.accelerator) }));
      if (item.submenu) {
        btn.append(Object.assign(document.createElement('span'), { className: 'web-menu-arrow', textContent: '›' }));
        btn.setAttribute('aria-haspopup', 'menu');
        const sub = build(item.submenu, level + 1);
        sub.hidden = true;
        const wrap = document.createElement('div');
        wrap.className = 'web-menu-group';
        wrap.append(btn, sub);
        const show = (on) => {
          for (const other of list.querySelectorAll(':scope > .web-menu-group > .web-menu')) if (other !== sub) other.hidden = true;
          sub.hidden = !on;
          btn.setAttribute('aria-expanded', String(on));
        };
        btn.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') show(true); });
        btn.addEventListener('click', () => show(sub.hidden));
        list.append(wrap);
      } else {
        btn.addEventListener('pointerenter', (e) => {
          if (e.pointerType !== 'mouse') return;
          for (const other of list.querySelectorAll(':scope > .web-menu-group > .web-menu')) other.hidden = true;
        });
        btn.addEventListener('click', () => {
          close();
          item.click?.();
        });
        list.append(btn);
      }
    }
    return list;
  }

  function showMenu(template, x, y) {
    close();
    return new Promise((resolve) => {
      const el = build(template, 0);
      el.classList.add('web-menu-root');
      document.body.append(el);
      // Keep it on screen.
      const rect = el.getBoundingClientRect();
      const left = Math.max(4, Math.min(x, window.innerWidth - rect.width - 4));
      const top = Math.max(4, Math.min(y, window.innerHeight - rect.height - 4));
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
      open = { root: el, resolve };
      el.addEventListener('pointerdown', (e) => e.preventDefault()); // keep the focus and selection where they are
      setTimeout(() => {
        document.addEventListener('pointerdown', onOutside, true);
        document.addEventListener('keydown', onKey, true);
        window.addEventListener('blur', close);
        window.addEventListener('resize', close);
      }, 0);
    });
  }

  root.WebMenu = { showMenu, close };
})(window);
