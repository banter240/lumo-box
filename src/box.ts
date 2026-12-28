#!/usr/bin/env node

import arg from 'arg';
import { initConfig, getLogConfig, isUsingConfigDefaults, obsoleteUserConfigKeys } from './app/config.js';
import { getConfigPath } from './app/config-file.js';
import { initLogger, logger } from './app/logger.js';
import { print, printAuthHelp, printHelp, printServerHelp, printUpdateHelp } from './app/terminal.js';
import { setDataDir } from './app/paths.js';
import './shims/uint8array-base64-polyfill.js';
import { errorMessage } from "./app/errors.js";
import { VERSION } from './app/version.js';

// stopAtPositional ensures --help after a subcommand is passed to the subcommand
const args = arg({
  '--help': Boolean,
  '-h': '--help',
  '--version': Boolean,
  '-v': '--version',
  '--home': String,
}, {
  permissive: true,
  stopAtPositional: true,
  argv: process.argv.slice(2)
});

if (args['--version']) {
  print(VERSION);
  process.exit(0);
}

if (args['--home']) {
  setDataDir(args['--home']);
}

// Runs before initConfig: the file it repairs is the one initConfig would
// reject.
if (args._[0] === 'config' && args._[1] === 'clean') {
  const { runConfigCleanCommand } = await import('./app/config-clean.js');
  process.exit(runConfigCleanCommand(args._.slice(2)));
}

const mode = args._[0] === 'server' ? 'server' : 'cli';
initConfig(mode);
initLogger(getLogConfig());
{
  const obsolete = obsoleteUserConfigKeys();
  if (obsolete.length > 0) {
    logger.warn(
      { keys: obsolete },
      "config.yaml contains keys that are no longer in config.defaults.yaml; they are ignored and will be removed on the next config save",
    );
  }
}
if (isUsingConfigDefaults()) {
  logger.info(`No config.yaml found at ${getConfigPath()}, using defaults.`);
}

// Handle --help for main command and subcommands
if (args['--help'] || args._.includes('--help') || args._.includes('-h')) {
  switch (args._[0]) {
    case 'auth': printAuthHelp(); break;
    case 'server': printServerHelp(); break;
    case 'update': printUpdateHelp(); break;
    default: printHelp();
  }
  process.exit(0);
}


// Handle uncaught errors with proper log flush (stack trace depends on log.target config)
async function handleFatalError(error: unknown): Promise<never> {
  logger.fatal({ error });
  await new Promise<void>((resolve) => logger.flush(() => resolve()));
  process.exit(1);
}
process.on('unhandledRejection', handleFatalError);
process.on('uncaughtException', handleFatalError);

// Route commands
if (args._[0] === 'auth') {
  const { runAuthCommand } = await import('./auth/authenticate.js');
  await runAuthCommand(args._.slice(1));
  process.exit(0);
} else if (args._[0] === 'update') {
  const { checkForUpdate, applyUpdate, recreatePeer } = await import('./app/updates.js');
  const sub = args._[1];
  try {
    if (sub === 'recreate') {
      await recreatePeer(args._[2] || 'lumo-box');
      process.exit(0);
    }
    if (sub === 'apply') {
      const result = await applyUpdate();
      print(result.message);
      process.exit(result.ok ? 0 : 1);
    }
    const status = await checkForUpdate();
    if (status.error) {
      print(`Update check failed: ${status.error}`);
      process.exit(1);
    }
    if (!status.available) {
      print(`Up to date (${status.current}) on ${status.channel} / ${status.repository}.`);
      process.exit(0);
    }
    print(`Update available: ${status.current} → ${status.latest} (${status.channel})`);
    if (status.latestUrl) print(status.latestUrl);
    if (status.canApply) print('Apply with: lumo_box update apply');
    else if (status.applyHint) print(status.applyHint);
    process.exit(0);
  } catch (error) {
    print(`Update failed: ${errorMessage(error)}`);
    process.exit(1);
  }
} else if (args._[0] === 'server') {
  const { Application } = await import('./app/index.js');
  const { APIServer } = await import('./api/server.js');

  logger.info('Starting lumo-box API Server...');

  const app = await Application.create({ allowMissingVault: true });
  const apiServer = new APIServer(app);
  await apiServer.start();

  process.on('SIGINT', () => { logger.info('\nShutting down...'); process.exit(0); });
  process.on('SIGTERM', () => { logger.info('\nShutting down...'); process.exit(0); });
} else {
  // Default: CLI chat
  const { Application } = await import('./app/index.js');
  const { CLIClient } = await import('./cli/client.js');

  logger.info('Starting lumo-box cli...');
  const app = await Application.create();
  const cliClient = new CLIClient(app);
  await cliClient.run();
  process.exit(0);
}
