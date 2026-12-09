'use strict';

// Official-repo readiness checks: the manifest must satisfy the same gates
// makecindy/cindy-official-plugins enforces in CI (four complete locales,
// provisioning registration, icon/id consistency).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const ghost = JSON.parse(fs.readFileSync(path.join(ROOT, 'ghost.json'), 'utf8'));

test('manifest: schema v3, official id, author, resident launch, icon present', () => {
  assert.equal(ghost.schemaVersion, 3);
  assert.equal(ghost.id, 'fx-acp');
  assert.equal(ghost.author, 'isaced');
  assert.equal(ghost.launch, 'resident');
  assert.ok(fs.existsSync(path.join(ROOT, ghost.icon)), 'icon file missing: ' + ghost.icon);
  assert.equal(ghost.node.inheritEnv, undefined, 'full host-env inheritance must stay off');
});

test('manifest: exactly the four locales, each complete', () => {
  assert.deepEqual(Object.keys(ghost.locales).sort(), ['en', 'ja', 'ko', 'zh-CN']);
  const toolNames = (ghost.tools || []).map((t) => t.name).sort();
  for (const [locale, rel] of Object.entries(ghost.locales)) {
    const resource = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    for (const key of ['name', 'description', 'whenToUse']) {
      assert.equal(typeof resource[key], 'string', locale + '.' + key);
      assert.ok(resource[key].trim(), locale + '.' + key + ' is empty');
    }
    assert.deepEqual(Object.keys(resource.tools ?? {}).sort(), toolNames, locale + ' tool keys');
    for (const toolName of toolNames) {
      assert.ok(resource.tools[toolName].description.trim(), locale + '.tools.' + toolName + '.description');
    }
  }
});

test('manifest: harness carries zh-CN/ja/ko locales', () => {
  const harness = ghost.harnesses[0];
  assert.equal(harness.id, 'fx');
  assert.deepEqual(Object.keys(harness.locales).sort(), ['ja', 'ko', 'zh-CN']);
  for (const loc of Object.values(harness.locales)) {
    assert.ok(loc.name.trim() && loc.description.trim());
  }
});

test('provisioning: fx-acp registered as opt-in', () => {
  const provisioning = JSON.parse(fs.readFileSync(path.join(ROOT, 'provisioning.json'), 'utf8'));
  assert.deepEqual(provisioning.ghosts['fx-acp'], { audience: { emails: [] } });
});

test('settings: PLUGIN_ID matches the ghost id (wake URL)', () => {
  const settings = fs.readFileSync(path.join(ROOT, 'settings.js'), 'utf8');
  assert.ok(settings.includes("const PLUGIN_ID = 'fx-acp';"));
  assert.ok(settings.includes("const HARNESS_ID = 'fx';"));
});
