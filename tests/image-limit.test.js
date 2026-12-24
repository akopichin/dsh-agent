import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fixImageLimit } from '../src/image-limit.js';

test('предел картинки подставляется только вместо NaN и убирается', () => {
  const store = { readImageRequest(image, target) { return { self: this === store, image, target }; } };
  const original = store.readImageRequest;
  const restore = fixImageLimit(store);
  const megabyte = 1024 * 1024;
  assert.deepEqual(store.readImageRequest('i', { width: 5, height: 6, maxImageBytes: NaN, imageTargetBytes: NaN }), {
    self: true, image: 'i', target: { width: 5, height: 6, maxImageBytes: megabyte, imageTargetBytes: megabyte },
  });
  const own = { width: 5, height: 6, maxImageBytes: 9, imageTargetBytes: 8 };
  assert.equal(store.readImageRequest('i', own).target, own);
  restore();
  assert.equal(store.readImageRequest, original);
});
