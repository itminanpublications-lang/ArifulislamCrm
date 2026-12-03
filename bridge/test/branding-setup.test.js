'use strict';

// Static checks for the branding / Agents-level batch: the DASHBOARD_SCRIPTS value in the docs, in
// setup/part_h_frontend_config.rb and on disk agree; the overlay views and locale carry no Chatwoot text or
// link; nothing from enterprise/ is in the overlay. Nothing is run, nothing leaves this machine.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8').split('\r\n').join('\n');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const SCRIPT_LINES = [
  '<link rel="stylesheet" href="/panel/ui-tweaks.css">',
  '<script src="/panel/ui-strings.js" defer></script>',
  '<script src="/panel/ui-tweaks.js" defer></script>',
  '<link rel="stylesheet" href="/panel/call-widget.css">',
  '<script src="/panel/logic.js" defer></script>',
  '<script src="/panel/sla-logic.js" defer></script>',
  '<script src="/panel/softphone.js" defer></script>',
  '<script src="/panel/call-widget.js" defer></script>',
  '<link rel="stylesheet" href="/panel/sidebar.css">',
  '<script src="/panel/sidebar.js" defer></script>',
  '<link rel="stylesheet" href="/panel/agents-manager.css">',
  '<script src="/panel/agents-manager.js" defer></script>'
];

