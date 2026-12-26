/*
 * CCAPI client logic: base URL handling, endpoint discovery and response parsing.
 * No network code lives here; callers supply fetchJson(path), so the same parser
 * serves direct mode, proxy mode and the demo cameras.
 *
 * Field names come from general CCAPI knowledge and have NOT been verified on
 * hardware, so every value is treated as optional and possibly malformed.
 */
(function (root) {
  'use strict';

  const DEFAULTS = Object.freeze({ protocol: 'http', host: '192.168.1.2', port: 8080 });

  // One request at a time, in this order.
  const ENDPOINTS = [
    { key: 'deviceinformation', label: 'Device information', suffix: 'deviceinformation', parse: parseDevice },
    { key: 'battery', label: 'Battery', suffix: 'devicestatus/battery', parse: parseBattery },
    { key: 'batterylist', label: 'Battery list', suffix: 'devicestatus/batterylist', parse: parseBatteryList },
    { key: 'lens', label: 'Lens', suffix: 'devicestatus/lens', parse: parseLens },
    { key: 'storage', label: 'Storage', suffix: 'devicestatus/storage', parse: parseStorage },
    { key: 'temperature', label: 'Temperature', suffix: 'devicestatus/temperature', parse: parseTemperature }
  ];

  // Whole-key match on purpose: "contentsnumber", "filenumber" or "remainingshotcount" must never qualify.
  const SHUTTER_KEY = /^(total|mechanical|electronic)?(shutter(release|actuation)?(count|counter)|shutteractuations|shot(count|counter))$/;

  // --- Base URL ---------------------------------------------------------------

  function buildBaseUrl(options) {
    const input = options || {};
    const host = String(input.host == null ? '' : input.host).trim();
    if (!host) throw new Error('Enter the camera address, for example 192.168.1.2.');

    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) return originOf(host, host);

    const protocol = String(input.protocol || DEFAULTS.protocol).trim().toLowerCase().replace(/:(\/\/)?$/, '');
    if (protocol !== 'http' && protocol !== 'https') throw new Error('Protocol must be http or https.');

    let authority = host.replace(/[/?#].*$/, '');
    // Two or more colons without brackets can only be a bare IPv6 literal.
    if (!authority.startsWith('[') && authority.split(':').length > 2) authority = '[' + authority + ']';
    // "192.168.1.2:8080" pasted into the host field: that port wins over the port field.
    if (!/^(\[[^\]]*\]|[^:[]*):/.test(authority)) authority += ':' + parsePort(input.port);
    return originOf(protocol + '://' + authority, host);
  }

  function parsePort(value) {
    const text = value == null || value === '' ? String(DEFAULTS.port) : String(value).trim();
    const port = Number(text);
    if (!/^\d+$/.test(text) || port < 1 || port > 65535) {
      throw new Error('Port must be a whole number from 1 to 65535.');
    }
    return port;
  }

  function originOf(text, shown) {
    const authority = text.replace(/^[^/]*\/\//, '').replace(/[/?#].*$/, '');
    if (authority.includes('@')) {
      throw new Error('Remove the user name and password from the address and enter them separately.');
    }
    const portText = /:([^:\]]*)$/.exec(authority);
    if (portText) {
      if (!portText[1]) throw new Error('Port must be a whole number from 1 to 65535.');
      parsePort(portText[1]);
    }
    let url;
    try {
      url = new URL(text);
    } catch (e) {
      throw new Error('"' + shown + '" is not a valid camera address.');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Protocol must be http or https.');
    // URL silently expands "192.168.1" to 192.168.0.1, which would contact the wrong device.
    if (/^\d+(\.\d+){3}$/.test(url.hostname) && authority.replace(/:\d+$/, '') !== url.hostname) {
      throw new Error('"' + shown + '" is not a complete IPv4 address.');
    }
    return url.origin;
  }

  // --- Collecting -------------------------------------------------------------

  async function collectDetails(fetchJson, onProgress) {
    const details = {
      reachable: false,
      fatal: null,
      versions: [],
      fields: { model: null, manufacturer: null, firmware: null, serial: null, guid: null, mac: null, temperature: null },
      batteries: [],
      lens: null,
      storage: [],
      endpoints: [],
      raw: {},
      shutter: { state: 'not-reported', candidates: [] }
    };
    const total = ENDPOINTS.length + 1;
    let done = 0;
    const progress = (label, path) => {
      try {
        if (typeof onProgress === 'function') onProgress({ done, total, label, path });
      } catch (e) { /* a UI callback must not abort the read */ }
    };

    progress('API list', '/ccapi');
    const list = await request(fetchJson, '/ccapi');
    details.raw['/ccapi'] = { status: list.status, data: list.data, error: list.error };
    details.reachable = list.status !== null || list.ok;
    const listRow = { key: 'apilist', label: 'API list', path: '/ccapi', state: 'ok', status: list.status, message: '' };
    details.endpoints.push(listRow);

    // A 2xx reply that is not JSON still proves something answered; fall through to ver100.
    if (!list.ok && !isSuccess(list.status)) {
      listRow.state = 'error';
      listRow.message = list.error.message;
      details.fatal = Object.assign({}, list.error, { status: list.status });
      return details;
    }

    const api = readApiList(list.ok ? list.data : null);
    details.versions = api.versions;
    if (!api.usable) {
      listRow.state = 'malformed';
      listRow.message = 'The API list was not in the expected format; trying ver100 paths.';
    }

    for (const endpoint of ENDPOINTS) {
      done += 1;
      const path = api.usable ? api.paths[endpoint.suffix] : '/ccapi/ver100/' + endpoint.suffix;
      const row = { key: endpoint.key, label: endpoint.label, path: path || null, state: 'ok', status: null, message: '' };
      details.endpoints.push(row);
      progress(endpoint.label, row.path);
      if (!path) {
        row.state = 'unsupported';
        row.message = 'Not advertised by this camera.';
        continue;
      }

      const result = await request(fetchJson, path);
      details.raw[path] = { status: result.status, data: result.data, error: result.error };
      row.status = result.status;
      if (result.ok) {
        const parsed = isObject(result.data) && endpoint.parse(result.data, details);
        if (!parsed) {
          row.state = 'malformed';
          row.message = 'The response did not contain the expected fields.';
        } else if (typeof parsed === 'string') {
          row.message = parsed;
        }
      } else if ([404, 405, 501].includes(result.status)) {
        row.state = 'unsupported';
        row.message = 'The camera does not offer this endpoint (HTTP ' + result.status + ').';
      } else {
        row.state = isSuccess(result.status) ? 'malformed' : 'error';
        row.message = result.error.message;
      }
    }

    details.shutter.candidates = scanShutter(details.raw);
    if (details.shutter.candidates.length) details.shutter.state = 'candidate';
    done = total;
    progress('Done', null);
    return details;
  }

  // Normalises whatever fetchJson does (including throwing) into one shape.
  async function request(fetchJson, path) {
    let result;
    try {
      result = await fetchJson(path);
    } catch (e) {
      const message = e && e.message ? String(e.message) : 'The request failed.';
      return { ok: false, status: null, data: null, error: { code: 'FETCH_FAILED', message } };
    }
    if (!isObject(result)) {
      return { ok: false, status: null, data: null, error: { code: 'FETCH_FAILED', message: 'The request returned no result.' } };
    }
    const ok = result.ok === true;
    const status = Number.isInteger(result.status) ? result.status : null;
    const data = result.data === undefined ? null : result.data;
    if (ok) return { ok, status, data, error: null };
    const given = isObject(result.error) ? result.error : {};
    const error = Object.assign({}, given, {
      code: text(given.code) || (status === null ? 'NETWORK' : 'HTTP_' + status),
      message: text(given.message) || (status === null ? 'The camera did not answer.' : 'The camera answered HTTP ' + status + '.')
    });
    return { ok, status, data, error };
  }

  // Maps each endpoint we know to the highest advertised, readable version.
  function readApiList(data) {
    const found = { usable: false, versions: [], paths: {} };
    if (!isObject(data)) return found;
    const best = {};
    for (const key of Object.keys(data)) {
      if (!/^ver\d+$/.test(key) || !Array.isArray(data[key])) continue;
      found.versions.push(key);
      for (const item of data[key]) {
        const path = isObject(item) ? ccapiPath(item.url) || ccapiPath(item.path) : null;
        if (!path) continue;
        found.usable = true;
        const match = /^\/ccapi\/ver(\d+)\/(.+)$/.exec(path);
        if (!match || item.get === false) continue;
        const version = Number(match[1]);
        const suffix = match[2];
        if (!ENDPOINTS.some((e) => e.suffix === suffix)) continue;
        if (best[suffix] === undefined || version > best[suffix]) {
          best[suffix] = version;
          found.paths[suffix] = path;
        }
      }
    }
    found.versions.sort((a, b) => a.slice(3) - b.slice(3));
    return found;
  }

  // Only the path is kept: a listed absolute URL must never redirect us (or credentials) to another host.
  function ccapiPath(value) {
    if (typeof value !== 'string' || !value) return null;
    try {
      const path = new URL(value, 'http://camera.invalid/').pathname.replace(/\/+$/, '');
      return path === '/ccapi' || path.startsWith('/ccapi/') ? path : null;
    } catch (e) {
      return null;
    }
  }

  // --- Endpoint parsers -------------------------------------------------------
  // Each returns false when nothing expected was found, true or a note otherwise.

  function parseDevice(data, details) {
    const map = {
      model: 'productname', manufacturer: 'manufacturer', firmware: 'firmwareversion',
      serial: 'serialnumber', guid: 'guid', mac: 'macaddress'
    };
    let any = false;
    for (const field of Object.keys(map)) {
      details.fields[field] = text(data[map[field]]);
      if (details.fields[field] !== null) any = true;
    }
    return any;
  }

  function toBattery(item) {
    if (!isObject(item)) return null;
    const battery = { name: text(item.name), kind: text(item.kind), level: text(item.level), quality: text(item.quality) };
    return Object.values(battery).some((v) => v !== null) ? battery : null;
  }

  function parseBattery(data, details) {
    const battery = toBattery(data);
    if (battery) details.batteries = [battery];
    return Boolean(battery);
  }

  function parseBatteryList(data, details) {
    if (!Array.isArray(data.batterylist)) return false;
    const batteries = data.batterylist.map(toBattery).filter(Boolean);
    // The list covers grips with two batteries, so it replaces the single reading.
    if (batteries.length) details.batteries = batteries;
    if (data.batterylist.length === 0) return 'No battery listed.';
    return batteries.length > 0;
  }

  function parseLens(data, details) {
    if (!('name' in data) && !('mount' in data)) return false;
    const name = text(data.name);
    const mount = typeof data.mount === 'boolean' ? data.mount : text(data.mount);
    if (name === null && !mount) return 'No lens reported.';
    details.lens = { mount, name };
    return true;
  }

  function parseStorage(data, details) {
    if (!Array.isArray(data.storagelist)) return false;
    details.storage = data.storagelist.filter(isObject).map((item) => ({
      name: text(item.name),
      access: text(item.accesscapability),
      maxBytes: count(item.maxsize),
      freeBytes: count(item.spacesize),
      items: count(item.contentsnumber)
    })).filter((item) => Object.values(item).some((v) => v !== null));
    if (data.storagelist.length === 0) return 'No memory card listed.';
    return details.storage.length > 0;
  }

  function parseTemperature(data, details) {
    details.fields.temperature = text(data.status);
    return details.fields.temperature !== null;
  }

  // --- Shutter scan -----------------------------------------------------------

  // No CCAPI shutter-count endpoint is publicly documented. This only surfaces a
  // clearly named field if a body happens to return one; it never estimates.
  function scanShutter(raw) {
    const candidates = [];
    let budget = 20000;
    const visit = (value, path, trail, depth) => {
      if (value === null || typeof value !== 'object' || depth > 12) return;
      for (const key of Object.keys(value)) {
        if (budget-- <= 0) return;
        const child = value[key];
        const field = trail ? trail + '.' + key : key;
        if (SHUTTER_KEY.test(key.toLowerCase().replace(/[^a-z0-9]/g, ''))) {
          const number = count(child);
          if (number !== null) candidates.push({ path, field, value: number });
        }
        visit(child, path, field, depth + 1);
      }
    };
    for (const path of Object.keys(raw)) visit(raw[path].data, path, '', 0);
    return candidates;
  }

  // --- Value helpers ----------------------------------------------------------

  function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function isSuccess(status) {
    return status !== null && status >= 200 && status < 300;
  }

  function text(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  // Non-negative integer, also when sent as a digit string.
  function count(value) {
    const number = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
    return Number.isSafeInteger(number) && number >= 0 ? number : null;
  }

  const api = { DEFAULTS, buildBaseUrl, collectDetails };
  root.CCD = root.CCD || {};
  root.CCD.ccapi = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(globalThis);
