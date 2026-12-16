/**
 * Shared chrome for the docked lumo_box sidebar, rendered on both sides of
 * the proxy. The bar lives in a shadow DOM: host page styles cannot leak
 * in, so both hosts render it identical. Theme colors ride the host's
 * CSS custom properties, which do inherit through the boundary. Each
 * host enables the server actions via the host div's data-actions list.
 */

const svg = (paths: string): string =>
  `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

// Brand icons (Discord, Fluxer) are filled silhouettes touching the
// viewBox edges by design — overflow is visible-safe so they do not clip.

const NAV_ICON_LUMO = svg(
  '<circle cx="12" cy="13.5" r="6.5"/><path d="M6.8 9 5 3.5 9.8 6.8"/><path d="M17.2 9 19 3.5 14.2 6.8"/>',
);
export const NAV_ICON_ACCOUNT = svg(
  '<circle cx="12" cy="8" r="3.5"/><path d="M5 19.5c.8-3.2 3.5-5 7-5s6.2 1.8 7 5"/>',
);
export const NAV_ICON_SETTINGS = svg(
  '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.09a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0 .33-1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
);
export const NAV_ICON_LOGS = svg(
  '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M9 13h6M9 17h6"/>',
);
const NAV_ICON_RESTART = svg(
  '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><polyline points="21 3 21 8 16 8"/>',
);
const NAV_ICON_POWER = svg(
  '<path d="M12 3v8"/><path d="M6.3 6.5a8 8 0 1 0 11.4 0"/>',
);
const NAV_ICON_LOCK = svg(
  '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
);
const NAV_ICON_GITHUB = `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.54 9.54 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2z"/></svg>`;

/** Discord logo. */
const NAV_ICON_DISCORD = `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z"/></svg>`;

/** Fluxer flame logo. */
const NAV_ICON_FLUXER = `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M12 0c6.627 0 12 5.373 12 12s-5.373 12-12 12S0 18.627 0 12 5.373 0 12 0M8.79 12.471q-1.092 0-2.078.493-.975.493-1.586 1.575-.395.712-.52 1.726c-.078.626.448 1.135 1.079 1.135.645 0 1.128-.543 1.284-1.17q.133-.531.429-.844.568-.6 1.435-.6.58 0 1.061.289.482.279 1.254.954 1.178 1.038 2.078 1.51.9.46 1.993.461 1.093 0 2.079-.493.985-.492 1.596-1.575.404-.714.522-1.734c.072-.623-.455-1.127-1.083-1.127-.65 0-1.134.549-1.307 1.176a2.1 2.1 0 0 1-.382.774q-.535.665-1.468.665-.579 0-1.05-.279-.46-.29-1.264-.964-1.19-.996-2.09-1.479a4 4 0 0 0-1.982-.493M8.79 6q-1.092 0-2.078.493-.975.492-1.586 1.575-.395.712-.52 1.726c-.078.625.448 1.135 1.079 1.135.645 0 1.128-.543 1.284-1.17q.133-.533.429-.845.568-.6 1.435-.6.58 0 1.061.29.482.278 1.254.953 1.178 1.04 2.078 1.51.9.462 1.993.462t2.079-.493q.985-.493 1.596-1.575.404-.716.522-1.734c.072-.624-.455-1.127-1.083-1.127-.65 0-1.134.549-1.307 1.175a2.1 2.1 0 0 1-.382.775q-.535.664-1.468.664-.579 0-1.05-.278-.46-.29-1.264-.965-1.19-.996-2.09-1.478A4 4 0 0 0 8.79 6"/></svg>`;

export type NavAction =
  "theme" | "updates" | "accountswitch" | "restart" | "shutdown" | "lock";

export const NAV_ITEMS = [
  { id: "lumo", label: "Lumo webapp", href: "/", icon: NAV_ICON_LUMO },
  { id: "auth", label: "Account", href: "/auth", icon: NAV_ICON_ACCOUNT },
  { id: "config", label: "Settings", href: "/config", icon: NAV_ICON_SETTINGS },
] as const;

/** Logs renders inside the system group at the rail's bottom (with the
 * power actions) — it is box operation, not a primary destination. */
