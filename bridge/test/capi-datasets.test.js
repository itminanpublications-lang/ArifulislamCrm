'use strict';

// Tests for how capi.js finds the Meta dataset id when there is no
// datasets.json (a host with no file mounts): META_DATASET_ID and
// META_DATASET_BY_INBOX. Inbox ids are deliberately obscure so a developer's
// own datasets.json cannot collide with them. No network.

const { test } = require('node:test');
const assert = require('node:assert/strict');

function loadCapi(envOverrides) {
  const modulePath = require.resolve('../capi');
  const saved = {};
  for (const [name, value] of Object.entries(envOverrides)) {
    saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  delete require.cache[modulePath];
  try {
    return require('../capi');
  } finally {
    delete require.cache[modulePath];
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const INBOX_A = 987654;
const INBOX_B = 987655;

test('META_DATASET_ID is the default dataset for every inbox', () => {
  const capi = loadCapi({ META_DATASET_ID: '111', META_DATASET_BY_INBOX: undefined });
  assert.equal(capi.datasetFor(INBOX_A), '111');
  assert.equal(capi.datasetFor(INBOX_B), '111');
  assert.equal(capi.datasets.default, '111');
});

test('META_DATASET_BY_INBOX maps one inbox, the rest use the default', () => {
  const capi = loadCapi({ META_DATASET_ID: '111', META_DATASET_BY_INBOX: `{"${INBOX_A}":"222"}` });
  assert.equal(capi.datasetFor(INBOX_A), '222');
  assert.equal(capi.datasetFor(INBOX_B), '111');
  assert.equal(capi.datasetsError, null);
});

test('numbers in the JSON are accepted and trimmed to strings', () => {
  const capi = loadCapi({ META_DATASET_ID: ' 111 ', META_DATASET_BY_INBOX: `{"${INBOX_A}": 333}` });
  assert.equal(capi.datasetFor(INBOX_A), '333');
  assert.equal(capi.datasetFor(INBOX_B), '111');
});

test('a CHANGE_ME dataset inside the JSON is ignored', () => {
  const capi = loadCapi({ META_DATASET_ID: '111', META_DATASET_BY_INBOX: `{"${INBOX_A}":"CHANGE_ME_DATASET"}` });
  assert.equal(capi.datasetFor(INBOX_A), '111');
});

test('invalid JSON is reported and the default dataset still works', () => {
  const capi = loadCapi({ META_DATASET_ID: '111', META_DATASET_BY_INBOX: '{not json' });
  assert.match(capi.datasetsError, /META_DATASET_BY_INBOX is not valid JSON/);
  assert.equal(capi.datasetFor(INBOX_A), '111');
});

test('JSON that is not an object is reported', () => {
  const capi = loadCapi({ META_DATASET_ID: '111', META_DATASET_BY_INBOX: '[1,2]' });
  assert.match(capi.datasetsError, /not a JSON object/);
});

test('an empty environment gives an empty dataset, not a crash', () => {
  const capi = loadCapi({ META_DATASET_ID: undefined, META_DATASET_BY_INBOX: undefined });
  assert.equal(typeof capi.datasetFor(INBOX_A), 'string');
});

test('the access token is never part of the dataset configuration', () => {
  const capi = loadCapi({ META_ACCESS_TOKEN: 'secret-token-value-12345', META_DATASET_ID: '111' });
  assert.equal(JSON.stringify(capi.datasets).includes('secret-token-value-12345'), false);
  assert.equal(capi.maskSecrets('x secret-token-value-12345 y').includes('secret-token-value-12345'), false);
});
