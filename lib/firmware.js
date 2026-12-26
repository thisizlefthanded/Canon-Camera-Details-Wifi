/*
 * Newest firmware known for each camera body and lens.
 *
 * This is a hand-checked list, not a live lookup: Canon offers no public API for it, and the
 * laptop has no internet on a camera's own Wi-Fi. Add an entry only with a Canon source
 * and the date it was checked. Unknown models are reported as unknown, never as up to date.
 */
(function (root) {
  'use strict';

  const SUPPORT_URL = 'https://www.canon-europe.com/support/';

  const BODIES = [
    {
      models: ['EOS 760D', 'EOS Rebel T6s', 'EOS 8000D'], // one camera, three regional names
      latest: '1.0.1',
      released: 'November 2019',
      about: 'Fixes security problems in PTP communication and in the update process.',
      url: 'https://www.canon.com.au/support/support-news/firmware-updates/eos-rebel-t6s-760d-firmware-update-version-1-0-1',
      checked: '2026-12-26'
    }
  ];

  // latest: null means we looked and found no update.
  const LENSES = [
    {
      models: ['EF-S18-55mm f/4-5.6 IS STM'],
      latest: null,
      url: 'https://www.canon-europe.com/support/consumer/products/lenses/ef-s/ef-s-18-55mm-f4-56-is-stm.html',
      checked: '2026-12-26'
    }
  ];

  const normalise = (name) => String(name || '').toLowerCase().replace(/^canon\s+/, '').replace(/\s+/g, ' ').trim();
  const find = (list, name) => list.find((entry) => entry.models.some((model) => normalise(model) === normalise(name)));

  // Accepts "1.0.0" and longer forms that contain it.
  function parseVersion(text) {
    const match = /(\d+)\.(\d+)\.(\d+)/.exec(text || '');
    return match ? match.slice(1).map(Number) : null;
  }

  function isOlder(current, latest) {
    const a = parseVersion(current);
    const b = parseVersion(latest);
    const at = a.findIndex((part, i) => part !== b[i]);
    return at !== -1 && a[at] < b[at];
  }

  /** state: 'update' | 'current' | 'unread' (installed version unknown) | 'unknown' (model not listed) */
  function checkBody(model, installed) {
    const entry = find(BODIES, model);
    if (!entry) return { state: 'unknown', url: SUPPORT_URL };
    const state = !parseVersion(installed) ? 'unread' : isOlder(installed, entry.latest) ? 'update' : 'current';
    return Object.assign({ state, installed: installed || null }, entry);
  }

  /** state: 'listed' (an update exists; the camera does not report the installed one) | 'none-found' | 'unknown' */
  function checkLens(name) {
    const entry = find(LENSES, name);
    if (!entry) return { state: 'unknown', url: SUPPORT_URL };
    return Object.assign({ state: entry.latest ? 'listed' : 'none-found' }, entry);
  }

  const api = { checkBody, checkLens };
  root.CCD = root.CCD || {};
  root.CCD.firmware = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(globalThis);