export const NAV_LOGS_ITEM = {
  id: "logs",
  label: "Logs",
  href: "/logs",
  icon: NAV_ICON_LOGS,
} as const;

export type NavActive =
  (typeof NAV_ITEMS)[number]["id"] | (typeof NAV_LOGS_ITEM)["id"];

const THEME_SUN =
  '<svg class="theme-icon-sun" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
const THEME_MOON =
  '<svg class="theme-icon-moon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 14.3A8.4 8.4 0 1 1 9.7 3 7 7 0 0 0 21 14.3z"/></svg>';
const THEME_MONITOR =
  '<svg class="theme-icon-monitor" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>';

const GITHUB_URL = "https://github.com/banter240/lumo-box";
const DISCORD_URL = "https://discord.gg/kxUsjHyxfT";
const FLUXER_URL = "https://fluxer.gg/t5LNln9X";

/** Refresh/update icon for the update chip. */
const NAV_ICON_UPDATE = svg(
  '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><polyline points="21 3 21 8 16 8"/><path d="M9 17V9"/><path d="M13 17v-4"/><path d="M17 17v-2"/>',
);

/** Labeled section headers in the rail, visible only when expanded
 * (the collapsed 52px rail shows icons only). */
const NAV_GROUP_LABELS: Record<string, string> = {
  webapp: "In this app",
  community: "Community",
  system: "System",
};

/** Server actions per host. Every host gets the SAME set — only the
 * active item is highlighted. Items are grouped into labeled sections
 * so the rail scans in blocks; empty groups render nothing. */
function actionsMarkup(actions: NavAction[]): string {
  const groups: { key: string; items: string[] }[] = [];
  const push = (key: string, ...items: string[]) => {
    const have = items.filter(Boolean);
    if (have.length) groups.push({ key, items: have });
  };

  const switcher: string[] = [];
  if (actions.includes("accountswitch")) {
    // Populated by the get_account_list bridge command; switching calls
    // set_active_account, which broadcasts so all tabs re-sign-in.
    switcher.push(
      `<button type="button" class="box-nav-item box-nav-chip" id="accountChip" hidden aria-label="Switch account" title="Switch account">${NAV_ICON_ACCOUNT}<span class="box-nav-label">Switch account</span></button>`,
    );
  }
  push("webapp", ...switcher);
  push(
    "community",
    `<a class="box-nav-item" href="${GITHUB_URL}" target="_blank" rel="noopener noreferrer" aria-label="GitHub" title="GitHub">${NAV_ICON_GITHUB}<span class="box-nav-label">GitHub</span></a>`,
    `<a class="box-nav-item" href="${DISCORD_URL}" target="_blank" rel="noopener noreferrer" aria-label="Discord" title="Discord">${NAV_ICON_DISCORD}<span class="box-nav-label">Discord</span></a>`,
    `<a class="box-nav-item" href="${FLUXER_URL}" target="_blank" rel="noopener noreferrer" aria-label="Fluxer" title="Fluxer">${NAV_ICON_FLUXER}<span class="box-nav-label">Fluxer</span></a>`,
  );
  // System group: box operation surfaces. Logs leads (highest-affinity
  // link), then updates, theme, and the power actions.
  const system: string[] = [
    `<a class="box-nav-item" data-id="${NAV_LOGS_ITEM.id}" href="${NAV_LOGS_ITEM.href}" title="${NAV_LOGS_ITEM.label}">${NAV_LOGS_ITEM.icon}<span class="box-nav-label">${NAV_LOGS_ITEM.label}</span></a>`,
  ];
  if (actions.includes("updates")) {
    system.push(
      `<button type="button" class="box-nav-item box-nav-chip" id="updateChip" aria-label="Updates" title="Updates">${NAV_ICON_UPDATE}<span class="box-nav-label">Updates</span></button>`,
    );
  }
  if (actions.includes("theme")) {
    system.push(
      '<button type="button" class="box-nav-item" id="themeToggle" aria-label="Toggle theme"></button>',
    ); // label comes from the theme binding
  }
  if (actions.includes("restart")) {
    system.push(
      `<button type="button" class="box-nav-item" id="uiRestartBtn" aria-label="Restart server" title="Restart server">${NAV_ICON_RESTART}<span class="box-nav-label">Restart</span></button>`,
    );
  }
  if (actions.includes("shutdown")) {
    system.push(
      `<button type="button" class="box-nav-item box-nav-danger" id="uiShutdownBtn" aria-label="Shut down server" title="Shut down server">${NAV_ICON_POWER}<span class="box-nav-label">Shutdown</span></button>`,
    );
  }
  if (actions.includes("lock")) {
    system.push(
      `<button type="button" class="box-nav-item" id="uiLockBtn" aria-label="Lock web UI" title="Lock web UI (clear the unlock cookie)">${NAV_ICON_LOCK}<span class="box-nav-label">Lock</span></button>`,
    );
  }
  push("system", ...system);

  // Separator + label + items per group; the label only reads when
  // expanded.
  return groups
    .map(
      (g) =>
        `  <div class="box-nav-sep"></div>\n  <div class="box-nav-group" data-group="${g.key}"><span class="box-nav-group-label">${NAV_GROUP_LABELS[g.key]}</span></div>\n  ${g.items.join("\n  ")}`,
    )
    .join("\n  ");
}

