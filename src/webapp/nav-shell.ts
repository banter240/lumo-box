/**
 * Shared chrome for the docked lumo_box sidebar, rendered on both sides of
 * the proxy. The bar lives in a shadow DOM: host page styles cannot leak
 * in, so both hosts render it identical. Theme colors ride the host's
 * CSS custom properties, which do inherit through the boundary. Each
 * host enables the server actions via the host div's data-actions list.
 */

import { toastImplJs } from "./toast-inline.js";
import { reloadWhenHealthyJs } from "./health-poll-js.js";

const svg = (paths: string): string =>
  `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

// Brand icons (Discord, Fluxer) are filled silhouettes touching the
// viewBox edges by design — overflow is visible-safe so they do not clip.
// The Lumo mark is a filled, multi-color logo with a 25x27 viewBox, not a
// stroke icon; its CSS sizes it like the others.

// Lumo mark (same asset as the desktop app's sidebar logo; both projects
// are GPL-3.0). Filled shapes, not the stroke icon set.
const NAV_ICON_LUMO = `<svg viewBox="0 0 25 27" fill="none" aria-hidden="true"><path d="M19.6885 21.6606C19.6885 22.0579 19.4343 22.4151 19.057 22.5369C16.2435 23.4466 13.5759 23.5657 12.3906 23.5657C10.8828 23.5657 8.32486 23.4225 5.73882 22.6332C5.35218 22.5155 5.0913 22.1556 5.0913 21.7516V19.168H19.6885V21.6619V21.6606Z" fill="#4129A3"/><path d="M12.3953 26.8441C11.2993 26.8441 10.4108 25.9556 10.4108 24.8596C10.4108 23.7635 11.2993 22.875 12.3953 22.875C13.4914 22.875 14.3799 23.7635 14.3799 24.8596C14.3799 25.9556 13.4914 26.8441 12.3953 26.8441Z" fill="#FFAC2E"/><path d="M12.3945 23.9492C12.0535 23.9494 11.7773 24.2263 11.7773 24.5674C11.7775 24.804 11.912 25.0067 12.1074 25.1104V25.5322C12.1075 25.6903 12.2355 25.8181 12.3936 25.8184C12.5518 25.8184 12.6806 25.6904 12.6807 25.5322V25.1113C12.8771 25.008 13.0126 24.8048 13.0127 24.5674C13.0127 24.2262 12.7357 23.9492 12.3945 23.9492Z" fill="#372580"/><path d="M23.0596 8.55336L16.1669 3.01975L20.4333 0.221878C21.2938 -0.333373 22.4395 0.209719 22.553 1.22701L23.0582 8.55336H23.0596Z" fill="#6D4AFF"/><path d="M1.47548 8.55336L8.36816 3.01975L4.10178 0.221878C3.2412 -0.333373 2.09558 0.209719 1.98209 1.22701L1.47683 8.55336H1.47548Z" fill="#6D4AFF"/><path d="M4.66043 3.35725L6.08301 4.27187L3.76338 5.83089L4.04438 3.64366C4.08221 3.3505 4.41185 3.19784 4.65908 3.35725H4.66043Z" fill="#4A2DC5"/><path d="M19.8774 3.35725L18.4548 4.27187L20.7744 5.83089L20.4934 3.64366C20.4556 3.3505 20.1259 3.19784 19.8787 3.35725H19.8774Z" fill="#4A2DC5"/><path d="M-9.34601e-05 13.6223C-9.34601e-05 19.2585 6.68853 21.2674 12.268 21.2674C17.172 21.2674 24.5361 19.2585 24.5361 13.6223C24.5361 7.98608 19.0431 2.28906 12.268 2.28906C5.49293 2.28906 -9.34601e-05 7.98608 -9.34601e-05 13.6223Z" fill="#6D4AFF"/><path d="M13.876 15.6484C13.4275 15.6484 13.0654 16.0119 13.0654 16.459" stroke="white" stroke-width="0.337741" stroke-miterlimit="10" stroke-linecap="round"/><path d="M12.249 15.6484C12.6975 15.6484 13.0596 16.0119 13.0596 16.459" stroke="white" stroke-width="0.337741" stroke-miterlimit="10" stroke-linecap="round"/><path d="M17.7777 9.24609C20.1271 8.40173 21.8334 9.7473 22.5291 10.4579C22.7683 10.7024 22.8925 11.0402 22.8642 11.382C22.7858 12.352 22.3386 14.4028 20.015 15.2755C17.6602 16.1212 15.9701 14.827 15.2852 14.1447C15.0515 13.9124 14.9312 13.5895 14.9515 13.2612C15.0136 12.2777 15.4257 10.1296 17.7777 9.24609Z" fill="white"/><path d="M14.9329 13.2404C15.0869 12.2907 15.4557 11.4031 16.0583 10.7303C17.2606 9.40769 19.3033 8.8673 20.9731 9.559C21.3906 9.73193 21.7918 9.96565 22.1552 10.2561C22.5322 10.5304 22.8456 10.8924 22.8888 11.3815C22.9834 10.8789 22.6997 10.3939 22.3552 10.0427C22.0188 9.68059 21.6216 9.36581 21.1731 9.13209C19.814 8.39311 18.0847 8.57684 16.8013 9.39824C15.5071 10.1778 14.7559 11.78 14.9329 13.2404Z" fill="#372480"/><path d="M8.20378 9.24609C5.85443 8.40173 4.14814 9.7473 3.45239 10.4579C3.21327 10.7024 3.08898 11.0402 3.11735 11.382C3.19571 12.352 3.64288 14.4028 5.96656 15.2755C8.32132 16.1212 10.0114 14.827 10.6963 14.1447C10.9301 13.9124 11.0503 13.5895 11.03 13.2612C10.9679 12.2777 10.5558 10.1296 8.20378 9.24609Z" fill="white"/><path d="M11.0495 13.2404C11.2265 11.7814 10.4754 10.1778 9.18114 9.39824C7.89906 8.57684 6.16846 8.39311 4.80937 9.13209C4.36085 9.36581 3.96366 9.68059 3.62727 10.0427C3.28277 10.3926 2.99907 10.8789 3.09363 11.3815C3.13687 10.8924 3.44894 10.5317 3.82721 10.2561C4.19063 9.967 4.59187 9.73193 5.00932 9.559C6.67913 8.8673 8.72181 9.40769 9.92418 10.7303C10.5267 11.4031 10.8955 12.2907 11.0495 13.2404Z" fill="#372480"/><path d="M8.16 14.6435C7.54669 14.6435 7.0495 13.6915 7.0495 12.5171C7.0495 11.3427 7.54669 10.3906 8.16 10.3906C8.77332 10.3906 9.27051 11.3427 9.27051 12.5171C9.27051 13.6915 8.77332 14.6435 8.16 14.6435Z" fill="#4129A3"/><path opacity="0.7" d="M7.34336 11.5418C7.06431 11.5418 6.8381 11.3156 6.8381 11.0365C6.8381 10.7575 7.06431 10.5312 7.34336 10.5312C7.62241 10.5312 7.84863 10.7575 7.84863 11.0365C7.84863 11.3156 7.62241 11.5418 7.34336 11.5418Z" fill="white"/><path d="M19.7069 14.6435C19.0936 14.6435 18.5964 13.6915 18.5964 12.5171C18.5964 11.3427 19.0936 10.3906 19.7069 10.3906C20.3202 10.3906 20.8174 11.3427 20.8174 12.5171C20.8174 13.6915 20.3202 14.6435 19.7069 14.6435Z" fill="#4129A3"/><path opacity="0.7" d="M18.8902 11.5418C18.6112 11.5418 18.385 11.3156 18.385 11.0365C18.385 10.7575 18.6112 10.5312 18.8902 10.5312C19.1693 10.5312 19.3955 10.7575 19.3955 11.0365C19.3955 11.3156 19.1693 11.5418 18.8902 11.5418Z" fill="white"/></svg>`;
export const NAV_ICON_ACCOUNT = svg(
  '<circle cx="12" cy="8" r="3.5"/><path d="M5 19.5c.8-3.2 3.5-5 7-5s6.2 1.8 7 5"/>',
);
export const NAV_ICON_SETTINGS = svg(
  '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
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

export type NavAction = "theme" | "updates" | "restart" | "shutdown" | "lock";

export const NAV_ITEMS = [
  { id: "lumo", label: "Lumo webapp", href: "/", icon: NAV_ICON_LUMO },
  { id: "auth", label: "Account", href: "/account", icon: NAV_ICON_ACCOUNT },
  { id: "config", label: "Settings", href: "/config", icon: NAV_ICON_SETTINGS },
] as const;

/** Logs renders inside the system group; it is box operation, not a
 * primary destination. */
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
  proton: "Proton",
  box: "Box",
  community: "Community",
  system: "System",
};

interface NavGroup {
  key: string;
  items: string[];
}

/** Community + System groups; the static Proton/Box groups live in
 * buildMarkup so the webapp link and its switcher share one group. */
function actionGroups(actions: NavAction[]): NavGroup[] {
  const groups: NavGroup[] = [];
  const push = (key: string, ...items: string[]) => {
    const have = items.filter(Boolean);
    if (have.length) groups.push({ key, items: have });
  };
  push(
    "community",
    `<a class="box-nav-item" href="${GITHUB_URL}" target="_blank" rel="noopener noreferrer" aria-label="GitHub" title="GitHub">${NAV_ICON_GITHUB}<span class="box-nav-label">GitHub</span></a>`,
    `<a class="box-nav-item" href="${DISCORD_URL}" target="_blank" rel="noopener noreferrer" aria-label="Discord" title="Discord">${NAV_ICON_DISCORD}<span class="box-nav-label">Discord</span></a>`,
    `<a class="box-nav-item" href="${FLUXER_URL}" target="_blank" rel="noopener noreferrer" aria-label="Fluxer" title="Fluxer">${NAV_ICON_FLUXER}<span class="box-nav-label">Fluxer</span></a>`,
  );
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
  return groups;
}

/** Separator + label + items per group; every group is labeled, the
 * label only reads when expanded. Empty groups render nothing, so no
 * orphan label or double separator appears when a category loses its
 * items. */
function renderGroups(groups: NavGroup[]): string {
  return groups
    .filter((g) => g.items.length > 0)
    .map(
      (g) =>
        `  <div class="box-nav-sep"></div>\n  <div class="box-nav-group" data-group="${g.key}"><span class="box-nav-group-label">${NAV_GROUP_LABELS[g.key]}</span></div>\n  ${g.items.join("\n  ")}`,
    )
    .join("\n  ");
}

function buildMarkup(actions: NavAction[], webappOn: boolean): string {
  const [webappItem, ...manageItems] = NAV_ITEMS;
  const groups: NavGroup[] = [
    ...(webappOn
      ? [
          {
            key: "proton",
            items: [
              `<a class="box-nav-item" data-id="${webappItem.id}" href="${webappItem.href}">${webappItem.icon}<span class="box-nav-label">${webappItem.label}</span></a>`,
            ],
          },
        ]
      : []),
    {
      key: "box",
      items: manageItems.map(
        (item) =>
          `<a class="box-nav-item" data-id="${item.id}" href="${item.href}">${item.icon}<span class="box-nav-label">${item.label}</span>${
            // The Account item doubles as the session-status indicator.
            item.id === "auth" ? '<span class="box-nav-dot" hidden></span>' : ""
          }</a>`,
      ),
    },
    ...actionGroups(actions),
  ];
  return `<nav id="box-nav" aria-label="Box navigation">
  <button type="button" id="box-nav-toggle" aria-label="Toggle navigation"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg><span class="box-nav-label">Lumo-Box</span></button>
  ${renderGroups(groups)}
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
.box-nav-chip { overflow: hidden; text-overflow: ellipsis; }
.box-nav-chip .box-nav-label { text-overflow: ellipsis; }
.box-nav-chip.ready { color: var(--purple, #8b7cff); }
.box-nav-chip.err { color: #ff6b6b; }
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
@media (max-width: 640px) {
  /* Bottom bar: every item shares the width equally (flex-basis 0) so the
     icons fit instead of scrolling; the buttons keep no width of their own.
     Group labels are hidden, so thin vertical separators mark the groups. */
  :host { left: 0; right: 0; top: auto; bottom: 0; width: 100%; height: 56px;
    flex-direction: row; align-items: stretch;
    gap: 4px; padding: 4px 4px; overflow: hidden;
    border-right: 0; border-top: 1px solid var(--line, #3b364a); }
  :host(.expanded) { width: 100%; }
  #box-nav-toggle { display: none; }
  .box-nav-label, .box-nav-group, .box-nav-chip .box-nav-label { display: none !important; }
  .box-nav-item, #box-nav-toggle { flex: 1 1 0; min-width: 0; width: auto; height: auto; padding: 0; gap: 0;
    justify-content: center; align-items: center; border-radius: 8px; box-sizing: border-box; }
  button.box-nav-item { width: auto; }
  .box-nav-item.box-nav-chip { padding: 0; }
  .box-nav-sep { width: 1px; height: auto; margin: 9px 1px; flex: none; }
  #box-nav > .box-nav-sep:first-of-type { display: none; }
  svg { width: 20px; height: 20px; }
  .box-nav-dot { top: 5px; right: 3px; width: 7px; height: 7px; }
}
`;

/** Bindings for the action buttons, run inside the shadow root. Theme is
 * global (documentElement); the chips and power actions talk to the same
 * endpoints the page header buttons always used. */
const ACTION_BINDINGS = `(function(sr,h){
function $(id){return sr.getElementById(id);}
var toast=${toastImplJs({ consoleFallback: true })};window.__ltToast=window.__ltToast||toast;
(function(){var btn=$('themeToggle');if(!btn)return;btn.innerHTML='${THEME_SUN}${THEME_MOON}${THEME_MONITOR}<span class="box-nav-label">Theme</span>';var isAppHost=h.getAttribute('data-active')==='lumo';function appKey(){try{var seg=location.pathname.split('/');for(var i=0;i<seg.length;i++){if(seg[i]==='u'&&seg[i+1]){return 'lumo-settings:'+seg[i+1];}}return 'lumo-settings';}catch(e){return 'lumo-settings';}}function readApp(){try{var raw=localStorage.getItem(appKey());return raw?JSON.parse(raw):{};}catch(e){return {};}}function writeApp(o){try{localStorage.setItem(appKey(),JSON.stringify(o));}catch(e){}}function icons(mode){var sun=btn.querySelector('.theme-icon-sun');var moon=btn.querySelector('.theme-icon-moon');var mon=btn.querySelector('.theme-icon-monitor');if(sun)sun.style.display=mode==='light'?'':'none';if(moon)moon.style.display=mode==='dark'?'':'none';if(mon)mon.style.display=mode==='system'?'':'none';}if(isAppHost){/* The app owns its theme via its E2E-encrypted SERVER user
settings. Drive them through the lumo_box bridge (same write path as the
app's own Appearance UI: decrypt -> patch theme -> encrypt -> PUT),
then reload — the app boots with the new server-side mode.
Two-state light<->dark on purpose: 'system' resolves like the current
mode whenever the OS matches (a felt no-op); it stays settable in the
app's own Appearance settings. */
function paintApp(){var o=readApp();var cur=o.mode===1?'dark':(o.mode===2?'light':'system');/* Icon of what clicking switches TO (GitHub-style): light -> dark -> system, so every step is visibly different even when 'system' resolves to the current palette. */var order=['light','dark','system'];var target=order[(order.indexOf(cur)+1)%3];icons(target);var txt=target==='light'?'Switch to light mode':(target==='dark'?'Switch to dark mode':'Theme: follow system');btn.setAttribute('aria-label',txt);btn.title=txt;}paintApp();btn.addEventListener('click',function(){var o=readApp();var cur=o.mode===1?'dark':(o.mode===2?'light':'system');var order=['light','dark','system'];var next=order[(order.indexOf(cur)+1)%3];btn.disabled=true;btn.style.opacity='0.5';var inv=window.__TAURI_INTERNALS__&&window.__TAURI_INTERNALS__.invoke;var call=inv?window.__TAURI_INTERNALS__.invoke('set_web_theme',{mode:next}):Promise.reject(new Error('no bridge'));call.then(function(){location.reload();}).catch(function(e){btn.disabled=false;btn.style.opacity='';var t=window.__ltToast;t&&t('Theme change failed: are you signed in?',false);});});return;}var LS_KEY='lumo-box-mode';function modeKey(v){return v==='light'||v==='dark'||v==='system'?v:null;}function readMode(){try{var v=localStorage.getItem(LS_KEY);return modeKey(v)||'system';}catch(e){return 'system';}}function sysDark(){try{return matchMedia('(prefers-color-scheme: dark)').matches;}catch(e){return false;}}function resolve(m){return m==='system'?(sysDark()?'dark':'light'):m;}function paint(){var mode=readMode();icons(mode);var txt=mode==='light'?'Light mode':(mode==='dark'?'Dark mode':'Theme: follow system');btn.setAttribute('aria-label',txt);btn.title=txt;}function apply(mode,persist){document.documentElement.setAttribute('data-theme',resolve(mode));if(persist!==false){try{localStorage.setItem(LS_KEY,mode);}catch(e){}}paint();}var cur=readMode();if(document.documentElement.getAttribute('data-theme')!==resolve(cur)){document.documentElement.setAttribute('data-theme',resolve(cur));}paint();try{matchMedia('(prefers-color-scheme: dark)').addEventListener('change',function(){if(readMode()==='system')apply('system',false);});}catch(e){}btn.addEventListener('click',function(){var order=['light','dark','system'];var next=order[(order.indexOf(readMode())+1)%3];apply(next);});})();
(function(){var btn=$('uiLockBtn');if(!btn)return;btn.addEventListener('click',function(){var f=document.createElement('form');f.method='post';f.action='/ui-logout';document.body.appendChild(f);f.submit();});})();
(function(){var btn=$('uiRestartBtn');if(!btn)return;btn.addEventListener('click',function(){if(btn.disabled)return;if(!confirm('Restart the server now?'))return;btn.disabled=true;btn.style.opacity='0.5';fetch('/v1/restart',{method:'POST'}).catch(function(){}).then(function(){${reloadWhenHealthyJs({ maxTries: 60, onTimeout: "alert('Server did not come back. Docker should restart it; if you started it by hand, start it again, then press F5.');" })}});});})();
(function(){var btn=$('uiShutdownBtn');if(!btn)return;btn.addEventListener('click',function(){if(btn.disabled)return;if(!confirm('Shut the server down NOW?\\nIt will NOT come back on its own: no process respawns, scheduled runs stop, and the web app goes offline until you start lumo_box again by hand (or Docker recreates the container).'))return;btn.disabled=true;btn.style.opacity='0.5';toast('Shutting down…',true);fetch('/v1/shutdown',{method:'POST'}).catch(function(){}).then(function(){var tries=0;(function poll(){tries++;if(tries>8){document.title='(offline) '+document.title;alert('Server is down. Start lumo_box again to use it, then reload this page.');return;}setTimeout(function(){fetch('/health',{cache:'no-store'}).then(function(){poll();}).catch(function(){poll();});},750);})();});});})();
(function(){var item=sr.querySelector('.box-nav-item[data-id="auth"]');var dot=item?item.querySelector('.box-nav-dot'):null;if(!item||!dot)return;dot.hidden=false;var was=null;function poll(){fetch('/health',{cache:'no-store'}).then(function(r){return r.ok?r.json():null;}).then(function(d){var valid=!!(d&&d.auth&&d.auth.valid);dot.classList.toggle('ok',valid);dot.classList.toggle('bad',!valid);item.title=valid?'Signed in':'Not signed in';if(was===true&&!valid)toast('Signed out — waiting for authentication',false);was=valid;}).catch(function(){dot.classList.remove('ok');dot.classList.add('bad');item.title='No server';});}poll();setInterval(poll,5000);})();
(function(){var chip=$('updateChip');if(!chip)return;var label=chip.querySelector('.box-nav-label');function setText(t){if(label){label.textContent=t;}else{chip.textContent=t;}}var info=null;var busy=false;function paint(){chip.disabled=busy;chip.classList.toggle('ready',!!(info&&info.available));if(busy){setText('Checking…');return;}if(info&&info.available){var verb=info.action==='update'?'Update to ':'Switch to ';setText(verb+(info.latest||''));chip.title=info.canApply?(info.applyHint||'Apply the update'):(info.applyHint||'Cannot apply from this page');return;}if(info&&info.error){setText('Updates');chip.title=info.error+' — click to check again';return;}setText('Up to date');chip.title=(info&&info.current?'Running '+info.current+'. ':'')+'Click to check again';}function check(force){if(busy)return;busy=true;paint();var url=force?'/v1/update?refresh=1':'/v1/update';fetch(url,{cache:'no-store'}).then(function(r){return r.json();}).then(function(d){info=d;busy=false;paint();if(force&&info&&!info.available&&!info.error)toast('Up to date ('+(info.current||'?')+')',true);if(force&&info&&info.error)toast(info.error,false);}).catch(function(err){busy=false;info={error:err.message||'Update check failed'};paint();if(force)toast(info.error,false);});}function apply(){var latest=(info&&info.latest)||'the new image';if(!confirm('Update to '+latest+' and restart this server now? Chat pauses until it is back.'))return;applyPost();}function forceRebuild(){var cur=(info&&info.current)||'the current version';if(!confirm('Force re-pull '+cur+' and recreate this container now? Skips the version check.'))return;applyPost('?force=1');}function applyPost(q){busy=true;setText('Updating…');chip.disabled=true;fetch('/v1/update'+(q||''),{method:'POST'}).then(function(r){return r.json().then(function(d){if(!r.ok)throw new Error(d.message||d.error||'Update failed');return d;});}).then(function(){${reloadWhenHealthyJs({ maxTries: 360, onTimeout: "location.reload();" })}}).catch(function(err){toast(err.message||'Update failed',false);busy=false;paint();});}chip.addEventListener('click',function(ev){if(busy)return;if(ev.shiftKey){if(info&&!info.available&&!info.error){forceRebuild();}else{check(true);}return;}if(info&&info.available&&info.canApply)apply();else if(info&&info.available)toast(info.applyHint||'Cannot apply from this page',false);else check(true);});check(false);})();
})(sr,h);`;

/** Runs on both hosts verbatim: builds the shadow root, highlights the
 * active item from data-active, mounts the actions listed in
 * data-actions, and owns the toggle. */
function buildMountJs(markup: string): string {
  return `(function(){var h=document.getElementById('box-nav-host');if(!h||h.__boxNav)return;h.__boxNav=1;var sr=h.attachShadow({mode:'open'});sr.innerHTML=${JSON.stringify(`<style>${NAV_SHADOW_CSS}</style>${markup}`).replace(/</g, "\\u003c")};var btn=sr.getElementById('box-nav-toggle');var active=h.getAttribute('data-active');if(active){var el=sr.querySelector('.box-nav-item[data-id="'+active+'"]');if(el)el.classList.add('active');}(function(){if(h.getAttribute('data-active')!=='lumo')return;function sniff(){var dark=document.getElementById('lumo-dark-theme');var light=document.getElementById('lumo-light-theme');var t=dark?'dark':(light?'light':(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'));h.setAttribute('data-navtheme',t);}sniff();new MutationObserver(sniff).observe(document.body,{attributes:true,attributeFilter:['id'],childList:true,subtree:false});})();var expanded=false;try{expanded=localStorage.getItem('box-nav-expanded')==='1';}catch(e){}function paint(){h.classList.toggle('expanded',expanded);document.body.classList.toggle('box-nav-expanded',expanded);}paint();btn.addEventListener('click',function(){expanded=!expanded;paint();try{localStorage.setItem('box-nav-expanded',expanded?'1':'0');}catch(e){}});(function(){var actions=(h.getAttribute('data-actions')||'').split(' ').filter(Boolean);var nodes=sr.querySelectorAll('[id]');for(var i=0;i<nodes.length;i++){var id=nodes[i].id;if(nodes[i].tagName!=='BUTTON')continue;if(id==='box-nav-toggle')continue;if(id==='updateChip'&&actions.indexOf('updates')===-1){nodes[i].remove();continue;}if(id==='themeToggle'&&actions.indexOf('theme')===-1){nodes[i].remove();continue;}if(id==='uiRestartBtn'&&actions.indexOf('restart')===-1){nodes[i].remove();continue;}if(id==='uiShutdownBtn'&&actions.indexOf('shutdown')===-1){nodes[i].remove();continue;}if(id==='uiLockBtn'&&actions.indexOf('lock')===-1){nodes[i].remove();continue;}}${ACTION_BINDINGS}})();})();`;
}

const FULL_ACTIONS: NavAction[] = [
  "theme",
  "updates",
  "restart",
  "shutdown",
  "lock",
];

/** Actions a deployment pins away (e.g. the update chip when updates are
 * locked). Pure: callers pass the list from the deployment locks. */
function visibleActions(disabled: readonly NavAction[]): NavAction[] {
  return FULL_ACTIONS.filter((a) => !disabled.includes(a));
}

/** Box pages (/auth, /config, /logs): everything, minus lock on loopback.
 * `webappOn` reflects the live config: the Lumo webapp entry is only shown
 * while the passthrough is enabled. */
export function renderNavHost(
  active?: NavActive,
  localUi?: boolean,
  webappOn?: boolean,
  disabled: readonly NavAction[] = [],
): string {
  // No account switcher anywhere in the nav: the webapp signs in against
  // the ACTIVE account via /webapp-signin/auto (server-mediated, no UI);
  // box pages manage accounts on /auth. localUi only strips `lock`.
  const actions = visibleActions(disabled).filter(
    (a) => !(localUi && a === "lock"),
  );
  return `<div id="box-nav-host" data-actions="${actions.join(" ")}"${active ? ` data-active="${active}"` : ""}></div>`;
}

/** The proxied web app: same bar minus `lock` (always a local session).
 * No account switcher: the nav carries destinations only — sign-in state
 * rides the Account item's health dot, switching happens on /auth. */
export function renderWebappNavHost(
  disabled: readonly NavAction[] = [],
): string {
  const actions = visibleActions(disabled).filter((a) => a !== "lock");
  return `<div id="box-nav-host" data-active="lumo" data-actions="${actions.join(" ")}"></div>`;
}

export function navMountJs(
  disabled: readonly NavAction[] = [],
  webappOn = true,
): string {
  return buildMountJs(buildMarkup(visibleActions(disabled), webappOn));
}
