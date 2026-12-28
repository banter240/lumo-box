/**
 * Config web UI
 *
 * GET  /config      - Form (no API key; does not embed secrets)
 * GET  /v1/config   - Field tree; server.apiKey is never returned
 * PUT  /v1/config   - Apply path edits and hot-reload in-memory config
 * GET  /v1/config/export  - Portable JSON snapshot of overrides (?secrets=true opt-in)
 * POST /v1/config/import  - Merge snapshot into config.yaml (dryRun:true = report only)
 */

import { Router, Request, Response } from "express";
import { ZodError } from "zod";
import {
  loadDefaultsYaml,
  loadConfigYaml,
  backupConfigYaml,
  updateConfigYaml,
  checkConfigFile,
} from "../../app/config-file.js";
import {
  getConfigMode,
  parseServerUserConfig,
  reloadConfig,
} from "../../app/config.js";
import {
  applyConfigEdits,
  applyEditsToDocument,
  walkConfigFields,
  redactSecrets,
  cleanupConfigDocument,
  pruneUnknownConfig,
  CONFIG_CATEGORIES,
  FIELD_DEPENDENCIES,
  resetAllEdits,
  type ConfigEdits,
} from "../../app/config-editor.js";
import { logger } from "../../app/logger.js";
import { resetUpdateCache, startUpdateChecker } from "../../app/updates.js";
import {
  buildConfigSnapshot,
  parseConfigSnapshot,
  planConfigImport,
} from "../../app/config-transfer.js";
import { SECRET_PATHS } from "../../app/config-editor-copy.js";
import {
  HOST_ONLY_MESSAGE,
  hostOnlyChanges,
  withoutHostOnlyChanges,
} from "../../app/host-only-config.js";
import {
  LOCKED_MESSAGE,
  filterHiddenCategories,
  isLockedPath,
  lockedChanges,
  sanitizeUserConfigForDeployment,
  withoutLockedChanges,
} from "../../app/deployment-locks.js";
import { htmlPage } from "../web-ui.js";
import { isLocalRequest } from "../access.js";
import { VERSION } from "../../app/version.js";
import { clientIp, createAttemptGate } from "../attempt-limit.js";
import { AUTH } from "../../app/const.js";
import type { Application } from "../../app/index.js";
import { errorMessage } from "../../app/errors.js";

const allowSave = createAttemptGate(AUTH.CONFIG_SAVE_MAX_ATTEMPTS);

export interface ConfigRouterHooks {
  /** Per-request re-auth for secret-sensitive actions. True = the caller
   * presented the API key on THIS request (Bearer header). */
  hasBearerAuth?: (req: Request) => boolean;
  onSaved?: () => void;
  /** Stop the server for good — no respawn, unlike onSaved's restart. */
  onShutdown?: () => void;
}

