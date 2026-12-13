/**
 * The Zendesk subdomain to save for what the user typed, or null if it can't be one.
 *
 * Accepts the bare name in any case, or a pasted `acme.zendesk.com` host or URL. The desktop
 * only vouches for a Zendesk whose subdomain is a single lowercase DNS label
 * (`zendesk_subdomain` in `src-tauri/src/tools/connectors/mcp/preset.rs`); anything else would
 * be treated as a server added by hand, so every read would ask. Both sides are tested against
 * `src-tauri/src/tools/connectors/mcp/zendesk_subdomains.json`.
 */
export function zendeskSubdomain(typed: string): string | null {
  const host = typed
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  const name = host.endsWith('.zendesk.com') ? host.slice(0, -'.zendesk.com'.length) : host;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name) ? name : null;
}
