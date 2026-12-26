'use strict';

/*
 * Reads camera details in DLNA mode, the "view on TV" Wi-Fi option on many Canon bodies without CCAPI.
 * The camera describes itself over UPnP; the start of its newest JPEG adds serial number, firmware and lens.
 * No pairing is needed. Browse is a UPnP read action, although it is sent as a POST.
 */

const http = require('node:http');
const { emptyDetails, CameraError } = require('./details');
const fileMetadata = require('../lib/file-metadata.js');

const TIMEOUT_MS = 8000;
const XML_LIMIT = 512 * 1024;
const HEADER_BYTES = 256 * 1024; // Exif sits at the start; the rest of the photo is not downloaded
const MAX_DEPTH = 8;
const CONTENT_DIRECTORY = 'urn:schemas-upnp-org:service:ContentDirectory:1';

/** Resolves with up to maxBytes, then hangs up. These cameras reject Range requests with 406. */
function request(url, { method = 'GET', headers = {}, body, maxBytes = XML_LIMIT, signal } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const req = http.request(url, { method, signal, headers: { Connection: 'close', ...headers }, agent: false }, (res) => {
      const finish = () => { clearTimeout(timer); resolve({ status: res.statusCode, body: Buffer.concat(chunks).subarray(0, maxBytes) }); };
      res.on('data', (chunk) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= maxBytes) { finish(); req.destroy(); }
      });
      res.on('end', finish);
      res.on('error', fail);
    });
    const fail = () => {
      clearTimeout(timer);
      reject(new CameraError('DLNA_UNREACHABLE', 'The camera stopped answering.', 'Wake the camera and keep its Wi-Fi screen open.'));
    };
    const timer = setTimeout(() => req.destroy(new Error('timeout')), TIMEOUT_MS);
    req.on('error', fail);
    req.end(body);
  });
}

const unescapeXml = (text) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const escapeXml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const tag = (xml, name) => {
  const match = new RegExp(`<${name}(?:\\s[^>]*)?>([^<]*)</${name}>`).exec(xml);
  return match ? unescapeXml(match[1]).trim() || null : null;
};

function parseDescription(xml) {
  const service = (xml.match(/<service>[\s\S]*?<\/service>/g) || []).find((part) => part.includes(CONTENT_DIRECTORY));
  return {
    manufacturer: tag(xml, 'manufacturer'),
    name: tag(xml, 'friendlyName'),
    udn: tag(xml, 'UDN'),
    controlUrl: service ? tag(service, 'controlURL') : null,
  };
}

// A URL the camera hands us must stay on the camera, or it could point the proxy elsewhere.
function sameHost(value, base) {
  const url = new URL(value, base);
  if (url.protocol !== 'http:' || url.hostname !== new URL(base).hostname) {
    throw new CameraError('DLNA_BAD_REPLY', 'The camera gave an address outside itself.');
  }
  return url;
}

async function browse(control, id, start, signal) {
  const body = '<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
    + 's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>'
    + `<u:Browse xmlns:u="${CONTENT_DIRECTORY}"><ObjectID>${escapeXml(id)}</ObjectID>`
    + '<BrowseFlag>BrowseDirectChildren</BrowseFlag><Filter>*</Filter>'
    + `<StartingIndex>${start}</StartingIndex><RequestedCount>1</RequestedCount><SortCriteria></SortCriteria>`
    + '</u:Browse></s:Body></s:Envelope>';
  const reply = await request(control, {
    method: 'POST', body, signal,
    headers: { 'Content-Type': 'text/xml; charset="utf-8"', 'Content-Length': Buffer.byteLength(body), SOAPACTION: `"${CONTENT_DIRECTORY}#Browse"` },
  });
  const xml = reply.body.toString('utf8');
  if (reply.status !== 200) throw new CameraError('DLNA_BAD_REPLY', `The camera refused to list its card (HTTP ${reply.status}).`);
  return { listing: tag(xml, 'Result') || '', total: Number(tag(xml, 'TotalMatches')) || 0 };
}