function buildMarkup(actions: NavAction[]): string {
  const [webappItem, ...manageItems] = NAV_ITEMS;
  return `<nav id="box-nav" aria-label="Box navigation">
  <button type="button" id="box-nav-toggle" aria-label="Toggle navigation"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg><span class="box-nav-label">Box</span></button>
  ${[webappItem, ...manageItems]
    .map((item, idx) =>
      idx === 0
        ? // Webapp stands alone at the top — a separator, not a label,
          // divides it from the management block below.
          `<a class="box-nav-item" data-id="${item.id}" href="${item.href}">${item.icon}<span class="box-nav-label">${item.label}</span></a>\n  <div class="box-nav-sep"></div>`
        : `<a class="box-nav-item" data-id="${item.id}" href="${item.href}">${item.icon}<span class="box-nav-label">${item.label}</span>${
            // The Account item doubles as the session-status indicator.
            item.id === "auth" ? '<span class="box-nav-dot" hidden></span>' : ""
          }</a>`,
    )
    .join("\n  ")}
  ${actionsMarkup(actions)}
</nav>`;
}

const NAV_SHADOW_CSS = `
:host { position: fixed; left: 0; top: 0; bottom: 0; z-index: 900;
  width: 52px; display: flex; flex-direction: column; gap: 2px; padding: 10px 8px;
  box-sizing: border-box; overflow: hidden; transition: width .16s ease;
  background: var(--card, #1d1a26); border-right: 1px solid var(--line, #3b364a);
  font-family: system-ui, sans-serif; font-size: 14px; }
/* Webapp host: the app owns the page; the nav follows the app theme via
   data-navtheme set by the observer in buildMountJs (desktop theme.ts
   pattern). Explicit palettes instead of inherited vars, which the app
   page does not define. */
:host([data-navtheme="light"]) { --card: #f5f4f8; --line: #d8d5e0; --muted: #6d6883; --purple: #6d4aff; --purple-soft: rgba(109,74,255,.14); }
:host([data-navtheme="dark"]) { --card: #1d1a26; --line: #3b364a; --muted: #a39eb8; --purple: #8b7cff; --purple-soft: rgba(139,124,255,.18); }
:host(.expanded) { width: 200px; }
nav { display: contents; }
.box-nav-item, #box-nav-toggle {
  display: flex; align-items: center; gap: 12px; padding: 10px 12px; border-radius: 10px;
  border: 0; background: none; color: var(--muted, #a39eb8); text-decoration: none;
  font: 500 14px/1.2 system-ui, sans-serif; white-space: nowrap; cursor: pointer; text-align: left; }
.box-nav-item:hover, #box-nav-toggle:hover { background: var(--purple-soft, rgba(139,124,255,.18)); color: var(--purple, #8b7cff); }
.box-nav-item.active { background: var(--purple-soft, rgba(139,124,255,.18)); color: var(--purple, #8b7cff); }
.box-nav-item.box-nav-danger:hover { background: rgba(255,80,80,.18); color: #ff6b6b; }
.box-nav-chip { font-size: 12px; padding: 8px 10px; overflow: hidden; text-overflow: ellipsis; }
.box-nav-chip .box-nav-label { text-overflow: ellipsis; }
.box-nav-chip.ready { color: var(--purple, #8b7cff); }
.box-nav-chip.err { color: #ff6b6b; }
/* Account switcher popup (multi-account): anchored above the chip. */
#box-acct-menu { position: fixed; z-index: 2147483647; min-width: 200px; max-width: 320px;
  max-height: 60vh; overflow: auto; padding: 6px; border-radius: 10px;
  background: var(--card, #1d1a26); border: 1px solid var(--line, #3b364a);
  box-shadow: 0 8px 28px rgba(0,0,0,.4); font: 500 13px/1.3 system-ui, sans-serif; }
#box-acct-menu button { display: flex; width: 100%; align-items: center; justify-content: space-between;
  gap: 8px; padding: 8px 10px; border: 0; border-radius: 8px; background: none; color: var(--muted, #a39eb8);
  font: inherit; text-align: left; cursor: pointer; }
#box-acct-menu button:hover { background: var(--purple-soft, rgba(139,124,255,.18)); color: var(--purple, #8b7cff); }
#box-acct-menu .box-acct-active { color: var(--purple, #8b7cff); font-weight: 650; }
svg { width: 18px; height: 18px; flex: none; }
/* Session-status dot on the Account item: a BADGE pinned to the item's
   top-right corner — visible in BOTH rail states (collapsed 52px shows
   only icons, so an in-flow dot would be pushed out or squashed by the
   hidden label's flex row). Green ok / red bad, same poll as before. */
.box-nav-dot { position: absolute; top: 6px; right: 6px; width: 8px; height: 8px;
  border-radius: 50%; flex: none; background: var(--muted, #a39eb8);
  border: 1.5px solid var(--card, #1d1a26); box-sizing: content-box; }
.box-nav-item[data-id="auth"] { position: relative; }
.box-nav-dot.ok { background: #2ecc71; box-shadow: 0 0 6px rgba(46,204,113,.5); }
.box-nav-dot.bad { background: #ff6b6b; box-shadow: 0 0 6px rgba(255,107,107,.5); }
/* Collapsed rail (52px): a merely-transparent label still claims flex
   width and pushes the icon half-off the rail, so kill it entirely. */
:host(:not(.expanded)) .box-nav-label { display: none; }
:host(:not(.expanded)) .box-nav-item,
:host(:not(.expanded)) #box-nav-toggle { gap: 0; padding-left: 0; padding-right: 0; justify-content: center; }
.box-nav-label { opacity: 0; transition: opacity .12s; font: inherit; }
:host(.expanded) .box-nav-label { opacity: 1; }
/* Expanded restores the padded, left-aligned row (labels visible). */
:host(.expanded) .box-nav-item,
:host(.expanded) #box-nav-toggle { gap: 12px; padding-left: 12px; padding-right: 12px; justify-content: flex-start; }
#box-nav-toggle svg { transition: transform .16s ease; }
:host(.expanded) #box-nav-toggle svg { transform: rotate(180deg); }
.box-nav-sep { height: 1px; margin: 6px 4px; background: var(--line, #3b364a); flex: none; }
.box-nav-group { display: none; align-items: center; height: 14px; padding: 0 12px; flex: none; }
:host(.expanded) .box-nav-group { display: flex; }
.box-nav-group-label { font: 700 10px/1 system-ui, sans-serif; letter-spacing: .08em; text-transform: uppercase; color: var(--muted, #a39eb8); white-space: nowrap; }
button.box-nav-item { width: 100%; }
`;