function renderConfigPage(isAuthenticated: boolean, localUi: boolean): string {
  const extraCss = `
    .row.hidden-field {
      display: none !important;
    }
    .io-dialog {
      border: 1px solid var(--line); border-radius: 10px; padding: 1.1rem 1.25rem;
      width: min(92vw, 46rem); max-height: 86vh;
    }
    .io-dialog::backdrop { background: rgba(0, 0, 0, 0.45); }
    .io-key-row { margin: 0.5rem 0 0; }
    .io-key-row input {
      width: 100%; padding: 0.45rem 0.6rem; border-radius: 6px;
      border: 1px solid var(--line); background: var(--card, #1d1a26);
      color: var(--text); font: 600 0.85rem/1.2 system-ui, sans-serif;
    }
    .io-dialog h3 { margin: 0 0 0.25rem; }
    .io-dialog textarea {
      width: 100%; resize: vertical; font-family: monospace; font-size: 0.75rem;
      white-space: pre; overflow-wrap: normal;
    }
    .io-report {
      margin: 0.6rem 0 0; padding: 0.6rem 0.75rem; border-radius: 6px; font-size: 0.78rem;
      white-space: pre-wrap; overflow: auto; max-height: 12rem;
    }
    .io-report.ok { background: var(--ok-soft); color: var(--ok); }
    .io-report.err { background: #fee; color: #b00; }
    .io-label { display: flex; align-items: center; gap: 0.4rem; margin: 0.6rem 0 0; font-size: 0.78rem; }
    .dialog-actions { display: flex; justify-content: flex-end; gap: 0.5rem; margin-top: 0.9rem; }
    .layout {
      display: grid; grid-template-columns: 16rem minmax(0, 1fr); gap: 1rem; align-items: start;
      min-height: calc(100vh - 8rem);
    }
    /* Shared by the settings sidebar and the toolbar: both are sticky cards. */
    .sticky-card {
      position: sticky; top: 1rem;
      background: var(--card); border: 1px solid var(--line);
      border-radius: var(--radius); box-shadow: var(--shadow);
    }
    /* Opaque band from the viewport top down over the toolbar so scrolled
       settings never show through behind it. */
    .toolbar-sticky {
      position: sticky; top: 0; z-index: 20;
      margin: -1rem 0 1rem; padding-top: 1rem;
      background: var(--bg);
    }
    .toolbar-sticky .toolbar { position: static; }
    .side {
      display: flex; flex-direction: column; gap: 0.15rem;
      padding: 0.45rem;
      max-height: calc(100vh - 2rem); overflow-y: auto; overflow-x: hidden; scrollbar-width: thin;
    }
    .side .nav-group {
      margin: 0.8rem 0.7rem 0.25rem; padding-top: 0.7rem; border-top: 1px solid var(--line);
      font-size: 0.66rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em;
      color: var(--muted); user-select: none;
    }
    .side .nav-group:first-child { margin-top: 0; padding-top: 0; border-top: none; }
    .side .nav-item {
      justify-content: space-between; gap: 0.5rem;
      border-radius: 10px; background: transparent; color: var(--text);
      font-weight: 500; font-size: 0.84rem; padding: 0.55rem 0.7rem; box-shadow: none;
    }
    .side .nav-item:hover { background: var(--purple-soft); color: var(--purple); }
    .side .nav-item.active { background: var(--purple); color: #fff; }
    .side .nav-item.active:hover { background: var(--purple-hover); color: #fff; }
    .side .nav-item.trail { background: var(--purple-soft); color: var(--purple); }
    .side .nav-item.trail .caret { color: var(--purple); }
    .side .nav-item.dim { opacity: 0.4; }
    .side .nav-item.sub { margin-left: calc(var(--depth, 1) * 0.9rem); font-size: 0.8rem; padding: 0.4rem 0.7rem; }
    .side .nav-item .caret { flex: 0 0 auto; width: 0.9rem; text-align: center; color: var(--muted); font-size: 0.7rem; }
    .side .nav-item.active .caret { color: #fff; }
    .side .nav-label { flex: 1 1 auto; text-align: left; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .subgroup { margin-top: 1.25rem; }
    .subgroup-title { font-size: 0.78rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); margin: 0 0 0.5rem; }
    .side .count { color: inherit; opacity: 0.7; font-size: 0.72rem; font-weight: 600; }
    .pane-head h2 { font-size: 1.05rem; margin: 0 0 0.25rem; letter-spacing: -0.02em; }
    .pane-head .lede { margin: 0 0 1rem; }
    .toolbar {
      display: grid; grid-template-columns: minmax(10rem, 18rem) 1fr auto;
      gap: 0.65rem 0.75rem; align-items: center;
      padding: 1rem 1.4rem 0.9rem;
    }
    .toolbar-actions { display: flex; gap: 0.5rem; flex-wrap: wrap; justify-content: flex-end; }
    .toolbar-actions button {
      padding: 0.42rem 0.85rem; font-size: 0.78rem; font-weight: 600;
      white-space: nowrap;
    }
    .search-wrap { position: relative; }
    .search-wrap input[type=search]::-webkit-search-cancel-button,
    .search-wrap input[type=search]::-webkit-search-decoration { -webkit-appearance: none; appearance: none; }
    .search-clear {
      position: absolute; right: 0.4rem; top: 50%; transform: translateY(-50%);
      display: none; align-items: center; justify-content: center;
      width: 1.35rem; height: 1.35rem; padding: 0; border-radius: 50%;
      background: var(--purple-soft); color: var(--purple); font-size: 0.85rem;
      box-shadow: none;
    }
    .search-clear:hover { background: var(--purple); color: #fff; }
    .search-wrap.has-text .search-clear { display: inline-flex; }
    .search-wrap.has-text input { padding-right: 2.1rem; }
    .toolbar .hint { margin: 0; }

    .row.bool input[type=checkbox] {
      appearance: none; width: 1.2rem; height: 1.2rem; margin: 0; cursor: pointer;
      border: 1.5px solid var(--line); border-radius: 5px; background: var(--input);
      display: inline-grid; place-items: center;
    }
    .row.bool input[type=checkbox]:checked {
      background: var(--purple); border-color: var(--purple);
    }
    .row.bool input[type=checkbox]:checked::after {
      content: ''; width: 0.28rem; height: 0.5rem;
      border: solid #fff; border-width: 0 2px 2px 0;
      transform: rotate(45deg) translate(-1px, -1px);
    }
    .row {
      display: flex; flex-direction: column; gap: 0.35rem;
      padding: 0.95rem 0; border-top: 1px solid var(--line);
    }
    .row.dependent {
      margin-left: calc(var(--dep-depth, 1) * 1.5rem); padding-left: 1rem;
      border-left: 3px solid var(--purple-soft);
      border-top-color: var(--line);
    }
    .row.dependent.hidden-field {
      display: none !important;
    }
    .row:first-child { border-top: 0; padding-top: 0.2rem; }
    .title {
      display: flex; gap: 0.45rem; align-items: center; flex-wrap: wrap;
      font-size: 0.9rem; font-weight: 600;
    }
    .desc { margin: 0; font-size: 0.8rem; color: var(--muted); line-height: 1.45; }
    .controls {
      display: grid; grid-template-columns: minmax(0, 1fr) auto;
      gap: 0.75rem; align-items: center; margin-top: 0.15rem;
    }
    .control { min-width: 0; }
    .actions {
      display: flex; gap: 0.4rem; justify-self: end; align-self: start; flex-shrink: 0;
      min-width: 5.6rem;
    }
    .btn-default, .btn-undo {
      min-width: 5.6rem; padding: 0.45rem 0.75rem; font-size: 0.75rem; font-weight: 600;
      border-radius: 999px; box-shadow: none;
    }
    .btn-default, .btn-default.is-reset {
      background: var(--ok-soft); color: var(--ok); border: 1px solid var(--ok);
    }
    .btn-default:hover, .btn-default.is-reset:hover {
      background: var(--ok); color: #fff; border-color: var(--ok);
    }
    .btn-default.is-current {
      background: transparent; color: var(--muted); border: 1px solid var(--line); cursor: default;
    }
    .btn-default.is-current:hover {
      background: transparent; color: var(--muted); border-color: var(--line);
    }
    .btn-undo {
      background: var(--purple-soft); color: var(--purple); border: 1px solid transparent;
    }
    .btn-undo:hover { background: var(--purple-soft-hover); color: var(--purple); }
    .over {
      color: var(--warn); font-size: 0.7rem; font-weight: 700; letter-spacing: 0.02em;
      text-transform: uppercase;
    }
    .meta { display: flex; flex-direction: column; align-items: flex-start; gap: 0.4rem; }
    .meta-line {
      display: flex; align-items: baseline; gap: 0.75rem;
      font-size: 0.75rem; color: var(--muted);
    }
    .meta-line code { font-size: 0.84em; }
    button.more-lbl {
      display: inline; padding: 0; border: 0; border-radius: 0; box-shadow: none;
      background: transparent; color: var(--purple); font-size: 0.75rem; font-weight: 600;
    }
    button.more-lbl:hover { background: transparent; color: var(--purple-hover); }
    button.more-lbl::after { content: ' ▾'; font-weight: 500; }
    button.more-lbl[aria-expanded="true"]::after { content: ' ▴'; }
    .more-panel { width: 100%; margin: 0.15rem 0 0.85rem; }
    .more-copy { margin: 0; font-size: 0.78rem; color: var(--muted); white-space: pre-wrap; line-height: 1.45; }
    .example-block { margin: 0.5rem 0 0; }
    .example-block figcaption {
      display: flex; align-items: baseline; justify-content: space-between; gap: 0.75rem;
      margin: 0 0 0.25rem; font-size: 0.72rem; font-weight: 600; color: var(--muted);
    }
    button.copy-ex {
      flex: none; min-width: 4.2rem; padding: 0.2rem 0.55rem; font-size: 0.7rem;
      border-radius: 999px; border: 1px solid transparent; box-shadow: none;
      background: var(--purple-soft); color: var(--purple);
    }
    button.copy-ex:hover { background: var(--purple-soft-hover); color: var(--purple); }
    .example-block pre, .example {
      margin: 0; padding: 0.7rem 0.85rem;
      border: 1px solid var(--line); border-radius: 8px;
      background: var(--purple-soft); color: var(--text);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.75rem;
      white-space: pre-wrap; overflow-x: auto; user-select: all;
    }
    .group { margin: 0 0 1.25rem; }
    .group h2 { font-size: 0.95rem; margin: 0 0 0.35rem; }
    .long { display: none; }
    .row.expanded .long { display: block; }
    .row.expanded .preview { display: none; }
    .preview {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.75rem; color: var(--muted);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0;
      border: 1px solid var(--line); border-radius: 10px; padding: 0.55rem 0.7rem; cursor: pointer;
      background: var(--input);
    }
    @media (max-width: 840px) {
      .layout { grid-template-columns: minmax(8.5rem, 11rem) minmax(0, 1fr); gap: 0.6rem; }
      .toolbar { grid-template-columns: 1fr; }
    }
    @media (max-width: 620px) {
      .layout { grid-template-columns: 1fr; }
      .side { position: static; max-height: none; }
    }
  `;
  const body = `
  <div class="auth-banner" id="authBanner" style="display: ${isAuthenticated ? "none" : "block"}; padding: 0.75rem 1rem; margin-bottom: 1rem; background: var(--purple-soft); border-left: 4px solid var(--err); border-radius: 6px; font-size: 0.85rem;">
    <strong>⚠️ Not logged in:</strong> Lumo-Box is waiting for authentication. Open <a href="/auth" style="color: var(--text); text-decoration: underline;">/auth</a> in your browser and sign in.
  </div>
  <div class="server-down-banner" id="serverDownBanner" style="display: none; padding: 0.75rem 1rem; margin-bottom: 1rem; background: #ff6b6b; color: #fff; border-left: 4px solid #c92a2a; border-radius: 6px; font-size: 0.85rem;">
    <strong>⚠️ Server is down</strong> — connection lost.
  </div>
  <script>
    // Auto-refresh auth status every 5 seconds
    (async () => {
      const banner = document.getElementById('authBanner');
      const serverDownBanner = document.getElementById('serverDownBanner');
      if (!banner || !serverDownBanner) return;
      setInterval(async () => {
        try {
          const res = await fetch('/health', { cache: 'no-store' });
          if (!res.ok) {
            banner.style.display = 'none';
            serverDownBanner.style.display = 'block';
            return;
          }
          const data = await res.json();
          if (data.auth && data.auth.valid) {
            banner.style.display = 'none';
            serverDownBanner.style.display = 'none';
          } else {
            banner.style.display = 'block';
            serverDownBanner.style.display = 'none';
          }
        } catch (_) {
          banner.style.display = 'none';
          serverDownBanner.style.display = 'block';
        }
      }, 5000);
    })();
  </script>
  <div class="layout">
    <nav class="side sticky-card" id="nav" aria-label="Setting categories"></nav>
    <div>
      <div class="toolbar-sticky">
        <div class="toolbar sticky-card">
        <div class="search-wrap" id="searchWrap">
          <input id="filter" type="search" autocomplete="off" placeholder="Search settings">
          <button type="button" id="searchClear" class="search-clear" aria-label="Clear search">×</button>
        </div>
        <span id="status" class="hint">Loading…</span>
        <div class="toolbar-actions">
          <button id="exportBtn" type="button" class="secondary">Export</button>
          <button id="importBtn" type="button" class="secondary">Import</button>
          <button id="resetAll" type="button" class="secondary" disabled>Reset to defaults</button>
          <button id="saveRestart" type="button">Save</button>
          <button id="restartBtn" type="button" class="secondary">Restart</button>
        </div>
      </div>
      </div>
      <div class="card">
        <div class="pane-head" id="paneHead"></div>
        <div id="form"></div>
      </div>
    </div>
  </div>
  <dialog id="ioDialog" class="io-dialog">
    <h3 id="ioTitle"></h3>
    <p id="ioHint" class="hint"></p>
    <textarea id="ioText" rows="13" spellcheck="false"></textarea>
    <label id="ioSecretsLbl" class="io-label"><input type="checkbox" id="ioSecrets"> Include secrets (API key, GitHub token) in plaintext</label>
  <div id="ioKeyRow" class="io-key-row" hidden>
    <input type="password" id="ioKey" autocomplete="off" placeholder="Confirm with your API key">
  </div>
    <pre id="ioReport" class="io-report" hidden></pre>
    <div class="dialog-actions">
      <button type="button" id="ioCopy" class="secondary" hidden>Copy</button>
      <button type="button" id="ioValidate" class="secondary" hidden>Validate</button>
      <button type="button" id="ioApply" hidden>Apply</button>
      <button type="button" id="ioClose" class="secondary">Close</button>
    </div>
  </dialog>
  <script>
    const CATEGORIES = ${JSON.stringify(filterHiddenCategories(CONFIG_CATEGORIES))};
    const LOCAL_UI = ${localUi ? "true" : "false"};
    const DEPS = ${JSON.stringify(FIELD_DEPENDENCIES)};
    const statusEl = document.getElementById('status');
    const formEl = document.getElementById('form');
    const paneHead = document.getElementById('paneHead');
    const navEl = document.getElementById('nav');
    const saveRestartBtn = document.getElementById('saveRestart');
    const restartBtn = document.getElementById('restartBtn');
    const resetAllBtn = document.getElementById('resetAll');
    const exportBtn = document.getElementById('exportBtn');
    const importBtn = document.getElementById('importBtn');
    const filterEl = document.getElementById('filter');
    const searchWrap = document.getElementById('searchWrap');
    const searchClearBtn = document.getElementById('searchClear');
    const dirty = new Map();
    const resets = new Set();
    let fields = [];
    let active = localStorage.getItem('lumo-box-config-cat') || 'auth';

    function showToast(message, type = 'ok') {
      const container = document.getElementById('toast-container');
      if (!container) return;
      const toast = document.createElement('div');
      toast.className = 'toast ' + type;
      toast.textContent = message;
      toast.title = 'Click to copy, then close';
      let gone = false;
      const bye = () => {
        if (gone) return;
        gone = true;
        toast.style.opacity = '0';
        toast.style.transform = 'translateX(100%)';
        setTimeout(() => toast.remove(), 300);
      };
      toast.addEventListener('click', () => {
        try { navigator.clipboard.writeText(message); } catch (_) { /* insecure context */ }
        bye();
      });
      container.appendChild(toast);
      // Errors stay until clicked: they carry details worth copying.
      if (type !== 'err') setTimeout(bye, 3000);
    }

    function escText(s) {
      return String(s).replace(/[&<>]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
    }
    function escAttr(s) {
      return escText(s).replace(/"/g, '&quot;');
    }

    function query() {
      return filterEl.value.trim().toLowerCase();
    }

    function visible(field) {
      const q = query();
      if (!q) return true;
      const samples = (field.examples || []).map((s) => s.label + ' ' + s.value).join(' ');
      return [field.path, field.label, field.hint, field.more, samples, field.category]
        .join(' ').toLowerCase().includes(q);
    }

    function formatList(path, value) {
      const items = Array.isArray(value) ? value : [];
      return path.indexOf('.executors.') >= 0 ? items.join(' ') : items.join(', ');
    }

    function valueFor(field) {
      if (dirty.has(field.path)) return dirty.get(field.path);
      if (resets.has(field.path)) return field.defaultValue;
      return field.value;
    }

    function inputFor(field) {
      const value = valueFor(field);
      if (field.kind === 'boolean') {
        return '<input type="checkbox" data-path="' + field.path + '"' + (value ? ' checked' : '') + '>';
      }
      if (field.kind === 'secret') {
        const typed = dirty.has(field.path) ? dirty.get(field.path) : '';
        return '<input type="password" autocomplete="new-password" placeholder="leave blank to keep" data-path="' + field.path + '" value="' + escAttr(typed) + '">';
      }
      if (field.kind === 'choice') {
        const cur = String(value ?? '');
        const opts = (field.choices || []).map((c) =>
          '<option value="' + escAttr(c) + '"' + (c === cur ? ' selected' : '') + '>' + escText(c) + '</option>'
        ).join('');
        return '<select data-path="' + field.path + '">' + opts + '</select>';
      }
      if (field.kind === 'stringList') {
        return '<input type="text" data-path="' + field.path + '" value="' + escAttr(formatList(field.path, value)) + '">';
      }
      if (field.kind === 'number') {
        return '<input type="text" inputmode="decimal" data-path="' + field.path + '" value="' + escAttr(value) + '">';
      }
      if (field.kind === 'multiline' || field.kind === 'json') {
        const raw = field.kind === 'json' ? JSON.stringify(value, null, 2) : (value ?? '');
        const tall = String(raw).length > 400 ? ' tall' : '';
        const preview = escText(String(raw).split('\\n')[0]).slice(0, 80);
        return '<div class="preview" data-expand="' + field.path + '">' + preview + '</div>'
          + '<textarea class="long ' + tall + '" data-path="' + field.path + '">' + escText(raw) + '</textarea>';
      }
      return '<input type="text" data-path="' + field.path + '" value="' + escAttr(value ?? '') + '">';
    }

    function extraBlock(field) {
      const samples = field.examples || [];
      const hasExtra = !!(field.more || samples.length);
      let html = '<div class="meta"><div class="meta-line">';
      html += '<code data-help="' + field.path + '">' + field.path + '</code>';
      if (hasExtra) {
        const label = samples.length > 1 ? 'Examples' : (samples.length ? 'Example' : 'More');
        html += '<button type="button" class="more-lbl" data-more="' + field.path
          + '" aria-expanded="false">' + label + '</button>';
      }
      html += '</div>';
      if (hasExtra) {
        html += '<div class="more-panel" data-more-panel="' + field.path + '" hidden>';
        if (field.more) html += '<p class="more-copy">' + escText(field.more) + '</p>';
        for (const sample of samples) {
          html += '<figure class="example-block"><figcaption><span>' + escText(sample.label)
            + '</span><button type="button" class="copy-ex" data-copy>Copy</button></figcaption>'
            + '<pre>' + escText(sample.value) + '</pre></figure>';
        }
        html += '</div>';
      }
      html += '</div>';
      return html;
    }

    function pending(path) {
      return dirty.has(path) || resets.has(path);
    }

    // Dependency chains: a field is visible only when every ancestor in its
    // chain is visible too. Keys are the CHILD path; the parent's value is
    // read through valueOf (stored value while rendering, live input while
    // editing).
    function shownBy(path, valueOf) {
      const dep = DEPS[path];
      if (!dep) return true;
      if (!shownBy(dep.parent, valueOf)) return false;
      const parent = fields.find(f => f.path === dep.parent);
      if (!parent) return true;
      const value = valueOf(parent);
      if (dep.showValues && dep.showValues.includes(value)) return true;
      return typeof dep.gt === 'number' && typeof value === 'number' && value > dep.gt;
    }

    // Indent depth within this block: how many ancestors of the field's
    // dependency chain are rendered in the same list. 0 = no indent (parent
    // lives in another category or is not a row here).
    function dependsChainLen(path, list) {
      let n = 0;
      let cur = DEPS[path];
      while (cur && list.some(f => f.path === cur.parent)) {
        n++;
        cur = DEPS[cur.parent];
      }
      return n;
    }

    function renderFields(list) {
      let html = '';
      for (const field of list) {
        const visible = shownBy(field.path, valueFor);
        const current = field.kind === 'secret'
          ? atDefault(field)
          : JSON.stringify(valueFor(field)) === JSON.stringify(field.defaultValue);
        const over = field.kind !== 'secret' && !current ? '<span class="over">changed</span>' : '';
        const bool = field.kind === 'boolean' ? ' bool' : '';
        // Indent only when the parent row is rendered in this same block:
        // a parent in another category (e.g. pacing.enabled in General while
        // this row sits under Burst) is not visually above the child, so
        // indenting would imply a parent-child pair that is not on screen.
        const depDepth = dependsChainLen(field.path, list);
        const dep = depDepth > 0 ? ' dependent' : '';
        const style = depDepth > 0 ? ' style="--dep-depth:' + depDepth + '"' : '';
        html += '<div class="row' + bool + dep + (visible ? '' : ' hidden-field') + '" data-row="' + field.path + '"' + style + '>';
        html += '<div class="title">' + escText(field.label) + ' ' + over + '</div>';
        html += '<p class="desc">' + escText(field.hint || '') + '</p>';
        html += extraBlock(field);
        if (field.hostOnly) {
          html += '<p class="desc"><strong>Read-only here.</strong> For security, change this in config.yaml on the host.</p>';
        }
        const input = inputFor(field);
        html += '<div class="controls"><div class="control">' + (field.hostOnly ? input.replace('<input ', '<input disabled ').replace('<select ', '<select disabled ').replace('<textarea ', '<textarea disabled ') : input) + '</div>';
        html += '<div class="actions">';
        if (!field.hostOnly && (field.clearable || (field.kind !== 'secret' && !field.noDefault))) {
          html += '<button type="button" class="btn-default' + (current ? ' is-current' : ' is-reset')
            + '" data-reset="' + field.path + '">' + (field.clearable ? 'Clear' : 'Default') + '</button>';
        }
        html += '<button type="button" class="btn-undo" data-undo="' + field.path + '"'
          + (pending(field.path) ? '' : ' hidden') + '>Undo</button>';
        html += '</div></div></div>';
      }
      return html;
    }

    function parseCurrent(field, el) {
      if (field.kind === 'boolean') return el.checked;
      if (field.kind === 'number') {
        const val = el.value.replace(/,/g, '.');
        return val === '' ? field.defaultValue : Number(val);
      }
      if (field.kind === 'json') {
        try { return JSON.parse(el.value); } catch { return el.value; }
      }
      if (field.kind === 'stringList') {
        return field.path.indexOf('.executors.') >= 0
          ? el.value.trim().split(/\\s+/).filter(Boolean)
          : el.value.split(',').map((s) => s.trim()).filter(Boolean);
      }
      return el.value;
    }

    function atDefault(field) {
      if (field.kind === 'secret') {
        return resets.has(field.path) || (!dirty.has(field.path) && !field.overridden);
      }
      const el = formEl.querySelector('[data-path="' + field.path + '"]');
      if (!el) {
        const value = valueFor(field);
        return JSON.stringify(value) === JSON.stringify(field.defaultValue);
      }
      return JSON.stringify(parseCurrent(field, el)) === JSON.stringify(field.defaultValue);
    }

    function applyValue(field, value) {
      const el = formEl.querySelector('[data-path="' + field.path + '"]');
      if (!el) return;
      if (field.kind === 'secret') el.value = '';
      else if (field.kind === 'boolean') el.checked = !!value;
      else if (field.kind === 'json') el.value = JSON.stringify(value, null, 2);
      else if (field.kind === 'stringList') el.value = formatList(field.path, value);
      else el.value = value ?? '';
      const preview = formEl.querySelector('[data-expand="' + field.path + '"]');
      if (preview) {
        const raw = field.kind === 'json' ? JSON.stringify(value, null, 2) : String(value ?? '');
        preview.textContent = raw.split('\\n')[0].slice(0, 80);
      }
    }

    function markRow(path) {
      const field = fields.find((f) => f.path === path);
      const row = formEl.querySelector('[data-row="' + path + '"]');
      if (!field || !row) return;
      if (field.kind === 'secret') {
        const undo = row.querySelector('[data-undo]');
        if (undo) undo.hidden = !pending(path);
        const over = row.querySelector('.over');
        if (over) over.remove();
        if (field.clearable) {
          const btn = row.querySelector('[data-reset]');
          if (btn) {
            const def = atDefault(field);
            btn.classList.toggle('is-current', def);
            btn.classList.toggle('is-reset', !def);
            btn.title = def ? 'No token set' : 'Remove the token';
          }
        }
        return;
      }
      const current = atDefault(field);
      const btn = row.querySelector('[data-reset]');
      if (btn) {
        btn.classList.toggle('is-current', current);
        btn.classList.toggle('is-reset', !current);
        btn.setAttribute('aria-pressed', current ? 'true' : 'false');
        btn.title = current ? 'Already the default' : 'Restore the default';
      }
      const undo = row.querySelector('[data-undo]');
      if (undo) undo.hidden = !pending(path);
      let over = row.querySelector('.over');
      if (!current && !over) {
        const title = row.querySelector('.title');
        over = document.createElement('span');
        over.className = 'over';
        over.textContent = 'changed';
        title.appendChild(over);
      } else if (current && over) {
        over.remove();
      }
    }

    function markAllRows() {
      formEl.querySelectorAll('[data-row]').forEach((row) => markRow(row.getAttribute('data-row')));
    }

    function bindForm() {
      formEl.querySelectorAll('[data-path]').forEach((el) => {
        el.addEventListener('input', onEdit);
        el.addEventListener('change', onEdit);
      });
      formEl.querySelectorAll('[data-reset]').forEach((el) => {
        el.addEventListener('click', onReset);
      });
      formEl.querySelectorAll('[data-undo]').forEach((el) => {
        el.addEventListener('click', onUndo);
      });
      formEl.querySelectorAll('[data-expand]').forEach((el) => {
        el.addEventListener('click', () => el.closest('.row').classList.add('expanded'));
      });
      formEl.querySelectorAll('[data-more]').forEach((el) => {
        el.addEventListener('click', () => {
          const path = el.getAttribute('data-more');
          const panel = formEl.querySelector('[data-more-panel="' + path + '"]');
          if (!panel) return;
          const open = panel.hidden;
          panel.hidden = !open;
          el.setAttribute('aria-expanded', open ? 'true' : 'false');
        });
      });
      formEl.querySelectorAll('[data-copy]').forEach((el) => {
        el.addEventListener('click', async () => {
          const pre = el.closest('.example-block').querySelector('pre');
          const text = pre ? pre.textContent : '';
          try {
            await navigator.clipboard.writeText(text);
          } catch (_) {
            const ta = document.createElement('textarea');
            ta.value = text;
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            ta.remove();
          }
          const prev = el.textContent;
          el.textContent = 'Copied';
          setTimeout(() => { el.textContent = prev; }, 1200);
        });
      });
      // Visibility cascades: a child only shows when its parent row is
      // visible too, so enable-chains (e.g. pacing > typingPause >
      // charsPerSec) collapse together instead of leaving orphaned
      // grandchildren.
      const liveValue = (field) => {
        const el = formEl.querySelector('[data-path="' + field.path + '"]');
        return el ? parseCurrent(field, el) : valueFor(field);
      };
      const updateChild = (childPath) => {
        const isVisible = shownBy(childPath, liveValue);
        const childRow = formEl.querySelector('[data-row="' + childPath + '"]');
        if (childRow) {
          childRow.classList.toggle('hidden-field', !isVisible);
        }
        for (const grandPath of Object.keys(DEPS)) {
          if (DEPS[grandPath].parent === childPath) updateChild(grandPath);
        }
      };
      for (const [childPath, depInfo] of Object.entries(DEPS)) {
        const parentEl = formEl.querySelector('[data-path="' + depInfo.parent + '"]');
        if (!parentEl) continue;
        const onChange = () => updateChild(childPath);
        parentEl.addEventListener('change', onChange);
        parentEl.addEventListener('input', onChange);
      }
      Object.keys(DEPS).forEach(updateChild);
      markAllRows();
    }

    let navOpen = new Set(JSON.parse(localStorage.getItem('lumo-box-config-nav-open') || '[]'));
    let navInit = false;
    function saveNavOpen() {
      try { localStorage.setItem('lumo-box-config-nav-open', JSON.stringify([...navOpen])); } catch (e) {}
    }
    const subsOf = (id) => CATEGORIES.filter((c) => c.parent === id);
    const byId = new Map(CATEGORIES.map((c) => [c.id, c]));
    function depthOf(id) {
      let d = 0;
      let c = byId.get(id);
      while (c && c.parent) { d++; c = byId.get(c.parent); }
      return d;
    }
    function ancestorsOf(id) {
      const out = new Set();
      let c = byId.get(id);
      while (c && c.parent) { out.add(c.parent); c = byId.get(c.parent); }
      return out;
    }

    function ancestorOpen(id) {
      let c = byId.get(id);
      while (c && c.parent) {
        if (!navOpen.has(c.parent)) return false;
        c = byId.get(c.parent);
      }
      return true;
    }

    function openPath(id) {
      let changed = false;
      for (const p of ancestorsOf(id)) {
        if (!navOpen.has(p)) {
          navOpen.add(p);
          changed = true;
        }
      }
      if (changed) saveNavOpen();
    }

    function renderNav() {
      const q = query();
      // Parents never navigate: resolve a saved parent id down to its first leaf
      const activeCat = CATEGORIES.find((c) => c.id === active);
      if (activeCat && subsOf(activeCat.id).length) {
        navOpen.add(activeCat.id);
        saveNavOpen();
        active = subsOf(activeCat.id)[0].id;
      }
      if (!navInit) {
        navInit = true;
        openPath(active);
      }
      let html = '';
      let lastGroup = null;
      const activeChain = ancestorsOf(active);
      const visibleRows = (cat) => {
        if (!cat.parent) return true;
        for (const p of ancestorsOf(cat.id)) {
          if (!(q || navOpen.has(p))) return false;
        }
        return true;
      };
      for (const cat of CATEGORIES) {
        const subs = subsOf(cat.id);
        if (!visibleRows(cat)) continue;
        if (cat.parent) {
          // visible by ancestry (see visibleRows)
        } else if (cat.group && cat.group !== lastGroup && !q) {
          // Top-level group divider: a labeled, non-clickable section break
          // so the sidebar reads in blocks (Setup / Daily use / …) instead
          // of one long list to visually scan.
          lastGroup = cat.group;
          html += '<div class="nav-group"><span>' + escText(cat.group) + '</span></div>';
        }
        // Count only what the category actually shows: a search match alone
        // is not a visible row (dependency-hidden fields are collapsed).
        const shown = (f) => visible(f) && shownBy(f.path, valueFor);
        const own = fields.filter((f) => f.category === cat.id && shown(f)).length;
        const n = subs.length
          ? own + subs.reduce((s, c) => s + fields.filter((f) => f.category === c.id && shown(f)).length, 0)
          : own;
        if (q && n === 0) continue; // hide empty categories while searching
        const activeParent = (CATEGORIES.find((c) => c.id === active) || {}).parent;
        const on = !q && (cat.id === active || cat.id === activeParent) ? ' active' : '';
        const trail = !q && cat.id !== active && activeChain.has(cat.id) ? ' trail' : '';
        const depth = depthOf(cat.id);
        const sub = depth ? ' sub' : '';
        const depthStyle = depth > 1 ? ' style="--depth:' + depth + '"' : '';
        const caretOpen = !!q || navOpen.has(cat.id);
        const caret = subs.length
          ? '<span class="caret" data-toggle="' + cat.id + '" title="' + (caretOpen ? 'Collapse' : 'Expand') + '">' + (caretOpen ? '▾' : '▸') + '</span>'
          : '';
        html += '<button type="button" class="nav-item' + sub + on + trail + '"' + depthStyle + ' data-cat="' + cat.id + '">'
          + caret + '<span class="nav-label">' + escText(cat.title) + '</span><span class="count">' + n + '</span></button>';
      }
      navEl.innerHTML = html;
      navEl.querySelectorAll('[data-cat]').forEach((el) => {
        el.addEventListener('click', () => {
          const catId = el.getAttribute('data-cat');
          // Parent rows only expand/collapse — they never navigate
          if (subsOf(catId).length) {
            if (navOpen.has(catId)) {
              navOpen.delete(catId);
            } else {
              navOpen.add(catId);
              if (activeChain.has(catId) && !ancestorOpen(catId)) openPath(catId);
            }
            saveNavOpen();
            renderNav();
            return;
          }
          active = catId;
          openPath(catId);
          localStorage.setItem('lumo-box-config-cat', active);
          filterEl.value = '';
          render();
        });
      });
      navEl.querySelectorAll('[data-toggle]').forEach((el) => {
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          const id = el.getAttribute('data-toggle');
          if (navOpen.has(id)) navOpen.delete(id); else navOpen.add(id);
          saveNavOpen();
          renderNav();
        });
      });
    }

    function render() {
      const q = query();
      const searching = !!q;
      if (searching) {
        paneHead.innerHTML = '<h2>Search results</h2><p class="lede">Matches across every category.</p>';
        let html = '';
        for (const cat of CATEGORIES) {
          const list = fields.filter((f) => f.category === cat.id && visible(f));
          if (!list.length) continue;
          html += '<div class="group"><h2>' + escText(cat.title) + '</h2>' + renderFields(list) + '</div>';
        }
        formEl.innerHTML = html || '<p class="hint">Nothing matches.</p>';
        statusEl.textContent = fields.filter(visible).length + ' matches';
      } else {
        const cat = CATEGORIES.find((c) => c.id === active) || CATEGORIES[0];
        const subs = subsOf(cat.id);
        const own = fields.filter((f) => f.category === cat.id);
        const subLists = subs.map((s) => ({ cat: s, list: fields.filter((f) => f.category === s.id) }));
        const total = own.filter((f) => shownBy(f.path, valueFor)).length
          + subLists.reduce((n, s) => n + s.list.filter((f) => shownBy(f.path, valueFor)).length, 0);
        paneHead.innerHTML = '<h2>' + escText(cat.title) + '</h2><p class="lede">' + escText(cat.blurb) + '</p>';
        let html = own.length ? renderFields(own) : '';
        for (const s of subLists) {
          if (!s.list.length) continue;
          html += '<div class="subgroup"><h3 class="subgroup-title">' + escText(s.cat.title) + '</h3>' + renderFields(s.list) + '</div>';
        }
        formEl.innerHTML = html || '<p class="hint">Nothing in this category.</p>';
        statusEl.textContent = total + ' settings';
      }
      renderNav();
      bindForm();
      updateButtons();
      resetAllBtn.disabled = false;
    }

    function updateButtons() {
      const hasChanges = dirty.size > 0 || resets.size > 0;
      saveRestartBtn.disabled = !hasChanges;
    }

    function onEdit(ev) {
      const el = ev.target;
      if (el.tagName === 'INPUT' && el.inputMode === 'decimal') {
        el.value = el.value.replace(/,/g, '.');
      }
      const path = el.getAttribute('data-path');
      const field = fields.find((f) => f.path === path);
      const parsed = parseCurrent(field, el);
      if (field.kind === 'secret') {
        if (el.value === '') {
          dirty.delete(path);
          resets.delete(path);
        } else {
          resets.delete(path);
          dirty.set(path, el.value);
        }
        markRow(path);
        updateButtons();
        return;
      }
      resets.delete(path);
      if (JSON.stringify(parsed) === JSON.stringify(field.value)) {
        dirty.delete(path);
      } else {
        dirty.set(path, (field.kind === 'boolean' || field.kind === 'number') ? parsed : el.value);
      }
      markRow(path);
      updateButtons();
    }

    function onReset(ev) {
      const path = ev.currentTarget.getAttribute('data-reset');
      const field = fields.find((f) => f.path === path);
      if (!field || (field.kind === 'secret' && !field.clearable)) return;
      if (atDefault(field) && !pending(path)) return;
      applyValue(field, field.defaultValue);
      dirty.delete(path);
      resets.add(path);
      markRow(path);
      updateButtons();
    }

    function onUndo(ev) {
      const path = ev.currentTarget.getAttribute('data-undo');
      const field = fields.find((f) => f.path === path);
      if (!field) return;
      applyValue(field, field.value);
      dirty.delete(path);
      resets.delete(path);
      markRow(path);
      updateButtons();
    }

    async function load() {
      const res = await fetch('/v1/config');
      if (!res.ok) throw new Error('Could not load config');
      const data = await res.json();
      fields = data.fields;
      render();
    }

    async function waitUntilUp(tries = 60) {
      for (let i = 0; i < tries; i++) {
        await new Promise((r) => setTimeout(r, 500));
        try {
          const ping = await fetch('/health', { cache: 'no-store' });
          if (ping.ok) return;
        } catch (_) { /* still down */ }
      }
      throw new Error('Server did not come back. Docker should restart it; if you started it by hand, start it again, then press F5.');
    }

    filterEl.addEventListener('input', () => {
      searchWrap.classList.toggle('has-text', filterEl.value !== '');
      render();
    });
    searchClearBtn.addEventListener('click', () => {
      if (filterEl.value === '') return;
      filterEl.value = '';
      searchWrap.classList.remove('has-text');
      render();
      filterEl.focus();
    });

    async function putConfig(payload) {
      saveRestartBtn.disabled = true;
      resetAllBtn.disabled = true;
      try {
        const res = await fetch('/v1/config', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Save failed');
        dirty.clear();
        resets.clear();
        updateButtons();
        showToast('Configuration saved and reloaded.', 'ok');
        await load();
        window.dispatchEvent(new CustomEvent('lumo-box-config-saved', {
          detail: { paths: Object.keys(payload.changes || {}) },
        }));
      } catch (err) {
        showToast(err.message || 'Save failed', 'err');
        saveRestartBtn.disabled = false;
        resetAllBtn.disabled = false;
      }
    }

    resetAllBtn.addEventListener('click', () => {
      if (!confirm('Reset all visible fields to defaults? This does not save — refresh to undo.')) return;
      for (const field of fields) {
        if (field.kind === 'secret' || field.noDefault) continue;
        applyValue(field, field.defaultValue);
        dirty.delete(field.path);
        resets.add(field.path);
      }
      markAllRows();
      updateButtons();
    });

    restartBtn.addEventListener('click', async () => {
      if (!confirm('Restart the server now? Unsaved changes will be lost.')) return;
      restartBtn.disabled = true;
      showToast('Restarting...', 'muted');
      try {
        await fetch('/v1/restart', { method: 'POST' });
        showToast('Waiting for the server...', 'muted');
        await waitUntilUp();
        localStorage.setItem('lumo-box-toast', JSON.stringify({msg: 'Server restarted successfully.', type: 'ok'}));
        location.reload();
      } catch (err) {
        showToast(err.message || 'Restart failed', 'err');
        restartBtn.disabled = false;
      }
    });

    saveRestartBtn.addEventListener('click', () => {
      putConfig({ changes: Object.fromEntries(dirty), resets: [...resets] });
    });

    const ioDialog = document.getElementById('ioDialog');
    const ioTitle = document.getElementById('ioTitle');
    const ioHint = document.getElementById('ioHint');
    const ioTextEl = document.getElementById('ioText');
    const ioSecretsLbl = document.getElementById('ioSecretsLbl');
    const ioSecretsEl = document.getElementById('ioSecrets');
    const ioKeyRow = document.getElementById('ioKeyRow');
    const ioKeyEl = document.getElementById('ioKey');
    const ioReport = document.getElementById('ioReport');
    const ioCopyBtn = document.getElementById('ioCopy');
    const ioValidateBtn = document.getElementById('ioValidate');
    const ioApplyBtn = document.getElementById('ioApply');
    const ioCloseBtn = document.getElementById('ioClose');
    let ioMode = 'export';

    function ioShowReport(text, type) {
      ioReport.textContent = text;
      ioReport.className = 'io-report ' + type;
      ioReport.hidden = false;
    }

    function openIo(mode) {
      ioMode = mode;
      const isExport = mode === 'export';
      ioTitle.textContent = isExport ? 'Export config' : 'Import config';
      ioHint.textContent = isExport
        ? 'Snapshot of every setting that differs from the defaults. Copy it somewhere safe, or paste it into another instance. '
          + 'With secrets unchecked, tokens stay private but must be re-entered on the target.'
          + (LOCAL_UI ? ' On this machine, secrets export freely.' : ' Exporting secrets additionally asks for the API key.')
        : 'Paste an exported snapshot, then Validate to preview what would change. Apply merges it into your config '
          + '(existing local values are kept unless the snapshot sets them).';
      ioSecretsLbl.style.display = isExport ? '' : 'none';
      ioCopyBtn.hidden = !isExport;
      ioValidateBtn.hidden = isExport;
      ioApplyBtn.hidden = isExport;
      ioSecretsEl.checked = false;
      ioKeyRow.hidden = true;
      ioKeyEl.value = '';
      ioTextEl.value = '';
      ioReport.hidden = true;
      ioReport.textContent = '';
      ioDialog.showModal();
    }

    async function runExport() {
      try {
        const wantSecrets = ioSecretsEl.checked;
        // Loopback exports secrets without a key (server-side rule); the
        // key prompt only guards remote, cookie-unlocked sessions.
        const key = wantSecrets && !LOCAL_UI ? ioKeyEl.value.trim() : '';
        if (wantSecrets && !LOCAL_UI && !key) {
          ioShowReport('Enter the API key to export secrets.', 'err');
          return;
        }
        const headers = wantSecrets && key ? { 'Authorization': 'Bearer ' + key } : {};
        const res = await fetch('/v1/config/export?secrets=' + (wantSecrets ? 'true' : 'false'), { headers });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Export failed');
        ioTextEl.value = JSON.stringify(data, null, 2);
        if (ioReport.hidden === false) { ioReport.hidden = true; }
      } catch (err) {
        ioShowReport(err.message || 'Export failed', 'err');
      }
    }

    exportBtn.addEventListener('click', async () => {
      openIo('export');
      await runExport();
    });

    importBtn.addEventListener('click', () => openIo('import'));

    ioSecretsEl.addEventListener('change', async () => {
      if (ioMode !== 'export') return;
      ioKeyRow.hidden = !ioSecretsEl.checked;
      await runExport();
    });

    ioCopyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(ioTextEl.value);
        showToast('Copied to clipboard.', 'ok');
      } catch (_) {
        ioTextEl.select();
        document.execCommand('copy');
      }
    });

    async function doImport(dryRun) {
      try {
        const res = await fetch('/v1/config/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dryRun, snapshot: ioTextEl.value }),
        });
        const data = await res.json();
        if (!res.ok) {
          ioShowReport(data.error || 'Import failed', 'err');
          return;
        }
        const r = data.report;
        const lines = [];
        if (r.overwrites.length) {
          lines.push('Changes:');
          for (const o of r.overwrites) {
            const fmt = (v) => v === undefined ? '(default)' : JSON.stringify(v);
            lines.push('  ' + o.path + ': ' + fmt(o.from) + ' \u2192 ' + fmt(o.to));
          }
        }
        if (r.migrated.length) lines.push('Renamed: ' + r.migrated.map((m) => m.from + ' \u2192 ' + m.to).join(', '));
        if (r.dropped.length) lines.push('Ignored (not in this version): ' + r.dropped.join(', '));
        if (r.warnings.length) lines.push('Warnings:\\n  ' + r.warnings.join('\\n  '));
        const noop = r.unchanged.length ? ', ' + r.unchanged.length + ' already up to date' : '';
        lines.push('');
        lines.push(r.overwrites.length + ' setting(s) to change' + noop + (dryRun ? '. Press Apply.' : ' imported.'));
        ioShowReport(lines.join('\\n'), 'ok');
        ioReport.dataset.overwrites = r.overwrites.length;
        if (!dryRun) {
          dirty.clear();
          resets.clear();
          updateButtons();
          showToast('Config imported and reloaded.', 'ok');
          await load();
        }
      } catch (err) {
        ioShowReport(err.message || 'Import failed', 'err');
      }
    }

    ioValidateBtn.addEventListener('click', () => doImport(true));
    ioApplyBtn.addEventListener('click', () => {
      const proceed = confirm('Apply the snapshot? This merges ' + countOverwritesHint() + ' change(s) into your config and re-saves it.');
      if (proceed) doImport(false);
    });
    ioCloseBtn.addEventListener('click', () => ioDialog.close());

    function countOverwritesHint() {
      return ioReport.dataset.overwrites || '?';
    }

    load().catch((err) => {
      statusEl.className = 'err';
      statusEl.textContent = err.message || 'Load failed';
    });

    const storedToast = localStorage.getItem('lumo-box-toast');
    if (storedToast) {
      localStorage.removeItem('lumo-box-toast');
      try {
        const t = JSON.parse(storedToast);
        showToast(t.msg, t.type);
      } catch (_) {}
    }
  </script>`;
  return htmlPage({
    title: "Settings · Lumo-Box",
    body,
    wide: true,
    extraCss,
    page: "config",
    version: VERSION,
    localUi,
  });
}

