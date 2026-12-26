/*
 * Simulated cameras for trying the UI and parsers without hardware.
 * Responses are hand-written approximations, not captures from a real camera.
 * No profile returns a shutter count, because no documented endpoint provides one.
 */
(function (root) {
  'use strict';

  const DEVICE = {
    manufacturer: 'Simulated',
    productname: 'DEMO EOS (simulated)',
    guid: '00000000-0000-0000-0000-000000000000',
    serialnumber: 'DEMO-000000',
    macaddress: '00:00:00:00:00:00',
    firmwareversion: '0.0.0-demo'
  };
  const BATTERY = { name: 'DEMO-BATTERY', kind: 'battery', level: 'full', quality: 'good' };

  const ok = (data) => ({ status: 200, data });
  const fail = (status, message) => ({ status, data: { message } });
  const advertise = (version, suffixes) => suffixes.map((suffix) => ({
    path: '/ccapi/' + version + '/' + suffix, get: true, post: false, put: false, delete: false
  }));

  const PROFILES = {
    full: {
      label: 'Full details',
      description: 'Every endpoint this app reads answers normally.',
      routes: {
        '/ccapi': ok({
          ver100: advertise('ver100', ['deviceinformation', 'devicestatus/battery', 'devicestatus/lens',
            'devicestatus/storage', 'devicestatus/temperature']),
          ver110: advertise('ver110', ['devicestatus/batterylist', 'devicestatus/storage'])
        }),
        '/ccapi/ver100/deviceinformation': ok(DEVICE),
        '/ccapi/ver100/devicestatus/battery': ok(BATTERY),
        '/ccapi/ver110/devicestatus/batterylist': ok({ batterylist: [BATTERY] }),
        '/ccapi/ver100/devicestatus/lens': ok({ mount: true, name: 'DEMO 50mm lens (simulated)' }),
        '/ccapi/ver110/devicestatus/storage': ok({
          storagelist: [{
            name: 'card1', path: '/ccapi/ver110/contents/card1', accesscapability: 'readwrite',
            maxsize: 64000000000, spacesize: 48000000000, contentsnumber: 321
          }]
        }),
        '/ccapi/ver100/devicestatus/temperature': ok({ status: 'normal' })
      }
    },
    partial: {
      label: 'Partial support',
      description: 'No lens attached, some endpoints missing, and storage is busy (503).',
      routes: {
        '/ccapi': ok({
          ver100: advertise('ver100', ['deviceinformation', 'devicestatus/battery', 'devicestatus/lens', 'devicestatus/storage'])
        }),
        '/ccapi/ver100/deviceinformation': ok({
          productname: DEVICE.productname, serialnumber: DEVICE.serialnumber, firmwareversion: DEVICE.firmwareversion
        }),
        '/ccapi/ver100/devicestatus/battery': ok({ name: BATTERY.name, kind: 'battery', level: 'low' }),
        '/ccapi/ver100/devicestatus/lens': ok({ mount: false, name: '' }),
        '/ccapi/ver100/devicestatus/storage': fail(503, 'Device busy')
      }
    },
    auth: {
      label: 'Sign-in required',
      description: 'The camera answers 401 until a user name and password are supplied.',
      routes: { '/ccapi': fail(401, 'Unauthorized') }
    },
    malformed: {
      label: 'Malformed responses',
      description: 'Unexpected types and shapes, to show that bad data does not break the app.',
      routes: {
        '/ccapi': ok({
          ver100: [null, 42, { path: 7 }].concat(advertise('ver100', ['deviceinformation', 'devicestatus/battery',
            'devicestatus/batterylist', 'devicestatus/lens', 'devicestatus/storage', 'devicestatus/temperature'])),
          ver110: 'not a list'
        }),
        '/ccapi/ver100/deviceinformation': ok({ productname: DEVICE.productname, serialnumber: { nested: true }, firmwareversion: null }),
        '/ccapi/ver100/devicestatus/battery': ok(null),
        '/ccapi/ver100/devicestatus/batterylist': ok({ batterylist: 'full' }),
        '/ccapi/ver100/devicestatus/lens': ok([]),
        '/ccapi/ver100/devicestatus/storage': ok({ storagelist: [null, 'card1', {}] }),
        '/ccapi/ver100/devicestatus/temperature': ok('<html>not json</html>')
      }
    }
  };

  const profiles = Object.keys(PROFILES).map((id) => ({
    id, label: PROFILES[id].label, description: PROFILES[id].description
  }));

  function createFetch(profileId) {
    if (!Object.prototype.hasOwnProperty.call(PROFILES, profileId)) {
      throw new Error('Unknown demo profile: ' + profileId);
    }
    const routes = PROFILES[profileId].routes;
    return async function fetchJson(path) {
      const route = Object.prototype.hasOwnProperty.call(routes, path) ? routes[path] : fail(404, 'Not found');
      const success = route.status < 300;
      return {
        ok: success,
        status: route.status,
        data: JSON.parse(JSON.stringify(route.data)), // callers may mutate their copy
        error: success ? null : {
          code: 'HTTP_' + route.status,
          message: 'Simulated camera answered HTTP ' + route.status + ' (' + route.data.message + ').'
        }
      };
    };
  }

  const api = { profiles, createFetch };
  root.CCD = root.CCD || {};
  root.CCD.demo = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(globalThis);
