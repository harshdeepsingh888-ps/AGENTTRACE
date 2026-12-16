import assert from "node:assert/strict";
import test from "node:test";

import { serverUrl, viewerUrl } from "../src/base-url";

test("the API is called at 127.0.0.1, and the viewer opened at localhost", () => {
  assert.equal(serverUrl({}), "http://127.0.0.1:4000");
  assert.equal(viewerUrl({}), "http://localhost:4000");
  assert.equal(viewerUrl({ REINCARN8_BASE_URL: "http://127.0.0.1:4100/" }), "http://localhost:4100");
});

test("another server's address is used as it is", () => {
  const env = { REINCARN8_BASE_URL: " https://traces.example.com/ " };
  assert.equal(serverUrl(env), "https://traces.example.com");
  assert.equal(viewerUrl(env), "https://traces.example.com");
  for (const url of ["http://127.0.0.10:4000", "http://127.0.0.1.nip.io", "https://traces.example.com/at"]) {
    assert.equal(viewerUrl({ REINCARN8_BASE_URL: url }), url);
  }
});
