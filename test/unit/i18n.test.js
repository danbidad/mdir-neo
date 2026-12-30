import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SUPPORTED_LANGS,
  detectSystemLocale,
  getHelpText,
  normalizeLang,
  t,
} from '../../src/i18n/index.js';
import { parseCliArgs } from '../../src/cli.js';

test('normalizeLang handles region and encoding suffixes and rejects unknown codes', () => {
  assert.equal(normalizeLang('ko-KR'), 'ko');
  assert.equal(normalizeLang('ja_JP.UTF-8'), 'ja');
  assert.equal(normalizeLang('zh-CN'), 'zh');
  assert.equal(normalizeLang('es_ES'), 'es');
  assert.equal(normalizeLang('fr-FR'), 'fr');
  assert.equal(normalizeLang('de_DE.UTF-8'), 'de');
  assert.equal(normalizeLang('en-US'), 'en');
  assert.equal(normalizeLang('xx-YY'), null);
});

test('detectSystemLocale honors env precedence and falls back to en', () => {
  assert.equal(detectSystemLocale({ env: { MDIR_LANG: 'ja', LANG: 'ko_KR.UTF-8' } }), 'ja');
  assert.equal(detectSystemLocale({ env: { LC_ALL: 'de_DE.UTF-8', LANG: 'fr_FR.UTF-8' } }), 'de');
  assert.equal(detectSystemLocale({ env: {}, fallbackLocale: 'es-MX' }), 'es');
  assert.equal(detectSystemLocale({ env: {}, fallbackLocale: 'pt-BR', useIntl: false }), 'en');
});

test('getHelpText and t return localized strings for all supported languages', () => {
  for (const lang of SUPPORTED_LANGS) {
    const help = getHelpText(lang);
    assert.ok(help.includes('--mcd-only'), `help missing --mcd-only for ${lang}`);
    assert.ok(help.includes('--install-shell'), `help missing --install-shell for ${lang}`);
    assert.ok(help.includes('--lang'), `help missing --lang for ${lang}`);
  }
  assert.ok(getHelpText('ko').includes('사용법:'));
  assert.ok(getHelpText('ja').includes('使い方:'));
  assert.ok(getHelpText('zh').includes('用法:'));
  assert.ok(getHelpText('es').includes('Uso:'));
  assert.ok(getHelpText('fr').includes('Utilisation :'));
  assert.ok(getHelpText('de').includes('Verwendung:'));
  assert.ok(getHelpText('en').includes('Usage:'));

  const msg = t('cli.shellInstalled', { shell: 'pwsh', profilePath: '/tmp/p' }, 'en');
  assert.equal(msg, 'Installed shell functions (m, mcd) for pwsh: /tmp/p');
  assert.equal(t('missing.key', {}, 'ko'), 'missing.key');
});

test('parseCliArgs accepts --lang for supported locales and rejects unknown ones', () => {
  assert.equal(parseCliArgs(['--lang', 'ja', '--help']).values.lang, 'ja');
  assert.throws(() => parseCliArgs(['--lang', 'klingon']), /INVALID_CLI_ARGS/);
});
