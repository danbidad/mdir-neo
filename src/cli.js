#!/usr/bin/env node

import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { installShell, uninstallShell } from './shell/install-mcd.js';
import { detectSystemLocale, getHelpText, normalizeLang, t } from './i18n/index.js';

export function parseCliArgs(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      mcd: { type: 'boolean' },
      'mcd-only': { type: 'boolean' },
      'install-shell': { type: 'boolean' },
      'uninstall-shell': { type: 'boolean' },
      theme: { type: 'string' },
      'color-mode': { type: 'string' },
      lang: { type: 'string' },
      'no-animation': { type: 'boolean' },
      'print-cwd-file': { type: 'string' },
    },
  });
  const mcdOnly = Boolean(values['mcd-only']);
  const tree = Boolean(values.mcd) || mcdOnly;
  const paths = positionals;
  if (
    paths.length > 1
    || (values.theme !== undefined && !['mdir', 'nc', 'black', 'blue'].includes(values.theme))
    || (values['color-mode'] !== undefined && !['auto', 'ansi16', 'vga', 'truecolor'].includes(values['color-mode']))
    || (values.lang !== undefined && normalizeLang(values.lang) === null)
    || values['print-cwd-file'] === ''
  ) {
    throw new Error('INVALID_CLI_ARGS');
  }
  return { values, tree, mcdOnly, path: paths[0] };
}

async function main() {
  let lang = detectSystemLocale();
  try {
    const { values, tree, mcdOnly, path: targetPath } = parseCliArgs(process.argv.slice(2));
    if (values.lang) {
      lang = normalizeLang(values.lang) ?? lang;
    }
    if (values.help) {
      console.log(getHelpText(lang));
    } else if (values.version) {
      const manifest = await readFile(new URL('../package.json', import.meta.url), 'utf8');
      console.log(JSON.parse(manifest).version);
    } else if (values['install-shell']) {
      const { shell, profilePath, cmdWrapperPath } = await installShell();
      console.log(t('cli.shellInstalled', { shell, profilePath }, lang));
      if (cmdWrapperPath) {
        console.log(t('cli.shellCmdInstalled', { cmdWrapperPath }, lang));
      }
      console.log(t('cli.shellRestartHint', {}, lang));
    } else if (values['uninstall-shell']) {
      const { shell, profilePath, removed, cmdWrapperPath } = await uninstallShell();
      if (removed) {
        console.log(t('cli.shellRemoved', { shell, profilePath }, lang));
      }
      if (cmdWrapperPath) {
        console.log(t('cli.shellCmdRemoved', { cmdWrapperPath }, lang));
      }
      if (!removed && !cmdWrapperPath) {
        console.log(t('cli.shellNotFound', { shell, profilePath }, lang));
      }
    } else if (!process.stdin.isTTY || !process.stdout.isTTY) {
      console.error(t('cli.ttyRequired', {}, lang));
      process.exitCode = 1;
    } else {
      const { start } = await import('./app.js');
      await start(resolve(targetPath ?? '.'), tree, {
        mcdOnly,
        theme: values.theme,
        colorMode: values['color-mode'],
        noAnimation: Boolean(values['no-animation']),
        printCwdFile: values['print-cwd-file'],
      });
      // Exit immediately after cleanup so stray background probes/handles cannot hold the shell prompt.
      process.exit(process.exitCode ?? 0);
    }
  } catch (error) {
    if (error.code?.startsWith('ERR_PARSE_ARGS') || error.message === 'INVALID_CLI_ARGS') {
      console.error(getHelpText(lang));
      process.exitCode = 2;
    } else {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(process.argv[1]);
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  await main();
}
