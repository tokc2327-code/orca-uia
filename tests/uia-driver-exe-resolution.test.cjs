const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-uia-driver-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const driver = path.join(root, 'clients', 'uia-driver.cjs');
  const nextToDriver = path.join(root, 'clients', 'orca-uia.exe');
  const inDist = path.join(root, 'dist', 'win-x64', 'orca-uia.exe');
  const inRoot = path.join(root, 'orca-uia.exe');
  const override = path.join(root, 'override.exe');
  const job = path.join(root, 'job.json');
  const recorder = path.join(root, 'record-spawn.cjs');

  fs.mkdirSync(path.dirname(driver));
  fs.mkdirSync(path.dirname(inDist), { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'clients', 'uia-driver.cjs'), driver);
  fs.writeFileSync(job, '{}');
  fs.writeFileSync(recorder, [
    "require('node:child_process').spawn = (exe) => {",
    '  process.stdout.write(exe);',
    '  process.exit(0);',
    '};',
  ].join('\n'));

  function run(candidates, explicit) {
    for (const candidate of candidates) fs.writeFileSync(candidate, '');
    const env = { ...process.env };
    delete env.ORCA_UIA_EXE;
    delete env.NODE_OPTIONS;
    if (explicit !== undefined) env.ORCA_UIA_EXE = explicit;
    return spawnSync(process.execPath, ['--require', recorder, driver, job], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 5000,
    });
  }

  return { run, nextToDriver, inDist, inRoot, override };
}

test('a missing explicit executable fails even when all fallback executables exist', (t) => {
  const { run, nextToDriver, inDist, inRoot, override } = setup(t);
  const result = run([nextToDriver, inDist, inRoot], override);
  assert.equal(result.status, 2, result.stderr);
  assert.ok(result.stderr.includes(override), result.stderr);
  assert.equal(result.stdout, '');
});

test('an existing explicit executable takes precedence over the defaults', (t) => {
  const { run, nextToDriver, inDist, inRoot, override } = setup(t);
  const result = run([nextToDriver, inDist, inRoot, override], override);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, override);
});

test('default search starts next to the driver', (t) => {
  const { run, nextToDriver, inDist, inRoot } = setup(t);
  const result = run([nextToDriver, inDist, inRoot]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, nextToDriver);
});

test('default search prefers dist over the repository root', (t) => {
  const { run, inDist, inRoot } = setup(t);
  const result = run([inDist, inRoot]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, inDist);
});

test('default search reaches the repository root', (t) => {
  const { run, inRoot } = setup(t);
  const result = run([inRoot]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, inRoot);
});
