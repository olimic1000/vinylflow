// New-version banner: shown when /api/update-check says a newer release is out, until dismissed for that version.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..', '..', 'backend', 'static');
const src = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const vinylApp = new Function(src + ';return vinylApp;')();

const AVAILABLE = {
    status: 'available', current: '0.2.0-beta16', desktop: true, latest: '0.2.0-beta17',
    release_url: 'https://github.com/olimic1000/vinylflow/releases/tag/v0.2.0-beta17',
    download_url: 'https://vinylflow.app/install/'
};
const reply = (data, ok = true) => ({ ok, json: async () => data });

(async () => {
    const quiet = console.error;

    // No answer yet, up to date, failed or switched off: no banner
    const a = vinylApp();
    assert.strictEqual(a.showUpdateBanner, false);
    for (const status of ['current', 'error', 'disabled']) {
        global.fetch = async () => reply({ status, current: '0.2.0-beta16', desktop: true });
        await a.loadUpdateCheck();
        assert.strictEqual(a.showUpdateBanner, false, status);
    }

    // A newer release: banner
    global.fetch = async (url) => { assert.strictEqual(url, '/api/update-check'); return reply(AVAILABLE); };
    await a.loadUpdateCheck();
    assert.strictEqual(a.showUpdateBanner, true);

    // A server error or a network failure leaves the last answer and never throws
    global.fetch = async () => reply({ detail: 'boom' }, false);
    await a.loadUpdateCheck();
    assert.strictEqual(a.showUpdateBanner, true);
    console.error = () => {};
    global.fetch = async () => { throw new Error('offline'); };
    await a.loadUpdateCheck();
    console.error = quiet;
    assert.strictEqual(a.showUpdateBanner, true);

    // Dismiss hides it at once, saves only that key, and survives a Settings Cancel
    const calls = [];
    global.fetch = async (url, opts) => { calls.push({ url, opts }); return reply({}); };
    a.openSettings();
    await a.dismissUpdate();
    assert.strictEqual(a.showUpdateBanner, false);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].url, '/api/config');
    assert.strictEqual(calls[0].opts.method, 'PUT');
    assert.deepStrictEqual(JSON.parse(calls[0].opts.body), { dismissed_update: '0.2.0-beta17' });
    a.closeSettings();
    assert.strictEqual(a.showUpdateBanner, false);

    // A failed save still hides it for this session
    const b = vinylApp();
    b.updateInfo = { ...AVAILABLE };
    console.error = () => {};
    global.fetch = async () => { throw new Error('offline'); };
    await b.dismissUpdate();
    console.error = quiet;
    assert.strictEqual(b.showUpdateBanner, false);

    // Dismissed a version: an even newer one shows again
    const c = vinylApp();
    c.config = { ...c.config, dismissed_update: '0.2.0-beta17' };
    c.updateInfo = { ...AVAILABLE };
    assert.strictEqual(c.showUpdateBanner, false);
    c.updateInfo = { ...AVAILABLE, latest: '0.2.0-beta18' };
    assert.strictEqual(c.showUpdateBanner, true);

    // A slow first reply never overwrites a later one (Settings saved while it was pending)
    const d = vinylApp();
    let releaseFirst;
    global.fetch = () => new Promise(resolve => { releaseFirst = () => resolve(reply(AVAILABLE)); });
    const first = d.loadUpdateCheck();
    global.fetch = async () => reply({ status: 'disabled', current: '0.2.0-beta16', desktop: true });
    await d.loadUpdateCheck();
    releaseFirst();
    await first;
    assert.strictEqual(d.updateInfo.status, 'disabled');
    assert.strictEqual(d.showUpdateBanner, false);

    // Saving Settings re-checks (the switch may have just been turned on or off)
    const e = vinylApp();
    e.notify = () => {};
    const urls = [];
    global.fetch = async (url) => { urls.push(url); return reply(url === '/api/config' ? { ...e.config } : AVAILABLE); };
    await e.saveConfig();
    assert.ok(urls.includes('/api/update-check'), urls.join(','));

    // init() asks once, without waiting for it
    assert.ok(/this\.loadUpdateCheck\(\);/.test(src.slice(src.indexOf('async init()'), src.indexOf('async loadFormats()'))));

    // Markup: banner with Download / How to update, What's new and Dismiss; the Settings switch
    assert.ok(/x-show="showUpdateBanner"/.test(html));
    assert.ok(/:href="updateInfo\?\.download_url"/.test(html));
    assert.ok(/:href="updateInfo\?\.release_url"/.test(html));
    assert.ok(/@click="dismissUpdate\(\)"/.test(html));
    assert.ok(/x-model="config\.check_updates"/.test(html));

    console.log('update_banner ok');
})().catch(e => { console.error(e); process.exit(1); });