/** Bindings for the action buttons, run inside the shadow root. Theme is
 * global (documentElement); the chips and power actions talk to the same
 * endpoints the page header buttons always used. */
const ACTION_BINDINGS = `(function(sr,h){
function $(id){return sr.getElementById(id);}
var toast=function(msg,ok){var c=document.getElementById('toast-container');if(!c){ok?console.log(msg):console.warn(msg);return;}var el=document.createElement('div');el.className='toast '+(ok?'ok':'err');el.textContent=msg;el.title='Click to copy, then close';var gone=false;function bye(){if(gone)return;gone=true;el.style.opacity='0';el.style.transform='translateX(100%)';setTimeout(function(){el.remove();},300);}el.addEventListener('click',function(){try{navigator.clipboard.writeText(msg);}catch(e){}bye();});c.appendChild(el);if(ok)setTimeout(bye,4500);};window.__ltToast=window.__ltToast||toast;
(function(){var btn=$('themeToggle');if(!btn)return;btn.innerHTML='${THEME_SUN}${THEME_MOON}${THEME_MONITOR}<span class="box-nav-label">Theme</span>';var isAppHost=h.getAttribute('data-active')==='lumo';function appKey(){try{var seg=location.pathname.split('/');for(var i=0;i<seg.length;i++){if(seg[i]==='u'&&seg[i+1]){return 'lumo-settings:'+seg[i+1];}}return 'lumo-settings';}catch(e){return 'lumo-settings';}}function readApp(){try{var raw=localStorage.getItem(appKey());return raw?JSON.parse(raw):{};}catch(e){return {};}}function writeApp(o){try{localStorage.setItem(appKey(),JSON.stringify(o));}catch(e){}}function icons(mode){var sun=btn.querySelector('.theme-icon-sun');var moon=btn.querySelector('.theme-icon-moon');var mon=btn.querySelector('.theme-icon-monitor');if(sun)sun.style.display=mode==='light'?'':'none';if(moon)moon.style.display=mode==='dark'?'':'none';if(mon)mon.style.display=mode==='system'?'':'none';}if(isAppHost){/* The app owns its theme via its E2E-encrypted SERVER user
settings. Drive them through the lumo_box bridge (same write path as the
app's own Appearance UI: decrypt -> patch theme -> encrypt -> PUT),
then reload — the app boots with the new server-side mode.
Two-state light<->dark on purpose: 'system' resolves like the current
mode whenever the OS matches (a felt no-op); it stays settable in the
app's own Appearance settings. */
function paintApp(){var o=readApp();var cur=o.mode===1?'dark':(o.mode===2?'light':'system');/* Icon of what clicking switches TO (GitHub-style): light -> dark -> system, so every step is visibly different even when 'system' resolves to the current palette. */var order=['light','dark','system'];var target=order[(order.indexOf(cur)+1)%3];icons(target);var txt=target==='light'?'Switch to light mode':(target==='dark'?'Switch to dark mode':'Theme: follow system');btn.setAttribute('aria-label',txt);btn.title=txt;}paintApp();btn.addEventListener('click',function(){var o=readApp();var cur=o.mode===1?'dark':(o.mode===2?'light':'system');var order=['light','dark','system'];var next=order[(order.indexOf(cur)+1)%3];btn.disabled=true;btn.style.opacity='0.5';var inv=window.__TAURI_INTERNALS__&&window.__TAURI_INTERNALS__.invoke;var call=inv?window.__TAURI_INTERNALS__.invoke('set_web_theme',{mode:next}):Promise.reject(new Error('no bridge'));call.then(function(){location.reload();}).catch(function(e){btn.disabled=false;btn.style.opacity='';var t=window.__ltToast;t&&t('Theme change failed: are you signed in?',false);});});return;}var LS_KEY='lumo-box-mode';function modeKey(v){return v==='light'||v==='dark'||v==='system'?v:null;}function readMode(){try{var v=localStorage.getItem(LS_KEY);return modeKey(v)||'system';}catch(e){return 'system';}}function sysDark(){try{return matchMedia('(prefers-color-scheme: dark)').matches;}catch(e){return false;}}function resolve(m){return m==='system'?(sysDark()?'dark':'light'):m;}function paint(){var mode=readMode();icons(mode);var txt=mode==='light'?'Light mode':(mode==='dark'?'Dark mode':'Theme: follow system');btn.setAttribute('aria-label',txt);btn.title=txt;}function apply(mode,persist){document.documentElement.setAttribute('data-theme',resolve(mode));if(persist!==false){try{localStorage.setItem(LS_KEY,mode);}catch(e){}}paint();}var cur=readMode();if(document.documentElement.getAttribute('data-theme')!==resolve(cur)){document.documentElement.setAttribute('data-theme',resolve(cur));}paint();try{matchMedia('(prefers-color-scheme: dark)').addEventListener('change',function(){if(readMode()==='system')apply('system',false);});}catch(e){}btn.addEventListener('click',function(){var order=['light','dark','system'];var next=order[(order.indexOf(readMode())+1)%3];apply(next);});})();
(function(){var btn=$('uiLockBtn');if(!btn)return;btn.addEventListener('click',function(){var f=document.createElement('form');f.method='post';f.action='/ui-logout';document.body.appendChild(f);f.submit();});})();
(function(){var btn=$('uiRestartBtn');if(!btn)return;btn.addEventListener('click',function(){if(btn.disabled)return;if(!confirm('Restart the server now?'))return;btn.disabled=true;btn.style.opacity='0.5';fetch('/v1/restart',{method:'POST'}).catch(function(){}).then(function(){var tries=0;(function poll(){tries++;if(tries>60){alert('Server did not come back. Docker should restart it; if you started it by hand, start it again, then press F5.');return;}setTimeout(function(){fetch('/health',{cache:'no-store'}).then(function(r){if(r.ok){location.reload();}else{poll();}}).catch(function(){poll();});},500);})();});});})();
(function(){var btn=$('uiShutdownBtn');if(!btn)return;btn.addEventListener('click',function(){if(btn.disabled)return;if(!confirm('Shut the server down NOW?\\nIt will NOT come back on its own: no process respawns, scheduled runs stop, and the web app goes offline until you start lumo_box again by hand (or Docker recreates the container).'))return;btn.disabled=true;btn.style.opacity='0.5';toast('Shutting down…',true);fetch('/v1/shutdown',{method:'POST'}).catch(function(){}).then(function(){var tries=0;(function poll(){tries++;if(tries>8){document.title='(offline) '+document.title;alert('Server is down. Start lumo_box again to use it, then reload this page.');return;}setTimeout(function(){fetch('/health',{cache:'no-store'}).then(function(){poll();}).catch(function(){poll();});},750);})();});});})();
(function(){var item=sr.querySelector('.box-nav-item[data-id="auth"]');var dot=item?item.querySelector('.box-nav-dot'):null;if(!item||!dot)return;dot.hidden=false;var was=null;function poll(){fetch('/health',{cache:'no-store'}).then(function(r){return r.ok?r.json():null;}).then(function(d){var valid=!!(d&&d.auth&&d.auth.valid);dot.classList.toggle('ok',valid);dot.classList.toggle('bad',!valid);item.title=valid?'Signed in':'Not signed in';if(was===true&&!valid)toast('Signed out — waiting for authentication',false);was=valid;}).catch(function(){dot.classList.remove('ok');dot.classList.add('bad');item.title='No server';});}poll();setInterval(poll,5000);})();
(function(){var chip=$('accountChip');if(!chip)return;var inv=null;try{inv=window.__TAURI_INTERNALS__&&window.__TAURI_INTERNALS__.invoke;}catch(e){}if(!inv){return;}var label=chip.querySelector('.box-nav-label');var menu=null;function hideMenu(){if(menu){menu.remove();menu=null;}}function setText(t){chip.title=t;if(label){label.textContent=t;}}function paint(accounts){if(!accounts||!accounts.length){chip.hidden=true;hideMenu();return;}chip.hidden=false;var active=null;for(var i=0;i<accounts.length;i++){if(accounts[i].isActive){active=accounts[i];break;}}setText(active?(active.label||'Account'):'Account');}function load(){inv('get_account_list').then(function(d){var accounts=(d&&d.accounts)||[];if(!accounts.length){chip.hidden=true;return;}chip.hidden=false;paint(accounts);}).catch(function(){chip.hidden=true;});}function placeMenu(rect){menu.style.left=Math.max(8,rect.left)+'px';menu.style.bottom=(window.innerHeight-rect.top+8)+'px';}function showMenu(){inv('get_account_list').then(function(d){var accounts=(d&&d.accounts)||[];if(accounts.length<2){if(window.__ltToast&&accounts.length<2){window.__ltToast('Add another account at /auth to switch',false);}return;}hideMenu();menu=document.createElement('div');menu.id='box-acct-menu';for(var i=0;i<accounts.length;i++){(function(acct){var b=document.createElement('button');b.type='button';if(acct.isActive){b.className='box-acct-active';}var nm=document.createElement('span');nm.textContent=acct.label||acct.id;b.appendChild(nm);if(acct.isActive){var mk=document.createElement('span');mk.textContent='✓';b.appendChild(mk);}else{b.addEventListener('click',function(){if(menu){menu.remove();menu=null;}setText('Switching…');inv('set_active_account',{accountId:acct.id}).then(function(){window.location.href='/webapp-signin/auto';}).catch(function(err){setText(acct.label||'Account');window.__ltToast&&window.__ltToast('Switch failed: '+(err&&err.message?err.message:String(err)),false);});});}menu.appendChild(b);})(accounts[i]);}document.body.appendChild(menu);placeMenu(chip.getBoundingClientRect());});}chip.addEventListener('click',function(){if(menu){hideMenu();return;}showMenu();});document.addEventListener('click',function(ev){if(menu&&!menu.contains(ev.target)&&ev.target!==chip&&!chip.contains(ev.target)){hideMenu();}});window.addEventListener('resize',hideMenu);load();})();
(function(){var chip=$('updateChip');if(!chip)return;var label=chip.querySelector('.box-nav-label');function setText(t){if(label){label.textContent=t;}else{chip.textContent=t;}}var info=null;var busy=false;function paint(){chip.disabled=busy;chip.classList.toggle('ready',!!(info&&info.available));if(busy){setText('Checking…');return;}if(info&&info.available){var verb=info.action==='update'?'Update to ':'Switch to ';setText(verb+(info.latest||''));chip.title=info.canApply?(info.applyHint||'Apply the update'):(info.applyHint||'Cannot apply from this page');return;}if(info&&info.error){setText('Updates');chip.title=info.error+' — click to check again';return;}setText('Up to date');chip.title=(info&&info.current?'Running '+info.current+'. ':'')+'Click to check again';}function check(force){if(busy)return;busy=true;paint();var url=force?'/v1/update?refresh=1':'/v1/update';fetch(url,{cache:'no-store'}).then(function(r){return r.json();}).then(function(d){info=d;busy=false;paint();if(force&&info&&!info.available&&!info.error)toast('Up to date ('+(info.current||'?')+')',true);if(force&&info&&info.error)toast(info.error,false);}).catch(function(err){busy=false;info={error:err.message||'Update check failed'};paint();if(force)toast(info.error,false);});}function apply(){var latest=(info&&info.latest)||'the new image';if(!confirm('Update to '+latest+' and restart this server now? Chat pauses until it is back.'))return;applyPost();}function forceRebuild(){var cur=(info&&info.current)||'the current version';if(!confirm('Force re-pull '+cur+' and recreate this container now? Skips the version check.'))return;applyPost('?force=1');}function applyPost(q){busy=true;setText('Updating…');chip.disabled=true;fetch('/v1/update'+(q||''),{method:'POST'}).then(function(r){return r.json().then(function(d){if(!r.ok)throw new Error(d.message||d.error||'Update failed');return d;});}).then(function(){var tries=0;(function poll(){tries++;if(tries>360){location.reload();return;}setTimeout(function(){fetch('/health',{cache:'no-store'}).then(function(r){if(r.ok){location.reload();}else{poll();}}).catch(function(){poll();});},500);})();}).catch(function(err){toast(err.message||'Update failed',false);busy=false;paint();});}chip.addEventListener('click',function(ev){if(busy)return;if(ev.shiftKey){if(info&&!info.available&&!info.error){forceRebuild();}else{check(true);}return;}if(info&&info.available&&info.canApply)apply();else if(info&&info.available)toast(info.applyHint||'Cannot apply from this page',false);else check(true);});check(false);})();
})(sr,h);`;

