// Only what a finding has cost this reader. Style is free.
import globals from 'globals';

const everywhere = {
  'no-undef': 'error',
  'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
  // An error nobody hears of: handle it, log it, or say in the block why not.
  'no-empty': 'error',
  'no-useless-assignment': 'error',
  'no-unreachable': 'error',
  'no-dupe-keys': 'error',
  'no-unsafe-finally': 'error',
};
// At a PDF's own address the page belongs to another site (docs/in-place.md):
// there these reach that site, not the daemon.
const through = (name, instead) => ({ name, message: `Use ${instead}: at a PDF's own address this is the other site's (assets/overlay-daemon.js).` });
const foreign = {
  fetch: 'core.fetch', localStorage: 'overlay-prefs.js or overlay-state.js', sessionStorage: 'overlay-prefs.js or overlay-state.js',
  location: 'core.location', history: 'core.history', XMLHttpRequest: 'core.fetch',
};

// Shared between extension/{background,bridge}.js and the files they load first.
const worker = ['DAEMON', 'arxivRevision', 'arxivRoot', 'arxivSection', 'arxivTail', 'isPdf', 'readSection',
  'reportSourceError', 'sectionBytes', 'uploadResponse'];
// Of the extension's worker, which verify-extension.cjs evaluates code in.
const inWorker = ['_appliedRulesKey', 'opening', 'streamPdfs', 'syncCachedRules', 'toggleCurrentPdf'];
const readable = (names) => Object.fromEntries(names.map((name) => [name, 'readonly']));

export default [
  { ignores: ['tmp/**', '**/.venv/**', 'daemon/build/**', 'output/**', 'conversations/**'] },
  { linterOptions: { reportUnusedDisableDirectives: 'error', noInlineConfig: true } },
  { files: ['**/*.{js,cjs,mjs}'], languageOptions: { ecmaVersion: 2025, sourceType: 'module' }, rules: everywhere },
  { files: ['assets/**/*.js'], languageOptions: { globals: globals.browser } },
  {
    files: ['assets/overlay-*.js'],
    ignores: ['assets/overlay-daemon.js'],
    rules: {
      'no-restricted-globals': ['error', ...Object.entries(foreign).map(([name, instead]) => through(name, instead))],
      'no-restricted-properties': ['error', ...['fetch', 'localStorage', 'sessionStorage'].map((property) => (
        { object: 'window', property, message: through(property, foreign[property]).message }))],
    },
  },
  {
    files: ['assets/overlay*.js'],
    ignores: ['assets/overlay-document.js'],
    rules: {
      'no-restricted-syntax': ['error', ...[
        'CallExpression[callee.object.name="root"][callee.property.name=/^scroll(To|By)?$/]',
        'AssignmentExpression[left.object.name="root"][left.property.name=/^scroll(Top|Left)$/]',
      ].map((selector) => ({ selector, message: 'Use documentModel.scrollTo or scrollBy: only they end a smooth scroll that is running.' }))],
    },
  },
  {
    // Its own smooth scrolls: Chromium's end in the wrong place when a jump comes between.
    files: ['assets/overlay-document.js'],
    rules: { 'no-restricted-syntax': ['error', { selector: 'Property[key.name="behavior"][value.value="smooth"]', message: 'Use glideTo.' }] },
  },
  {
    files: ['extension/**/*.js'],
    languageOptions: { sourceType: 'script', globals: { ...globals.browser, ...globals.webextensions, ...globals.serviceworker, ...readable(worker) } },
    rules: { 'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', vars: 'local' }] },
  },
  {
    // Playwright runs parts of these files in the page.
    files: ['**/*.cjs'],
    languageOptions: { sourceType: 'commonjs', globals: { ...globals.node, ...globals.browser, ...globals.webextensions } },
  },
  { files: ['scripts/verify-extension.cjs'], languageOptions: { globals: readable(inWorker) } },
  { files: ['**/*.mjs'], languageOptions: { globals: globals.node } },
];
