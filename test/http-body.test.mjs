import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { matchingContentType, ownFields, parseUtf8Json, readBoundedBody } from '../src/http-body.mjs';

const request = (chunks, headers = {}) => Object.assign(Readable.from(chunks), { headers });

test('bounded body accepts the exact byte limit and rejects both declared and streamed oversize bodies', async () => {
  const chunks = [Buffer.from('é'), Buffer.from('ok')];
  assert.deepEqual(await readBoundedBody(request(chunks), 4), Buffer.from('éok'));
  const declared = request(chunks, { 'content-length': '4' });
  assert.equal(await readBoundedBody(declared, 3), undefined);
  assert.equal(declared.readableDidRead, false);
  const streamed = request([...chunks, Buffer.from('remaining')]);
  assert.equal(await readBoundedBody(streamed, 3), undefined);
  assert.equal(streamed.destroyed, false, 'the caller can still answer the request');
  streamed.destroy();
});

test('JSON routes retain their content-type, UTF-8 and exact-field rules', () => {
  const type = 'Application/JSON; charset=UTF-8';
  const req = { headers: { 'content-type': type }, headersDistinct: { 'content-type': [type, type] } };
  assert.equal(matchingContentType(req, 'application/json'), type);
  assert.equal(matchingContentType(req, 'application/json', { single: true }), undefined);
  req.headersDistinct['content-type'].pop();
  assert.equal(matchingContentType(req, 'application/json', { single: true }), type);
  assert.throws(() => parseUtf8Json(Buffer.from([0x22, 0xff, 0x22])), TypeError);
  const value = parseUtf8Json(Buffer.from('\uFEFF{"text":"hello"}'));
  assert.ok(ownFields(value, 'text'));
  assert.equal(ownFields({ ...value, extra: true }, 'text'), false);
  assert.equal(ownFields([], 'length'), false);
});