/** Runs on both hosts verbatim: builds the shadow root, highlights the
 * active item from data-active, mounts the actions listed in
 * data-actions, and owns the toggle. */
function buildMountJs(markup: string): string {
  return `(function(){var h=document.getElementById('box-nav-host');if(!h||h.__boxNav)return;h.__boxNav=1;var sr=h.attachShadow({mode:'open'});sr.innerHTML=${JSON.stringify(`<style>${NAV_SHADOW_CSS}</style>${markup}`).replace(/</g, "\\u003c")};var btn=sr.getElementById('box-nav-toggle');var active=h.getAttribute('data-active');if(active){var el=sr.querySelector('.box-nav-item[data-id="'+active+'"]');if(el)el.classList.add('active');}(function(){if(h.getAttribute('data-active')!=='lumo')return;function sniff(){var dark=document.getElementById('lumo-dark-theme');var light=document.getElementById('lumo-light-theme');var t=dark?'dark':(light?'light':(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'));h.setAttribute('data-navtheme',t);}sniff();new MutationObserver(sniff).observe(document.body,{attributes:true,attributeFilter:['id'],childList:true,subtree:false});})();(function(){if(h.getAttribute('data-webapp')!=='off')return;var link=sr.querySelector('.box-nav-item[data-id="lumo"]');if(!link)return;link.title='The web app is disabled — click to open the settings page and enable it';link.addEventListener('click',function(ev){ev.preventDefault();var toast=window.__ltToast;if(toast)toast('Webapp is disabled — enable it on the settings page',false);location.href='/config';});})();var expanded=false;try{expanded=localStorage.getItem('box-nav-expanded')==='1';}catch(e){}function paint(){h.classList.toggle('expanded',expanded);document.body.classList.toggle('box-nav-expanded',expanded);}paint();btn.addEventListener('click',function(){expanded=!expanded;paint();try{localStorage.setItem('box-nav-expanded',expanded?'1':'0');}catch(e){}});(function(){var actions=(h.getAttribute('data-actions')||'').split(' ').filter(Boolean);var nodes=sr.querySelectorAll('[id]');for(var i=0;i<nodes.length;i++){var id=nodes[i].id;if(nodes[i].tagName!=='BUTTON')continue;if(id==='box-nav-toggle')continue;if(id==='updateChip'&&actions.indexOf('updates')===-1){nodes[i].remove();continue;}if(id==='accountChip'&&actions.indexOf('accountswitch')===-1){nodes[i].remove();continue;}if(id==='themeToggle'&&actions.indexOf('theme')===-1){nodes[i].remove();continue;}if(id==='uiRestartBtn'&&actions.indexOf('restart')===-1){nodes[i].remove();continue;}if(id==='uiShutdownBtn'&&actions.indexOf('shutdown')===-1){nodes[i].remove();continue;}if(id==='uiLockBtn'&&actions.indexOf('lock')===-1){nodes[i].remove();continue;}}${ACTION_BINDINGS}})();})();`;
}