test('DASHBOARD_SCRIPTS: the twelve lines are the same in the docs and in setup/part_h_frontend_config.rb, in order', () => {
  const docs = read('docs', 'dashboard-scripts-ui-tweaks.md');
  const block = docs.match(/```html\n([\s\S]*?)\n```/)[1].split('\n');
  assert.deepEqual(block, SCRIPT_LINES);
  const ruby = read('setup', 'part_h_frontend_config.rb');
  const rubyLines = [...ruby.matchAll(/^\s*'(<(?:link|script)[^']*)'/gm)].map((m) => m[1]);
  assert.deepEqual(rubyLines, SCRIPT_LINES);
  // the docs' console example lists the same twelve lines
  const example = docs.match(/value = \[([\s\S]*?)\]\.join/)[1];
  assert.deepEqual([...example.matchAll(/'(<(?:link|script)[^']*)'/g)].map((m) => m[1]), SCRIPT_LINES);
});

test('every file the lines load exists, logic.js comes before the scripts that use it', () => {
  for (const line of SCRIPT_LINES) {
    const file = line.match(/(?:href|src)="\/panel\/([^"]+)"/)[1];
    assert.ok(fs.existsSync(path.join(ROOT, 'bridge', 'panel', file)), file);
  }
  const names = SCRIPT_LINES.map((l) => l.match(/\/panel\/([^"]+)"/)[1]);
  assert.ok(names.indexOf('ui-strings.js') < names.indexOf('ui-tweaks.js'));
  assert.ok(names.indexOf('logic.js') < names.indexOf('sidebar.js'));
  assert.ok(names.indexOf('sla-logic.js') < names.indexOf('sidebar.js'));
  assert.ok(names.indexOf('logic.js') < names.indexOf('agents-manager.js'));
});

test('part_h sets only the seven known settings and nothing else', () => {
  const ruby = read('setup', 'part_h_frontend_config.rb');
  for (const name of ['INSTALLATION_NAME', 'BRAND_NAME', 'DASHBOARD_SCRIPTS', 'BRAND_URL', 'WIDGET_BRAND_URL', 'TERMS_URL', 'PRIVACY_URL']) assert.match(ruby, new RegExp(`'${name}' =>`));
  assert.equal([...ruby.matchAll(/^\s*'([A-Z_]+)' =>/gm)].length, 7);
  assert.doesNotMatch(ruby, /chatwoot\.com/i, 'no Chatwoot address is written');
  assert.doesNotMatch(ruby.replace(/^\s*#.*$/gm, ''), /ENTERPRISE|INSTALLATION_PRICING_PLAN|PREMIUM/i, 'no plan setting is touched');
});

test('the overlay Super Admin views and the English override have no Chatwoot text or link', () => {
  const views = walk(path.join(ROOT, 'chatwoot-image', 'overlay', 'app', 'views')).filter((f) => f.endsWith('.erb'));
  assert.ok(views.length >= 8);
  const BAD = /chatwoot\.com|github\.com|discord|sales@|support_user|chatwootSDK|chatwootSettings|Powered by/i;
  for (const file of views) {
    const text = fs.readFileSync(file, 'utf8');
    // ERB comments (<%# ... %>) are notes for us, not output
    const output = text.replace(/<%#[\s\S]*?%>/g, '');
    assert.doesNotMatch(output, BAD, path.relative(ROOT, file));
    // visible words: "Chatwoot" may only appear in Ruby code (Chatwoot.config, ChatwootHub, constants), never in HTML text or attributes
    const html = output.replace(/<%[\s\S]*?%>/g, '');
    assert.doesNotMatch(html, /Chatwoot/, path.relative(ROOT, file));
  }
  const yml = read('chatwoot-image', 'overlay', 'config', 'locales', 'zz_ariful_brand.en.yml');
  assert.match(yml, /^en:/m);
  const values = [...yml.matchAll(/^\s+[a-z_]+: ['"](.*)['"]\s*$/gm)].map((m) => m[1]);
  assert.ok(values.length >= 10);
  assert.ok(values.every((v) => !/Chatwoot/.test(v)), 'no override still says Chatwoot');
});

test('the overlay has the brand name, the levels files and the new routes, and no enterprise code', () => {
  const overlay = path.join(ROOT, 'chatwoot-image', 'overlay');
  assert.match(read('chatwoot-image', 'overlay', 'lib', 'ariful_crm', 'branding.rb'), /NAME = 'Ariful Islam CRM'/);
  for (const f of ['lib/ariful_crm/levels_api.rb', 'app/controllers/api/v1/accounts/ariful_levels_controller.rb', 'app/views/super_admin/application/_favicons.html.erb']) {
    assert.ok(fs.existsSync(path.join(overlay, f)), f);
  }
  const init = read('chatwoot-image', 'overlay', 'config', 'initializers', 'ariful_crm.rb');
  assert.match(init, /get '\/api\/v1\/accounts\/:account_id\/ariful\/levels'/);
  assert.match(init, /patch '\/api\/v1\/accounts\/:account_id\/ariful\/levels'/);
  assert.equal(fs.existsSync(path.join(overlay, 'enterprise')), false);
  for (const file of walk(overlay)) {
    if (!/\.(rb|erb|yml|md)$/.test(file)) continue;
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /require.*enterprise|Enterprise::|ChatwootApp\.enterprise\?\s*=|enterprise\/app/, path.relative(ROOT, file));
  }
});

test('the levels endpoint refuses everybody but an administrator, and Dockerfile + workflow know the new files', () => {
  const controller = read('chatwoot-image', 'overlay', 'app', 'controllers', 'api', 'v1', 'accounts', 'ariful_levels_controller.rb');
  assert.match(controller, /before_action :ariful_require_administrator/);
  assert.match(controller, /Current\.account_user&\.administrator\?/);
  assert.match(controller, /status: :forbidden/);
  assert.match(read('chatwoot-image', 'Dockerfile'), /controllers\/api\/v1\/accounts\/ariful_\*\.rb/);
  const workflow = read('.github', 'workflows', 'build-chatwoot.yml');
  assert.match(workflow, /IMAGE_TAG: 4\.20\.2-ce\.5/);
  assert.match(workflow, /ariful_levels_check\.rb/);
  assert.match(workflow, /ariful_audit_check\.rb/);
  assert.match(workflow, /Frontend rebuild probe/);
});

test('the docs say what is covered and not covered, and that nothing was applied live', () => {
  const doc = read('docs', 'branding-coverage.md');
  assert.match(doc, /NOT covered/);
  assert.match(doc, /rebuild was not attempted/i);
  assert.match(doc, /Not applied to the live system/i);
  assert.match(read('docs', 'agents-level-dropdown.md'), /Not verified/);
});

test('mailer overlay views carry our name and no Chatwoot text; brand + audit files are in the overlay', () => {
  const overlay = path.join(ROOT, 'chatwoot-image', 'overlay');
  const mailViews = walk(path.join(overlay, 'app', 'views')).filter((f) => f.endsWith('.liquid') || (f.endsWith('.erb') && f.split(path.sep).includes('mailer')));
  assert.ok(mailViews.length >= 5, 'the five mail templates');
  for (const file of mailViews) {
    const text = fs.readFileSync(file, 'utf8');
    const output = text.replace(/\{%\s*comment\s*%\}[\s\S]*?\{%\s*endcomment\s*%\}/g, '').replace(/<%#[\s\S]*?%>/g, '').replace(/\{%[\s\S]*?%\}|\{\{[\s\S]*?\}\}|<%[\s\S]*?%>/g, '');
    assert.doesNotMatch(output, /Chatwoot|chatwoot\.com/i, path.relative(ROOT, file));
  }
  for (const f of ['lib/ariful_crm/mailer_brand.rb', 'lib/ariful_crm/audit_log.rb', 'lib/ariful_crm/conversation_audit.rb', 'config/initializers/ariful_i18n_brand.rb',
    'app/controllers/api/v1/accounts/ariful_audit_controller.rb', 'app/controllers/super_admin/ariful_audit_logs_controller.rb', 'app/views/super_admin/ariful_audit_logs/show.html.erb']) {
    assert.ok(fs.existsSync(path.join(overlay, f)), f);
  }
  const init = read('chatwoot-image', 'overlay', 'config', 'initializers', 'ariful_crm.rb');
  assert.match(init, /get '\/api\/v1\/accounts\/:account_id\/ariful\/audit'/);
  assert.match(init, /get 'ariful\/audit_log'/);
  assert.match(init, /after_authentication scope: :super_admin/);
});

test('the audit API refuses everybody but an administrator; the Super Admin page is Super Admin only', () => {
  const api = read('chatwoot-image', 'overlay', 'app', 'controllers', 'api', 'v1', 'accounts', 'ariful_audit_controller.rb');
  assert.match(api, /Current\.account_user&\.administrator\?/);
  assert.match(api, /status: :forbidden/);
  assert.match(api, /account_id: Current\.account\.id/, 'rows are limited to the account in the URL');
  assert.match(read('chatwoot-image', 'overlay', 'app', 'controllers', 'super_admin', 'ariful_audit_logs_controller.rb'), /include ArifulCrm::SuperAdminOnly/);
  assert.match(read('chatwoot-image', 'overlay', 'lib', 'ariful_crm', 'super_admin_navigation.rb'), /Audit log/);
});

test('Zeitwerk: every lib/ariful_crm/*.rb defines the constant its file name asks for', () => {
  const dir = path.join(ROOT, 'chatwoot-image', 'overlay', 'lib', 'ariful_crm');
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.rb'))) {
    const constant = file.replace(/\.rb$/, '').split('_').map((w) => w[0].toUpperCase() + w.slice(1)).join('');
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    assert.ok(new RegExp(String.raw`^\s*(module|class) ${constant}\b`, 'm').test(text), `${file} must define ${constant}`);
  }
});
