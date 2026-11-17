// Runs the site/_worker.js browser tests: loads the harness and every suite (cache-busted, so a
// reload always tests the current files), runs the tests in order and reports. The page title
// becomes `PASS n/n` or `FAIL k/n`; window.__results holds { name, ok, error } per test.
const V = Date.now();
const SUITES = ['validation', 'routing', 'submissions', 'admin', 'stats', 'assets', 'moderation', 'reports',
  'feedback', 'session', 'notify', 'publish', 'update', 'remove', 'overview', 'pages'];

const h = await import(`./harness.js?v=${V}`);
for (const name of SUITES) (await import(`./${name}.test.js?v=${V}`)).default(h);

const { tests } = h;
const results = [];
window.__results = results;
const list = document.getElementById('list');
let passed = 0;
for (const t of tests) {
  const li = document.createElement('li');
  li.textContent = t.name;
  try {
    await t.fn();
    passed++;
    li.className = 'pass';
    results.push({ name: t.name, ok: true });
  } catch (err) {
    li.className = 'fail';
    const pre = document.createElement('pre');
    pre.textContent = (err && err.stack) || String(err);
    li.appendChild(pre);
    results.push({ name: t.name, ok: false, error: String(err && err.message || err) });
  }
  list.appendChild(li);
}
const failed = tests.length - passed;
const summary = document.getElementById('summary');
summary.textContent = failed ? `FAIL ${failed}/${tests.length} failed (${passed} passed)` : `PASS ${passed}/${tests.length}`;
summary.className = failed ? 'fail' : 'pass';
document.title = failed ? `FAIL ${failed}/${tests.length}` : `PASS ${passed}/${tests.length}`;
window.__done = true;
