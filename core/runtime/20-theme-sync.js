/**
 * Part 20: Light/Dark Theme Mode Sync (Codex Pure White & Codex Dark)
 */
  const PRESETS = {
    CODEX_PURE_WHITE: 'codex-pure-white',
    CODEX_DARK: 'codex-dark'
  };
  const ALL_CUSTOM_PRESET_NAMES = new Set([...Object.values(PRESETS), 'onyx-dark']);
  let themeDisposed = false;

  function restoreThemeLocalStorageHooks() {
    if (window.__ag_preset_sync_timer) {
      try { clearTimeout(window.__ag_preset_sync_timer); } catch (e) {}
      window.__ag_preset_sync_timer = null;
    }
    const state = window.__ag_preset_ls_hook_state;
    if (state) {
      try {
        if (typeof localStorage !== 'undefined' && localStorage) {
          if (localStorage.getItem === state.wrappedGet) {
            if (state.hadOwnGet) {
              localStorage.getItem = state.rawOrigGet;
            } else {
              delete localStorage.getItem;
            }
          }
          if (localStorage.setItem === state.wrappedSet) {
            if (state.hadOwnSet) {
              localStorage.setItem = state.rawOrigSet;
            } else {
              delete localStorage.setItem;
            }
          }
        }
      } catch (e) {}
      window.__ag_preset_ls_hook_state = null;
    }
    window.__ag_preset_hook_installed = false;
  }

  window.__ag_restore_preset_ls_hooks = restoreThemeLocalStorageHooks;

  if (window.__ag_theme_mode_observer) {
    try { window.__ag_theme_mode_observer.disconnect(); } catch (e) {}
    window.__ag_theme_mode_observer = null;
  }

  function syncThemePreset() {
    if (themeDisposed || !ENABLED) return;
    if (MODULES.theme === false || !window.__ag_theme_sync_active) {
      document.documentElement.removeAttribute('data-ag-preset');
      document.documentElement.removeAttribute('data-ag-theme-mode');
      return;
    }
    try {
      const storedLight = Storage.prototype.getItem.call(localStorage, 'theme-preset-light');
      if (ALL_CUSTOM_PRESET_NAMES.has(storedLight)) {
        try { Storage.prototype.setItem.call(localStorage, 'theme-preset-light', 'Default Light'); } catch (e) {}
      }
      const storedDark = Storage.prototype.getItem.call(localStorage, 'theme-preset-dark');
      if (ALL_CUSTOM_PRESET_NAMES.has(storedDark)) {
        try { Storage.prototype.setItem.call(localStorage, 'theme-preset-dark', 'Default Dark'); } catch (e) {}
      }

      const bodyEl = document.body;
      const bodyExplicitDark = !!(
        bodyEl &&
        (bodyEl.classList.contains('dark') ||
          bodyEl.classList.contains('theme-dark') ||
          bodyEl.classList.contains('dark-theme'))
      );
      const bodyExplicitLight = !!(
        bodyEl &&
        (bodyEl.classList.contains('theme-light') ||
          bodyEl.classList.contains('light-theme') ||
          bodyEl.classList.contains('light'))
      );
      let storedThemeMode = null;
      try {
        storedThemeMode = Storage.prototype.getItem.call(localStorage, 'theme-mode');
      } catch (e) {}
      let isDark;
      if (IS_SWARM_PLUGIN_FRAME) {
        const hostMode = window.__ag_host_theme_mode;
        if (hostMode === 'dark' || hostMode === 'light') {
          isDark = hostMode === 'dark';
        } else {
          const docTheme = document.documentElement ? document.documentElement.getAttribute('data-theme') : '';
          isDark =
            docTheme === 'dark' ||
            bodyExplicitDark ||
            Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
        }
      } else {
        isDark = bodyExplicitDark
          ? true
          : bodyExplicitLight || storedThemeMode === 'light'
          ? false
          : storedThemeMode === 'dark'
          ? true
          : !!(document.documentElement && document.documentElement.style.colorScheme === 'dark');
      }

      const targetMode = isDark ? 'dark' : 'light';
      const targetPreset = isDark ? PRESETS.CODEX_DARK : PRESETS.CODEX_PURE_WHITE;

      const prevPreset = document.documentElement.getAttribute('data-ag-preset');
      if (prevPreset !== targetPreset) {
        document.documentElement.setAttribute('data-ag-preset', targetPreset);
      }
      const prevMode = document.documentElement.getAttribute('data-ag-theme-mode');
      if (prevMode !== targetMode || prevPreset !== targetPreset) {
        document.documentElement.setAttribute('data-ag-theme-mode', targetMode);
        if (IS_SWARM_PLUGIN_FRAME && document.documentElement) {
          document.documentElement.style.colorScheme = targetMode;
        }
        if (!IS_SWARM_PLUGIN_FRAME && typeof window.__agSyncHostThemeMode === 'function') {
          try {
            window.__agSyncHostThemeMode(targetMode);
          } catch (e) {}
        }
        try {
          const cs = getComputedStyle(document.body || document.documentElement);
          const sidebarBg = cs.getPropertyValue('--sidebar').trim() || (isDark ? '#232323' : '#F9F9F9');
          const fgColor = cs.getPropertyValue('--foreground').trim() || (isDark ? '#FFFFFF' : '#0D0D0D');
          window.electronNative?.setTitleBarOverlay?.({
            color: sidebarBg,
            symbolColor: fgColor
          });
        } catch (e) {}
      }
    } catch (e) {}
  }

  function setHostThemeMode(mode) {
    if (themeDisposed || !ENABLED || !window.__ag_theme_sync_active) return;
    if (mode !== 'dark' && mode !== 'light') return;
    window.__ag_host_theme_mode = mode;
    syncThemePreset();
  }

  window.__ag_sync_preset_fn = syncThemePreset;
  window.__ag_set_host_theme_mode = setHostThemeMode;

  if (MODULES.theme !== false) {
    window.__ag_theme_sync_active = true;
    if (DEFAULT_PRESET && window.__ag_last_boot_preset !== DEFAULT_PRESET) {
      window.__ag_last_boot_preset = DEFAULT_PRESET;
      try {
        Storage.prototype.setItem.call(localStorage, 'theme-color-flavor', DEFAULT_PRESET);
      } catch (e) {}
    }

    if (!window.__ag_preset_hook_installed) {
      try {
        if (
          typeof localStorage !== 'undefined' &&
          localStorage &&
          typeof localStorage.getItem === 'function' &&
          typeof localStorage.setItem === 'function' &&
          !localStorage.getItem.__agThemeWrapped &&
          !localStorage.setItem.__agThemeWrapped
        ) {
          const hadOwnGet = Object.prototype.hasOwnProperty.call(localStorage, 'getItem');
          const hadOwnSet = Object.prototype.hasOwnProperty.call(localStorage, 'setItem');
          const rawOrigGet = localStorage.getItem;
          const rawOrigSet = localStorage.setItem;
          const origGetItem = rawOrigGet.bind(localStorage);
          const origSetItem = rawOrigSet.bind(localStorage);

          const wrappedGet = function (key) {
            const val = origGetItem(key);
            if (!window.__ag_theme_sync_active) return val;
            if (key === 'theme-preset-light' && ALL_CUSTOM_PRESET_NAMES.has(val)) return 'Default Light';
            if (key === 'theme-preset-dark' && ALL_CUSTOM_PRESET_NAMES.has(val)) return 'Default Dark';
            return val;
          };
          wrappedGet.__agThemeWrapped = true;

          const wrappedSet = function (key, val) {
            if (!window.__ag_theme_sync_active) {
              origSetItem(key, val);
              return;
            }
            if (key === 'theme-preset-light' && ALL_CUSTOM_PRESET_NAMES.has(val)) val = 'Default Light';
            if (key === 'theme-preset-dark' && ALL_CUSTOM_PRESET_NAMES.has(val)) val = 'Default Dark';
            origSetItem(key, val);
            if (
              key === 'theme-preset-light' ||
              key === 'theme-preset-dark' ||
              key === 'theme-mode' ||
              key === 'theme-color-flavor'
            ) {
              if (window.__ag_preset_sync_timer) {
                try { clearTimeout(window.__ag_preset_sync_timer); } catch (e) {}
              }
              window.__ag_preset_sync_timer = setTimeout(() => {
                window.__ag_preset_sync_timer = null;
                if (window.__ag_theme_sync_active && typeof window.__ag_sync_preset_fn === 'function') {
                  window.__ag_sync_preset_fn();
                }
              }, 50);
            }
          };
          wrappedSet.__agThemeWrapped = true;

          localStorage.getItem = wrappedGet;
          localStorage.setItem = wrappedSet;
          window.__ag_preset_ls_hook_state = {
            hadOwnGet,
            hadOwnSet,
            rawOrigGet,
            rawOrigSet,
            wrappedGet,
            wrappedSet
          };
          window.__ag_preset_hook_installed = true;
        }
      } catch (e) {}
    }

    if (typeof MutationObserver !== 'undefined') {
      try {
        const modeObs = new MutationObserver(() => {
          if (!themeDisposed && window.__ag_theme_sync_active && typeof window.__ag_sync_preset_fn === 'function') {
            window.__ag_sync_preset_fn();
          }
        });
        if (document.body) modeObs.observe(document.body, { attributes: true, attributeFilter: ['class'] });
        if (document.documentElement) modeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
        window.__ag_theme_mode_observer = modeObs;
      } catch (e) {}
    }
  } else {
    window.__ag_theme_sync_active = false;
    restoreThemeLocalStorageHooks();
  }

  if (Array.isArray(window.__ag_cleanup_fns)) {
    window.__ag_cleanup_fns.push(() => {
      themeDisposed = true;
      window.__ag_theme_sync_active = false;
      restoreThemeLocalStorageHooks();
      if (window.__ag_theme_mode_observer) {
        try { window.__ag_theme_mode_observer.disconnect(); } catch (e) {}
        window.__ag_theme_mode_observer = null;
      }
      if (window.__ag_sync_preset_fn === syncThemePreset) {
        window.__ag_sync_preset_fn = null;
      }
      if (window.__ag_set_host_theme_mode === setHostThemeMode) {
        window.__ag_set_host_theme_mode = null;
      }
      if (window.__ag_restore_preset_ls_hooks === restoreThemeLocalStorageHooks) {
        window.__ag_restore_preset_ls_hooks = null;
      }
    });
  }

  syncThemePreset();
  window.__ag_patch_version = PATCH_VERSION;
