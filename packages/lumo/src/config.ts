/**
 * Config Shim for upstream Proton code
 *
 * Replaces: applications/lumo/src/app/config.ts
 *
 * Values here should match upstream WebClients.
 * sync-upstream.sh will warn if APP_VERSION changes.
 */

export const APP_NAME = 'proton-lumo' as const;
export const APP_VERSION = '5.0.0';
export const API_URL = '/api';

// Desktop-shell detection, ported from upstream config.ts: the Tauri shell
// injects window.lumoDesktopVersion before the webapp boots, and the webapp
// appends it to APP_VERSION as build metadata (`web-lumo@5.0.0+<desktop>`),
// which is what the desktop sends as x-pm-appversion. lumo-box (Node) has no
// window; the desktop version can be injected via the LUMO_DESKTOP_VERSION
// env var so the bridge matches the desktop wire format exactly. Empty or
// malformed values are ignored, same as upstream's desktopVersionPattern.
const desktopVersionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const injectedDesktopVersion =
    typeof window !== 'undefined' && typeof (window as { lumoDesktopVersion?: unknown }).lumoDesktopVersion === 'string'
        ? (window as unknown as { lumoDesktopVersion: string }).lumoDesktopVersion
        : process.env.LUMO_DESKTOP_VERSION;

let effectiveVersion = APP_VERSION;
if (typeof injectedDesktopVersion === 'string' && desktopVersionPattern.test(injectedDesktopVersion)) {
    const desktopVersion = injectedDesktopVersion.replace(/\+/g, '.');
    const metadataIndex = APP_VERSION.indexOf('+');
    effectiveVersion =
        metadataIndex === -1
            ? `${APP_VERSION}+${desktopVersion}`
            : `${APP_VERSION.slice(0, metadataIndex)}+${desktopVersion}.${APP_VERSION.slice(metadataIndex + 1)}`;
}

// app version we need to use in our api calls (x-pm-appversion header)
export const APP_VERSION_HEADER = `web-lumo@${effectiveVersion}`;

export default { APP_NAME, APP_VERSION: effectiveVersion, API_URL };
