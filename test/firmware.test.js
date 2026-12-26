'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { checkBody, checkLens } = require('../lib/firmware.js');

test('compares the installed body firmware with the newest known', () => {
  assert.equal(checkBody('Canon EOS 760D', '1.0.0').state, 'update');
  assert.equal(checkBody('Canon EOS 760D', '1.0.0').latest, '1.0.1');
  assert.equal(checkBody('Canon EOS REBEL T6s', '1.0.1').state, 'current');
  assert.equal(checkBody('Canon EOS 760D', '1.0.10').state, 'current'); // numeric, not text, order
  assert.equal(checkBody('Canon EOS 760D', '3-1.0.0').state, 'update');
  assert.equal(checkBody('Canon EOS 760D', null).state, 'unread');
});

test('unlisted models and lenses are unknown, never up to date', () => {
  for (const model of ['Canon EOS 76', 'Canon EOS 760D Mark II', '', null]) assert.equal(checkBody(model, '1.0.0').state, 'unknown');
  assert.equal(checkLens('EF50mm f/1.8 STM').state, 'unknown');
  assert.equal(checkLens('EF-S18-55mm f/4-5.6 IS STM').state, 'none-found');
});
