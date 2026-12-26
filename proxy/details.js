'use strict';

/* Shapes shared by the non-CCAPI readers. They match what lib/ccapi.js returns, so the page renders all three. */

function emptyDetails(source) {
  return {
    source, // 'eos-utility' | 'dlna'
    reachable: true,
    fatal: null,
    versions: [],
    fields: { model: null, manufacturer: null, firmware: null, serial: null, guid: null, mac: null, temperature: null },
    batteries: [],
    lens: null,
    storage: [],
    endpoints: [],
    raw: {},
    shutter: { state: 'not-reported', candidates: [] },
    notes: [],
  };
}

class CameraError extends Error {
  constructor(code, message, hint) {
    super(message);
    Object.assign(this, { code, hint });
  }
}

module.exports = { emptyDetails, CameraError };
