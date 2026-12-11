import assert from "node:assert/strict";
import test from "node:test";
import { ViewFileStore } from "./view-files.js";

const bytes = (n: number) => Buffer.alloc(n, 1);

test("a view token can be read many times until it expires", () => {
  let clock = 0;
  const store = new ViewFileStore(50, 1000, 100, () => clock);
  const token = store.put(bytes(3), "application/pdf");

  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(store.get(token)?.mimeType, "application/pdf");
  assert.equal(store.get(token)?.bytes.length, 3);
  clock = 99;
  assert.ok(store.get(token));
  clock = 100;
  assert.equal(store.get(token), undefined);
  assert.equal(store.get("unknown"), undefined);
});

test("the entry cap evicts the oldest entry", () => {
  const store = new ViewFileStore(2, 1000);
  const first = store.put(bytes(1), "image/png");
  const second = store.put(bytes(1), "image/png");
  const third = store.put(bytes(1), "image/png");

  assert.equal(store.get(first), undefined);
  assert.ok(store.get(second));
  assert.ok(store.get(third));
});

test("the byte cap evicts the oldest entries until the new one fits", () => {
  const store = new ViewFileStore(50, 10);
  const first = store.put(bytes(4), "image/png");
  const second = store.put(bytes(4), "image/png");
  const third = store.put(bytes(5), "image/png");

  assert.equal(store.get(first), undefined);
  assert.ok(store.get(second));
  assert.ok(store.get(third));
});