const FULL_ACTIONS: NavAction[] = [
  "theme",
  "updates",
  "accountswitch",
  "restart",
  "shutdown",
  "lock",
];

/** Box pages (/auth, /config, /logs): everything, minus lock on loopback.
 * `webappOn` reflects the live config so the nav can route the webapp item
 * to the settings page (with a hint toast) while it is disabled. */
export function renderNavHost(
  active?: NavActive,
  localUi?: boolean,
  webappOn?: boolean,
): string {
  // The account switcher belongs to the proxied web app (Tauri bridge,
  // get_account_list). Box pages manage accounts on /auth — a "Switch
  // account" chip in the nav would be a dead control duplicating it.
  // localUi only strips `lock`; remote box pages KEEP lock but never
  // get the switcher.
  const actions = FULL_ACTIONS.filter(
    (a) => a !== "accountswitch" && !(localUi && a === "lock"),
  );
  return `<div id="box-nav-host" data-actions="${actions.join(" ")}"${active ? ` data-active="${active}"` : ""} data-webapp="${webappOn === false ? "off" : "on"}"></div>`;
}

/** The proxied web app: same bar minus `lock` (always a local session),
 * plus the account switcher. The theme toggle writes the app's
 * E2E-encrypted server user settings via set_web_theme. */
export function renderWebappNavHost(): string {
  const actions = [
    ...FULL_ACTIONS.filter((a) => a !== "lock"),
    "accountswitch" as NavAction,
  ];
  return `<div id="box-nav-host" data-active="lumo" data-actions="${actions.join(" ")}"></div>`;
}

export function navMountJs(): string {
  return buildMountJs(buildMarkup(FULL_ACTIONS));
}

export const NAV_MOUNT_JS = navMountJs();