async function lastChild(control, id, signal) {
  const first = await browse(control, id, 0, signal);
  return first.total > 1 ? browse(control, id, first.total - 1, signal) : first;
}

/** Follows the last folder at each level, then takes the last item. Returns null if it is not a JPEG. */
async function newestPhoto(control, signal) {
  let id = '0';
  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    const { listing } = await lastChild(control, id, signal);
    const folder = /<container\s[^>]*?\bid="([^"]+)"/.exec(listing);
    if (folder) { id = unescapeXml(folder[1]); continue; }
    // Resized copies carry a DLNA.ORG_PN profile and may lack Exif, so take the original.
    const original = [...listing.matchAll(/<res\s([^>]*)>([^<]+)<\/res>/g)]
      .find(([, attributes]) => attributes.includes('image/jpeg') && !attributes.includes('DLNA.ORG_PN'));
    return original ? { title: tag(listing, 'dc:title'), url: unescapeXml(original[2]) } : null;
  }
  return null;
}

async function readDlna(location, { signal } = {}) {
  const page = await request(new URL(location), { signal });
  const description = parseDescription(page.body.toString('utf8'));
  if (page.status !== 200 || !/canon/i.test(description.manufacturer || '')) {
    throw new CameraError('DLNA_BAD_REPLY', 'The device did not describe itself as a Canon camera.');
  }

  const details = emptyDetails('dlna');
  Object.assign(details.fields, { model: description.name, manufacturer: description.manufacturer, guid: description.udn });
  details.endpoints.push({ key: 'description', label: 'Device description', path: new URL(location).pathname, state: 'ok', status: 200, message: '' });
  details.raw['DLNA device description'] = { status: 200, data: { manufacturer: description.manufacturer, name: description.name, guid: description.udn }, error: null };
  details.notes.push('The camera is in DLNA mode, which does not share battery level or shutter count. For those, choose EOS Utility (Remote control) on the camera.');

  const row = { key: 'photo', label: 'Newest photo header', path: null, state: 'unsupported', status: null, message: 'No JPEG found on the card.' };
  details.endpoints.push(row);
  try {
    const photo = description.controlUrl && await newestPhoto(sameHost(description.controlUrl, location), signal);
    if (photo) addPhoto(details, row, photo, await request(sameHost(photo.url, location), { maxBytes: HEADER_BYTES, signal }));
  } catch (error) {
    row.state = 'error'; // the model is still worth showing
    row.message = error instanceof CameraError ? error.message : 'The photo could not be read.';
  }
  return details;
}

function addPhoto(details, row, photo, reply) {
  row.path = photo.title;
  row.status = reply.status;
  const { fields } = fileMetadata.inspect(reply.body, photo.title);
  if (reply.status !== 200 || !fields.length) {
    row.state = 'error';
    row.message = 'The photo has no readable camera metadata.';
    return;
  }
  const value = (label) => fields.find((field) => field.label === label)?.value || null;
  if (value('Model') !== details.fields.model) {
    // A card can hold photos from another camera; its serial number must not be shown for this one.
    row.state = 'unsupported';
    row.message = 'The newest photo does not match this camera’s name, so its data was not used.';
    return;
  }
  row.state = 'ok';
  row.message = '';
  details.fields.serial = value('Body serial number');
  details.fields.firmware = value('Canon firmware');
  if (value('Lens model')) details.lens = { mount: null, name: value('Lens model') };
  const taken = (value('Date taken') || '').replace(/^(\d+):(\d+):/, '$1-$2-');
  details.notes.push(`Serial number, firmware and lens come from ${photo.title || 'the newest photo'}${taken ? `, taken ${taken}` : ''}, not from a live reading.`);
  details.raw['Newest photo header'] = {
    status: reply.status,
    data: Object.fromEntries(fields.map((field) => [field.label === 'Body serial number' ? 'serialnumber' : field.label, field.value])),
    error: null,
  };
}

module.exports = { readDlna, parseDescription };
