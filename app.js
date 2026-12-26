/*
 * UI and connection flow. Parsing lives in lib/ so it can be tested in Node.
 *
 * Proxy mode is automatic: search -> connect -> read -> watch, and back to
 * searching if the camera goes away. Direct mode waits for a click, because
 * browsers may ask for permission before a page can reach the local network.
 */
(function () {
  'use strict';

  const { ccapi, demo, fileMetadata, firmware } = globalThis.CCD;
  const $ = (id) => document.getElementById(id);

  const SEARCH_PAUSE_MS = 3000;
  const WATCH_EVERY_MS = 10000;
  const DIRECT_TIMEOUT_MS = 8000;
  const PROXY_TIMEOUT_MS = 20000;
  const PAIRING_TIMEOUT_MS = 60000; // leaves time to press OK on the camera
  const FILE_READ_LIMIT = 32 * 1024 * 1024; // metadata sits near the start of the file

  // Only the address is remembered, never credentials or trusted certificates.
  const LAST_ADDRESS = 'ccd-last-address';
  function rememberAddress(base) {
    try { localStorage.setItem(LAST_ADDRESS, base); } catch { /* storage may be blocked */ }
  }
  function recallAddress() {
    try { return ccapi.buildBaseUrl({ host: localStorage.getItem(LAST_ADDRESS) }); } catch { return null; }
  }

  const state = {
    mode: 'direct',
    proxyAvailable: false,
    run: 0,          // bumped to cancel whatever flow is in progress
    base: null,
    manualBase: null,
    login: null,     // { base, user, password } - only ever sent to that base
    pin: null,       // { base, fingerprint } - trusted for this page view only
    details: null,
  };

  // ---------- small DOM helpers (textContent only: camera data is untrusted) ----------

  function el(tag, props, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children.filter((child) => child != null));
    return node;
  }

  function addField(list, label, value) {
    const missing = value == null || value === '';
    list.append(el('div', {},
      el('dt', { textContent: label }),
      el('dd', { textContent: missing ? 'Not reported' : value, className: missing ? 'absent' : '' })));
  }

  function setStatus(lamp, title, text) {
    $('lamp').className = 'lamp ' + lamp;
    // Only touch the live region on change, so screen readers aren't spammed.
    if ($('status-title').textContent !== title) $('status-title').textContent = title;
    if ($('status-text').textContent !== (text || '')) $('status-text').textContent = text || '';
  }

  function setButtons({ refresh = false, stop = false, search = false }) {
    $('refresh').hidden = !refresh;
    $('stop').hidden = !stop;
    $('search').hidden = !search;
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // ---------- transports: each returns { ok, status, data, error } and never throws ----------

  function parseBody(text, status, ok) {
    if (!text) return { ok, status, data: null, error: null };
    try {
      return { ok, status, data: JSON.parse(text), error: null };
    } catch {
      return { ok, status, data: text, error: { code: 'BAD_JSON', message: 'The camera sent a reply that is not valid JSON.' } };
    }
  }

  const failure = (code, message, extra) => ({ ok: false, status: null, data: null, error: { code, message, ...extra } });

  function directFetch(base) {
    return async (path) => {
      const options = { credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(DIRECT_TIMEOUT_MS) };
      if (state.login?.base === base) {
        const bytes = new TextEncoder().encode(state.login.user + ':' + state.login.password);
        options.headers = { Authorization: 'Basic ' + btoa(String.fromCharCode(...bytes)) };
      }
      // Chromium's Local Network Access: lets an https page ask to reach an http LAN device.
      // Browsers that don't know this option ignore it.
      if (location.protocol === 'https:' && base.startsWith('http:')) options.targetAddressSpace = 'local';
      try {
        const res = await fetch(base + path, options);
        return parseBody(await res.text(), res.status, res.ok);
      } catch (err) {
        if (err.name === 'TimeoutError') return failure('TIMEOUT', 'The camera did not answer in time.');
        const mixed = location.protocol === 'https:' && base.startsWith('http:');
        return failure(mixed ? 'MIXED_CONTENT' : 'BROWSER_BLOCKED', 'The browser could not complete the request.');
      }
    };
  }

  function proxyFetch(base) {
    return async (path) => {
      const headers = { 'X-CCD-Proxy': '1' };
      if (state.login?.base === base) {
        headers['X-Camera-User'] = encodeURIComponent(state.login.user);
        headers['X-Camera-Password'] = encodeURIComponent(state.login.password);
      }
      if (state.pin?.base === base) headers['X-Camera-Cert-Pin'] = state.pin.fingerprint;
      try {
        const res = await fetch('/api/camera?' + new URLSearchParams({ target: base, path }), {
          headers, cache: 'no-store', signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
        });
        const reply = parseBody(await res.text(), res.status, res.ok);
        if (res.headers.get('X-Camera-Response') === '1') return reply;
        const error = reply.data?.error;
        return failure(error?.code || 'PROXY_ERROR', error?.message || 'The local proxy returned an error.', error);
      } catch (err) {
        return err.name === 'TimeoutError'
          ? failure('TIMEOUT', 'The camera did not answer in time.')
          : failure('PROXY_DOWN', 'The local proxy is not running.');
      }
    };
  }

  const transport = (base) => (state.mode === 'proxy' ? proxyFetch(base) : directFetch(base));

  // ---------- troubleshooting banners ----------

  const PROXY_TIP = 'Run "node server.js" on this laptop, open http://127.0.0.1:5178 and use Local proxy mode.';
  const REACH_TIPS = [
    'Check that this laptop is on the camera’s Wi-Fi, not your home network.',
    'Compare the address and port with the URL on the camera screen.',
    'Wake the camera: many bodies turn Wi-Fi off when they sleep.',
    'A VPN or firewall on this laptop can block local addresses.',
  ];

  function adviceFor(error) {
    if (error.status === 401 || error.status === 403) {
      return { title: 'The camera wants a user name and password', tips: [
        'Enter the ones set in the camera’s Camera Control API menu, under Connection settings.',
        state.mode === 'direct' && 'Direct mode only supports Basic login. ' + PROXY_TIP,
      ], openSettings: true };
    }
    if (error.status === 404 || error.code === 'NOT_CCAPI') {
      return { title: 'A device answered, but Canon’s Camera Control API was not there', tips: [
        'CCAPI may not be activated or switched on. Many bodies need a one-time activation from Canon.',
        'Check the port against the URL on the camera screen. This could also be a router.',
      ] };
    }
    if (error.status) {
      return { title: `The camera answered with error ${error.status}`, tips: [
        'Close any menu or playback on the camera, disconnect other apps, then try again.',
      ] };
    }
    switch (error.code) {
      case 'TLS_UNTRUSTED':
        return { title: 'The camera uses its own security certificate', tips: [
          'This is normal for a camera on its own Wi-Fi. Trust it only if you are on your camera’s network.',
          'It applies to this certificate only, until you reload the page.',
        ], fingerprint: error.details?.fingerprint256 };
      case 'TLS_PIN_MISMATCH':
        return { title: 'The camera’s certificate changed', tips: [
          'Make sure you are on your camera’s own Wi-Fi before trusting the new certificate.',
        ], fingerprint: error.details?.fingerprint256 };
      case 'MIXED_CONTENT':
        return { title: 'The browser may be blocking an http camera from this https page', tips: [
          'If the browser asks to access devices on your local network, allow it and try again.',
          PROXY_TIP,
        ] };
      case 'BROWSER_BLOCKED':
        return { title: 'The browser could not read from the camera', tips: [
          'Browsers hide the exact cause. It is usually CORS (the camera does not permit web pages), a certificate, a local network permission, or no connection.',
          PROXY_TIP + ' That avoids CORS.',
          state.base?.startsWith('https:') && 'For https, open the camera’s address in a new tab and accept its certificate, then try again.',
          REACH_TIPS[0],
        ] };
      case 'PAIRING_NEEDED':
      case 'PAIRING_REFUSED':
      case 'PTP_CLOSED':
      case 'PTP_BAD_REPLY':
        return { title: error.message, tips: [
          error.hint,
          'Close EOS Utility and the Camera Connect phone app, because either can take the connection.',
          'Then press Find camera. Keep the camera awake on its connection screen.',
        ] };
      case 'PROXY_DOWN':
        return { title: 'The local proxy stopped', tips: ['Start it again with "node server.js", then reload this page.'] };
      case 'BAD_TARGET':
      case 'TARGET_NOT_PRIVATE':
      case 'PATH_NOT_ALLOWED':
      case 'FORBIDDEN_ORIGIN':
      case 'RESPONSE_TOO_LARGE':
      case 'BAD_ADDRESS':
        return { title: error.message, tips: [error.hint], openSettings: true };
      default:
        return { title: error.code === 'TIMEOUT' ? 'The camera did not answer in time' : 'Could not reach the camera', tips: REACH_TIPS };
    }
  }

  function showBanner(error) {
    const banner = $('banner');
    banner.replaceChildren();
    banner.hidden = !error;
    if (!error) return;
    const advice = adviceFor(error);
    banner.append(
      el('strong', { textContent: advice.title }),
      el('ul', {}, ...advice.tips.filter(Boolean).map((tip) => el('li', { textContent: tip }))));
    if (advice.fingerprint) {
      const base = state.base;
      banner.append(
        el('span', {}, 'SHA-256 fingerprint: ', el('code', { textContent: advice.fingerprint })),
        el('button', { type: 'button', textContent: 'Trust this certificate', onclick() {
          state.pin = { base, fingerprint: advice.fingerprint };
          connectTo(base);
        } }));
    }
    if (advice.openSettings) $('settings').open = true;
  }

  // ---------- connection flow ----------

  function newRun() {
    state.run += 1;
    return state.run;
  }

  /** Reads everything from one camera. Returns null on success or an error to explain. */
  async function readCamera(base, run, fetchJson) {
    state.base = base;
    setStatus('busy', 'Reading camera details', base);
    const details = await ccapi.collectDetails(fetchJson);
    if (run !== state.run) return null;
    if (details.fatal) return details.fatal;
    // A router can answer /ccapi with a normal web page; that is not a camera.
    if (!details.versions.length && !details.endpoints.some((e) => e.key !== 'apilist' && e.state === 'ok')) {
      return { code: 'NOT_CCAPI', message: 'The device did not answer like a Canon camera.' };
    }

    showDetails(details);
    const failed = details.endpoints.filter((e) => e.state === 'error' || e.state === 'malformed').length;
    const note = failed ? ` ${failed} ${failed === 1 ? 'reading' : 'readings'} failed; see Raw data.` : '';
    if (state.mode === 'demo') {
      setStatus('ok', 'Demo camera', 'Simulated data. No camera is connected.' + note);
      setButtons({});
    } else {
      rememberAddress(base);
      setStatus('ok', 'Camera connected', base + (state.mode === 'proxy' ? ' through the local proxy.' : ' directly from the browser.') + note);
      setButtons({ refresh: true, stop: true });
      watch(base, run, fetchJson, details);
    }
    return null;
  }

  function showDetails(details) {
    state.details = details;
    renderDetails(details);
    showBanner(null);
  }

  /** EOS Utility and DLNA are read whole by the proxy, because browsers cannot speak them. */
  async function readThroughProxy(path) {
    try {
      const res = await fetch(path, { headers: { 'X-CCD-Proxy': '1' }, cache: 'no-store', signal: AbortSignal.timeout(PAIRING_TIMEOUT_MS) });
      const body = await res.json();
      return res.ok ? body : { error: body.error };
    } catch (err) {
      return { error: err.name === 'TimeoutError'
        ? { code: 'TIMEOUT', message: 'The camera did not answer in time.' }
        : { code: 'PROXY_DOWN', message: 'The local proxy is not running.' } };
    }
  }

  function showProxyRead(details, address) {
    state.base = null; // nothing to poll: Refresh searches again, so a change of camera mode is noticed
    showDetails(details);
    const mode = details.source === 'dlna' ? 'DLNA' : 'EOS Utility';
    setStatus('ok', 'Camera details read', `${address} in ${mode} mode. Press Refresh to read again.`);
    setButtons({ refresh: true });
  }

  /** Returns true if handled (read, or stopped with an explanation). A null host lets the proxy choose. */
  async function tryEosUtility(run, host) {
    const { details, error, host: found } = await readThroughProxy('/api/eos' + (host ? '?' + new URLSearchParams({ host }) : ''));
    if (run !== state.run) return true;
    if (details) showProxyRead(details, found);
    else if (error) stopWith(error);
    return Boolean(details || error);
  }

  async function tryDlna(run, cameras) {
    for (const camera of cameras) {
      const { details } = await readThroughProxy('/api/dlna?' + new URLSearchParams({ location: camera.location }));
      if (run !== state.run) return true;
      if (details) {
        showProxyRead(details, camera.host);
        return true;
      }
    }
    return false;
  }

  function stopWith(error) {
    setStatus('bad', 'Not connected', state.base || '');
    showBanner(error);
    setButtons({ search: true });
  }

  /** One attempt at a known address (manual entry, trust, refresh, direct mode). */
  async function connectTo(base) {
    const run = newRun();
    showBanner(null);
    setButtons({ stop: true });
    const error = await readCamera(base, run, transport(base));
    if (!error || run !== state.run) return;
    // Nothing on the CCAPI port: the camera at this address may be in EOS Utility mode instead.
    const host = new URL(base).hostname;
    if (state.mode === 'proxy' && ['CONN_REFUSED', 'TIMEOUT', 'NETWORK'].includes(error.code) && /^[\d.]+$/.test(host)) {
      setStatus('busy', 'Trying EOS Utility mode', 'If the camera shows “Canon Camera Details”, press OK on it.');
      if (await tryEosUtility(run, host)) return;
    }
    stopWith(error);
  }

  /** Proxy mode: keep looking until a camera answers. */
  async function autoSearch() {
    const run = newRun();
    showBanner(null);
    setButtons({ stop: true });
    while (run === state.run) {
      setStatus('busy', 'Looking for your camera', 'Put the camera and this laptop on the same Wi-Fi. If the camera shows “Canon Camera Details”, press OK on it.');
      const { cameras, dlna = [], error } = await discover();
      if (run !== state.run) return;
      if (error) return stopWith(error);

      let blocked = null;
      for (const base of cameras) {
        const problem = await readCamera(base, run, transport(base));
        if (run !== state.run || !problem) return;
        // Only stop for things the user must act on; a router's 404 is not one of them.
        if (problem.status === 401 || problem.status === 403 || /^TLS_/.test(problem.code || '')) {
          blocked = { base, problem };
          break;
        }
      }
      if (blocked) {
        fillForm(blocked.base);
        return stopWith(blocked.problem);
      }
      if (await tryEosUtility(run)) return;
      if (await tryDlna(run, dlna)) return;
      await sleep(SEARCH_PAUSE_MS);
      while (document.hidden && run === state.run) await sleep(500); // don't poll from a background tab
    }
  }

  async function discover() {
    try {
      const res = await fetch('/api/discover', {
        headers: { 'X-CCD-Proxy': '1' }, cache: 'no-store', signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
      });
      const body = await res.json();
      if (!res.ok) return { cameras: [], error: body.error };
      const found = body.cameras.map((camera) => camera.baseUrl);
      // An address the user typed earlier is worth retrying first.
      return { cameras: [...new Set([state.manualBase, ...found].filter(Boolean))], dlna: body.dlna };
    } catch (err) {
      if (err.name === 'TimeoutError') return { cameras: [] };
      return { cameras: [], error: { code: 'PROXY_DOWN', message: 'The local proxy is not running.' } };
    }
  }

  /** Light heartbeat, so a sleeping or departed camera is noticed. */
  async function watch(base, run, fetchJson, details) {
    const battery = details.endpoints.find((e) => e.state === 'ok' && /battery/.test(e.path || ''));
    const path = battery ? battery.path : '/ccapi';
    let misses = 0;
    while (run === state.run) {
      await sleep(WATCH_EVERY_MS);
      if (run !== state.run) return;
      if (document.hidden) continue;
      const reply = await fetchJson(path);
      if (run !== state.run) return;
      misses = reply.status ? 0 : misses + 1;
      if (misses < 2) continue;
      $('details').classList.add('stale');
      if (state.mode === 'proxy') return autoSearch();
      return stopWith(reply.error);
    }
  }

  function runDemo() {
    const run = newRun();
    showBanner(null);
    readCamera('demo', run, demo.createFetch($('demo-profile').value)).then((error) => {
      if (error && run === state.run) {
        clearDetails();
        setStatus('bad', 'Demo camera: simulated error', 'No camera is connected.');
        showBanner(error);
        setButtons({});
      }
    });
  }

  function stop() {
    newRun();
    showBanner(null);
    setStatus('', 'Stopped', state.details ? 'Showing the last details read.' : '');
    $('details').classList.add('stale');
    setButtons({ search: true });
  }

  function fillForm(base) {
    const url = new URL(base);
    $('protocol').value = url.protocol.slice(0, -1);
    $('host').value = url.hostname;
    $('port').value = url.port || (url.protocol === 'https:' ? 443 : 80);
  }

  function readForm() {
    const base = ccapi.buildBaseUrl({ protocol: $('protocol').value, host: $('host').value, port: $('port').value });
    const user = $('user').value;
    const password = $('password').value;
    state.login = user || password ? { base, user, password } : null;
    state.manualBase = base;
    fillForm(base);
    return base;
  }

  function connectFromForm() {
    let base;
    try {
      base = readForm();
    } catch (err) {
      newRun();
      state.base = null;
      stopWith({ code: 'BAD_ADDRESS', message: err.message });
      return;
    }
    connectTo(base);
  }

  function setMode(mode) {
    newRun();
    state.mode = mode;
    state.base = null;
    clearDetails();
    showBanner(null);
    document.querySelector(`input[name=mode][value=${mode}]`).checked = true;
    $('demo-pick').hidden = mode !== 'demo';
    $('settings').hidden = mode === 'demo';
    $('step-last').textContent = mode === 'proxy'
      ? 'Details appear as soon as the camera answers.'
      : 'Then press Find camera.';
    if (mode === 'proxy') autoSearch();
    else if (mode === 'demo') runDemo();
    else {
      setStatus('', 'Ready to connect', state.proxyAvailable
        ? 'Direct mode asks the camera from this page. Many cameras refuse that; Local proxy is more reliable.'
        : 'The local proxy is not running, so detection is limited. Run "node server.js" for automatic connection.');
      setButtons({ search: true });
    }
  }

  // ---------- rendering ----------

  function clearDetails() {
    state.details = null;
    $('details').hidden = true;
    $('raw').hidden = true;
    $('steps').hidden = state.mode === 'demo';
    $('shutter-result').textContent = 'Not read yet';
  }

  function formatBytes(bytes) {
    if (bytes == null) return null;
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (bytes >= 1000 && i < units.length - 1) { bytes /= 1000; i += 1; }
    return `${bytes.toFixed(i > 2 ? 1 : 0)} ${units[i]}`;
  }

  function renderDetails(d) {
    $('details').hidden = false;
    $('details').classList.remove('stale');
    $('raw').hidden = false;
    $('steps').hidden = true;
    $('sim').hidden = state.mode !== 'demo';

    $('model').textContent = d.fields.model || 'Model not reported';
    const identity = $('identity');
    identity.replaceChildren();
    addField(identity, 'Serial number', d.fields.serial);
    addField(identity, 'Firmware', d.fields.firmware);
    addField(identity, 'Read through', d.source === 'dlna' ? 'DLNA and newest photo'
      : d.source === 'eos-utility' ? 'EOS Utility (PTP/IP)' : `CCAPI ${d.versions.join(', ')}`);

    const readings = $('readings');
    readings.replaceChildren();
    if (!d.batteries.length) addField(readings, 'Battery', null);
    d.batteries.forEach((b, i) => {
      const level = b.level == null ? null : /^\d+$/.test(b.level) ? b.level + '%' : b.level;
      addField(readings, d.batteries.length > 1 ? `Battery ${i + 1}` : 'Battery',
        [level, b.name, b.quality && `condition: ${b.quality}`].filter(Boolean).join(', '));
    });
    const lensRead = d.endpoints.some((e) => e.key === 'lens' && e.state === 'ok');
    addField(readings, 'Lens', d.lens ? d.lens.name || 'Attached, name not reported' : lensRead ? 'No lens reported' : null);
    if (!d.storage.length) addField(readings, 'Memory card', null);
    d.storage.forEach((s) => {
      const free = formatBytes(s.freeBytes);
      const max = formatBytes(s.maxBytes);
      addField(readings, `Memory card${s.name ? ` (${s.name})` : ''}`, free && max ? `${free} free of ${max}` : free ? `${free} free` : max);
    });
    addField(readings, 'Temperature status', d.fields.temperature);
    addField(readings, 'MAC address', d.fields.mac);
    addField(readings, 'GUID', d.fields.guid);

    $('notes').replaceChildren(...(d.notes || []).map((text) => el('p', { textContent: text })));

    renderFirmware(d);
    renderShutter(d);
    renderRaw(d);
  }

  function renderFirmware({ fields, lens, source }) {
    const box = $('firmware');
    box.replaceChildren();
    if (state.mode === 'demo') return; // simulated versions mean nothing
    const add = (title, text, url, isUpdate) => box.append(el('div', { className: isUpdate ? 'update' : '' },
      el('strong', { textContent: title }),
      el('p', {}, text + ' ', el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', textContent: 'Canon support page' }))));

    if (fields.model) {
      const body = firmware.checkBody(fields.model, fields.firmware);
      const fromPhoto = source === 'dlna' ? ' The installed version was read from your newest photo, so take a new photo after updating.' : '';
      if (body.state === 'update') {
        add(`Camera firmware update available: ${body.latest}`, `Installed: ${body.installed}. Released ${body.released}. ${body.about}${fromPhoto}`, body.url, true);
      } else if (body.state === 'current') {
        add('No newer camera firmware known', `Installed: ${body.installed}. Newest found on ${body.checked}: ${body.latest}.`, body.url);
      } else if (body.state === 'unread') {
        add(`Newest known camera firmware: ${body.latest}`, 'The installed version could not be read. Compare it with the camera menu.', body.url);
      } else {
        add('Camera firmware not checked', 'This model is not in the app’s firmware list yet.', body.url);
      }
    }
    if (lens && lens.name) {
      const found = firmware.checkLens(lens.name);
      if (found.state === 'listed') {
        add(`Newest known lens firmware: ${found.latest}`, 'The app cannot read the installed lens version. Compare it with the camera menu.', found.url);
      } else if (found.state === 'none-found') {
        add('No lens firmware update found', `${lens.name}, checked ${found.checked}.`, found.url);
      } else {
        add('Lens firmware not checked', `${lens.name} is not in the app’s firmware list yet.`, found.url);
      }
    }
  }

  function renderShutter({ shutter, source }) {
    $('shutter-result').textContent = shutter.state === 'candidate'
      ? shutter.candidates.map((c) => `${c.value} (unverified, from “${c.field}” in ${c.path})`).join('; ')
      : source === 'dlna' ? 'Not available in DLNA mode' : 'Not reported by this camera over Wi-Fi';
  }

  const STATE_LABELS = { ok: 'Read', unsupported: 'Not offered', error: 'Failed', malformed: 'Unexpected reply' };

  function renderRaw(d) {
    $('endpoints').replaceChildren(...d.endpoints.map((e) => el('tr', {},
      el('td', { textContent: e.label }),
      el('td', { textContent: STATE_LABELS[e.state] + (e.message && e.state !== 'ok' ? `: ${e.message}` : '') }),
      el('td', { textContent: e.path || '' }))));
    $('raw-select').replaceChildren(
      el('option', { value: '', textContent: 'All responses' }),
      ...Object.keys(d.raw).map((path) => el('option', { value: path, textContent: path })));
    showJson();
  }

  /** Masks identifying values by key and also wherever the same value appears elsewhere. */
  function redact(value, secrets) {
    if (Array.isArray(value)) return value.map((item) => redact(item, secrets));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, v]) =>
        [key, /^(serial(number)?|guid|mac(address)?)$/i.test(key) && v ? '[hidden]' : redact(v, secrets)]));
    }
    if (typeof value === 'string') return secrets.reduce((text, secret) => text.replaceAll(secret, '[hidden]'), value);
    return value;
  }

  function currentJson() {
    const { raw, fields } = state.details;
    const path = $('raw-select').value;
    let output = path ? raw[path] : raw;
    if ($('redact').checked) {
      output = redact(output, [fields.serial, fields.guid, fields.mac].filter((s) => s && s.length > 3));
    }
    return JSON.stringify(output, null, 2);
  }

  function showJson() {
    if (state.details) $('json').textContent = currentJson();
  }

  async function copyJson() {
    const button = $('copy');
    try {
      await navigator.clipboard.writeText(currentJson());
      button.textContent = 'Copied';
    } catch {
      // Clipboard access can be denied; select the text so Ctrl/Cmd+C works.
      getSelection().selectAllChildren($('json'));
      button.textContent = 'Selected: press Ctrl/Cmd+C';
    }
    setTimeout(() => { button.textContent = 'Copy JSON'; }, 2000);
  }

  function downloadJson() {
    const url = URL.createObjectURL(new Blob([currentJson()], { type: 'application/json' }));
    el('a', { href: url, download: 'canon-camera-details.json' }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ---------- photo file ----------

  async function inspectFile(file) {
    if (!file) return;
    const out = $('file-result');
    let result;
    try {
      result = fileMetadata.inspect(await file.slice(0, FILE_READ_LIMIT).arrayBuffer(), file.name);
    } catch {
      out.replaceChildren(el('p', { textContent: `Could not read ${file.name}. Choose the file again.` }));
      return;
    }
    const fields = el('dl');
    for (const field of result.fields) addField(fields, field.label, field.value);
    const makerNote = result.makerNote.present
      ? `Maker note found${result.makerNote.bytes ? ` (${result.makerNote.bytes} bytes)` : ''}, not decoded.`
      : 'No maker note found.';
    const list = (items) => el('ul', {}, ...items.map((text) => el('li', { textContent: text })));
    const statusText = { implemented: 'Working', todo: 'TODO', unsupported: 'Unsupported' };
    out.replaceChildren(
      el('p', {}, el('strong', { textContent: file.name }), ` (${result.format === 'unknown' ? 'unrecognised format' : result.format})`),
      result.fields.length ? fields : el('p', { textContent: 'No readable camera metadata in this file.' }),
      el('p', { textContent: `Shutter count: ${result.shutter.message}` }),
      el('p', { className: 'muted', textContent: makerNote }),
      ...(result.warnings.length ? [list(result.warnings)] : []),
      el('details', {}, el('summary', { textContent: 'Parser status' }),
        list(result.parsers.map((p) => `${statusText[p.status]}: ${p.label}${p.note ? `. ${p.note}` : ''}`))));
  }

  // ---------- wiring ----------

  $('connect-form').addEventListener('submit', (event) => { event.preventDefault(); connectFromForm(); });
  $('search').addEventListener('click', () => (state.mode === 'proxy' ? autoSearch() : connectFromForm()));
  $('refresh').addEventListener('click', () => (state.base ? connectTo(state.base) : autoSearch()));
  $('stop').addEventListener('click', stop);
  $('demo-profile').addEventListener('change', runDemo);
  $('raw-select').addEventListener('change', showJson);
  $('redact').addEventListener('change', showJson);
  $('copy').addEventListener('click', copyJson);
  $('download').addEventListener('click', downloadJson);
  $('file').addEventListener('change', (event) => {
    inspectFile(event.target.files[0]);
    event.target.value = ''; // so the same file can be chosen again
  });
  document.querySelectorAll('input[name=mode]').forEach((radio) =>
    radio.addEventListener('change', () => setMode(radio.value)));

  // Accept drops on the zone, and stop a near miss from navigating away.
  for (const type of ['dragover', 'drop']) window.addEventListener(type, (event) => event.preventDefault());
  $('drop').addEventListener('dragover', () => $('drop').classList.add('over'));
  $('drop').addEventListener('dragleave', () => $('drop').classList.remove('over'));
  $('drop').addEventListener('drop', (event) => {
    $('drop').classList.remove('over');
    inspectFile(event.dataTransfer.files[0]);
  });

  async function proxyIsRunning() {
    if (!location.protocol.startsWith('http')) return false;
    try {
      const res = await fetch('/api/health', { cache: 'no-store', signal: AbortSignal.timeout(3000) });
      return res.ok && (await res.json()).app === 'canon-camera-details-wifi';
    } catch {
      return false;
    }
  }

  async function start() {
    const { protocol, host, port } = ccapi.DEFAULTS;
    $('protocol').value = protocol;
    $('host').value = host;
    $('port').value = port;
    state.manualBase = recallAddress(); // e.g. a camera on a custom port, which discovery cannot find
    if (state.manualBase) fillForm(state.manualBase);
    $('demo-profile').append(...demo.profiles.map((p) => el('option', { value: p.id, textContent: `${p.label}: ${p.description}` })));

    state.proxyAvailable = await proxyIsRunning();
    const proxyRadio = document.querySelector('input[name=mode][value=proxy]');
    proxyRadio.disabled = !state.proxyAvailable;
    if (!state.proxyAvailable) proxyRadio.parentElement.title = 'Run "node server.js" to use this mode';
    const wantsDemo = new URLSearchParams(location.search).has('demo');
    setMode(wantsDemo ? 'demo' : state.proxyAvailable ? 'proxy' : 'direct');
  }

  start();
})();
