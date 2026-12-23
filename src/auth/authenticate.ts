/**
 * Authentication module for lumo-box
 *
 * Usage (via CLI):
 *   lumo_box auth              - Open /auth (Proton sign-in, like the desktop app)
 *   lumo_box auth rclone       - Paste rclone config
 *   lumo_box auth status
 *
 * Updates config.yaml with selected values after successful auth.
 */

import { authMethodSchema } from '../app/config.js';
import { logger } from '../app/logger.js';
import { runRcloneAuthentication } from './rclone/authenticate.js';
import { AuthProvider } from './providers/index.js';
import { printStatus, printSummary, runStatus } from './status.js';
import { updateAuthConfig } from './update-config.js';
import { print } from '../app/terminal.js';
import { openInSystemBrowser } from '../app/open-url.js';
import { getServerConfig } from '../app/config.js';
import { PORTS } from '../app/const.js';
import { errorMessage } from "../app/errors.js";

function localAuthUrl(): string {
  return `http://127.0.0.1:${getServerConfig().port || PORTS.BOX}/auth`;
}

function offerLocalAuthPage(): void {
  const url = localAuthUrl();
  print(`Log in in your browser (any OS):\n  ${url}\n`);
  try {
    openInSystemBrowser(url);
  } catch (error) {
    logger.warn({ error }, 'Could not open the system browser');
  }
}

export async function runAuthCommand(argv: string[]): Promise<void> {
  const subArg = argv[0];

  if (subArg === 'status') {
    return runStatus();
  }

  print('=== lumo-box authentication ===\n');

  if (!subArg) {
    offerLocalAuthPage();
    print('The server must be running (`lumo_box server`). Sign in on that page.');
    print('Fallback: lumo_box auth rclone');
    return;
  }

  const method = authMethodSchema.safeParse(subArg).data;
  if (!method) {
    print(`Unknown method: ${subArg}`);
    print('Use: lumo_box auth | lumo_box auth rclone | lumo_box auth status');
    process.exit(1);
  }

  print(`Auth method: ${method}\n`);

  try {
    let persistedMethod = method;

    switch (method) {
      case 'rclone':
        await runRcloneAuthentication();
        break;
      default:
        throw new Error(`Unknown auth method: ${method}`);
    }

    // Flush logger before showing status (pino is async)
    logger.flush();
    await new Promise(resolve => setTimeout(resolve, 100));

    updateAuthConfig({ method: persistedMethod });

    // Show status after extraction - reload from vault
    const provider = await AuthProvider.create();
    const status = provider.getStatus();
    printStatus(status);
    printSummary(status, provider);

    print('\nYou can now run: lumo_box or lumo_box server');
  } catch (error) {
    const message = errorMessage(error);
    logger.error({ err: error }, `Authentication failed: ${message}`);
    process.exit(1);
  }
}