export function createConfigRouter(
  app: Application,
  hooks: ConfigRouterHooks = {},
): Router {
  const router = Router();
  /** Config-save rate limit + config.yaml health gate for the mutating
   * /v1/config routes (4x preamble before this helper existed). */
  function guardConfigSave(req: Request, res: Response): boolean {
    if (!allowSave.allow(clientIp(req))) {
      res
        .status(429)
        .json({ error: "Too many config saves. Wait a few minutes." });
      return false;
    }
    return guardConfigFile(res);
  }

  function guardConfigFile(res: Response): boolean {
    const status = checkConfigFile();
    if (status.error) {
      res.status(500).json({ error: status.error });
      return false;
    }
    return true;
  }

  router.get("/config", (req: Request, res: Response) => {
    const isAuthenticated = app.isAuthenticated();
    res
      .type("html")
      .send(renderConfigPage(isAuthenticated, isLocalRequest(req)));
  });

  router.get("/v1/config", (_req: Request, res: Response) => {
    if (!guardConfigFile(res)) return;
    const defaults = loadDefaultsYaml();
    const user = sanitizeUserConfigForDeployment(loadConfigYaml());
    const fields = walkConfigFields(defaults, user).filter(
      (field) => !isLockedPath(field.path),
    );
    res.json({
      fields,
      current: redactSecrets(user),
    });
  });

  router.get("/v1/config/export", (req: Request, res: Response) => {
    if (!guardConfigFile(res)) return;
    const includeSecrets = req.query.secrets === "true";
    if (includeSecrets && !isLocalRequest(req) && !hooks.hasBearerAuth?.(req)) {
      res.status(403).json({
        error:
          "Exporting secrets requires re-authentication. Unlock locally or send the API key as a Bearer header on this request.",
      });
      return;
    }
    const defaults = loadDefaultsYaml();
    const snapshot = buildConfigSnapshot(
      defaults,
      loadConfigYaml(),
      VERSION,
      includeSecrets,
      SECRET_PATHS,
    );
    const { changes, skipped } = withoutLockedChanges(snapshot.changes);
    snapshot.changes = changes;
    if (skipped.length) snapshot.lockedSkipped = skipped;
    logger.info(
      { overrides: Object.keys(snapshot.changes).length, includeSecrets },
      "Config exported",
    );
    res.json(snapshot);
  });

  /** ZodError -> the flat "Invalid config: a.b: msg; c.d: msg" body
   * shared by import and PUT (single format for config validation). */
  const formatZodIssues = (error: ZodError): { error: string } => ({
    error: `Invalid config: ${error.issues
      .map((e) => `${e.path.join(".")}: ${e.message}`)
      .join("; ")}`,
  });

  /** Shared save tail of both routes: validated edits -> YAML write ->
   * in-memory hot-reload (a failed reload keeps the saved YAML; the
   * process re-reads it on next start). Throws upward for the route
   * catch blocks. */
  const saveEditsAndReload = (edits: ConfigEdits): void => {
    const defaults = loadDefaultsYaml();
    const next = applyConfigEdits(loadConfigYaml(), defaults, edits);
    parseServerUserConfig(next);
    const removed: string[] = [];
    if (pruneUnknownConfig(loadConfigYaml(), defaults).removed.length > 0) {
      // Save writes a cleaned file below — keep the previous version.
      backupConfigYaml();
    }
    updateConfigYaml((doc) => {
      applyEditsToDocument(doc, defaults, edits);
      // Retired keys and leftovers from old config shapes never linger
      // on disk: every editor save (and import) writes a cleaned file.
      // Legacy lifted sections are moved to their current paths first.
      removed.push(...cleanupConfigDocument(doc, defaults));
    });
    if (removed.length > 0) {
      logger.info(
        { removed, backup: "config.yaml.bak" },
        "Removed obsolete config keys on save (previous file kept as config.yaml.bak)",
      );
    }
    try {
      reloadConfig();
      resetUpdateCache();
      if (getConfigMode() === "server") startUpdateChecker();
    } catch (error) {
      logger.warn(
        { error },
        "Saved YAML but could not hot-reload in-memory config",
      );
    }
  };

  router.post("/v1/config/import", (req: Request, res: Response) => {
    if (!guardConfigSave(req, res)) return;
    if (!guardConfigFile(res)) return;
    const body = req.body ?? {};
    const raw =
      typeof body.snapshot === "string"
        ? body.snapshot
        : JSON.stringify(body.snapshot ?? null);
    try {
      const snapshot = parseConfigSnapshot(raw);
      const defaults = loadDefaultsYaml();
      const user = loadConfigYaml();
      const planned = planConfigImport(
        snapshot,
        defaults,
        VERSION,
        user,
        SECRET_PATHS,
      );
      const { changes, skipped: hostOnlySkipped } = withoutHostOnlyChanges(
        planned.edits.changes,
      );
      const { changes: deploymentKept, skipped: lockedSkipped } =
        withoutLockedChanges(changes);
      const edits: ConfigEdits = { ...planned.edits, changes: deploymentKept };
      const report = { ...planned.report, hostOnlySkipped, lockedSkipped };
      if (body.dryRun === true) {
        res.json({ dryRun: true, report });
        return;
      }
      saveEditsAndReload(edits);
      logger.info(
        {
          imported: report.imported.length,
          migrated: report.migrated.length,
          dropped: report.dropped.length,
        },
        "Config imported via /config",
      );
      res.json({ success: true, message: "Imported.", report });
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).json(formatZodIssues(error));
        return;
      }
      const message = errorMessage(error, "Import failed");
      logger.error({ error }, "Can't import config via /config");
      res.status(400).json({ error: message });
    }
  });

  router.put("/v1/config", (req: Request, res: Response) => {
    if (!guardConfigSave(req, res)) return;

    if (!guardConfigFile(res)) return;

    const body = req.body ?? {};

    try {
      const defaults = loadDefaultsYaml();
      const edits: ConfigEdits =
        body.resetAll === true
          ? resetAllEdits(defaults)
          : {
              changes:
                body.changes && typeof body.changes === "object"
                  ? (body.changes as Record<string, unknown>)
                  : {},
              resets: Array.isArray(body.resets)
                ? body.resets.filter((p: unknown) => typeof p === "string")
                : [],
            };
      const blocked = hostOnlyChanges(edits.changes);
      if (blocked.length > 0) {
        logger.warn(
          { paths: blocked },
          "Refused web edit of host-only settings",
        );
        res
          .status(403)
          .json({ error: `${HOST_ONLY_MESSAGE} (${blocked.join(", ")})` });
        return;
      }
      const locked = [
        ...lockedChanges(edits.changes),
        ...(edits.resets ?? []).filter(isLockedPath),
      ];
      if (locked.length > 0) {
        logger.warn({ paths: locked }, "Refused web edit of locked settings");
        res.status(403).json({
          error: `${LOCKED_MESSAGE} (${locked.join(", ")})`,
        });
        return;
      }
      saveEditsAndReload(edits);
      const changedPaths =
        body.resetAll === true
          ? ["resetAll"]
          : [
              ...Object.keys(edits.changes ?? {}),
              ...(edits.resets ?? []).map((p) => `reset:${p}`),
            ];
      logger.info({ paths: changedPaths }, "Config updated via /config");

      res.json({
        success: true,
        message: "Saved.",
      });
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).json(formatZodIssues(error));
        return;
      }
      const message = errorMessage(error, "Save failed");
      logger.error({ error }, "Can't save config via /config");
      res.status(400).json({ error: message });
    }
  });

  router.post("/v1/restart", (_req: Request, res: Response) => {
    logger.info("Restart requested via /v1/restart — exiting now");
    res.json({ success: true, message: "Restarting…" });
    setTimeout(() => {
      try {
        hooks.onSaved?.();
      } catch (e) {
        logger.error({ e }, "Restart hook failed");
      }
    }, 100);
  });

  /** Graceful stop for good: the process ends and nothing respawns it.
   * Supervisors (Docker restart policy) may still recreate the container;
   * a hand-started process simply terminates. The exit happens after the
   * response reached the client, via the onShutdown hook. */
  router.post("/v1/shutdown", (_req: Request, res: Response) => {
    logger.info("Shutdown requested via /v1/shutdown — stopping for good");
    res.json({ success: true, message: "Shutting down…" });
    res.on("finish", () => {
      if (!hooks.onShutdown) return;
      try {
        hooks.onShutdown();
      } catch (e) {
        logger.error({ e }, "Shutdown hook failed");
      }
    });
  });

  return router;
}
