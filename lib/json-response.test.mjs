import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { jsonResponse } = await jiti.import("./json-response.ts");

for (const accepted of ["", "identity", "gzip", "br, gzip, deflate", "gzip;q=0, br", "gzip;q=invalid, *;q=1"]) {
  test(`large JSON stays unencoded before Next sends it (${accepted || "no Accept-Encoding"})`, async () => {
    const data = { value: "大 JSON payload 🧪 ".repeat(200) };
    const response = jsonResponse(new Request("http://localhost/test", {
      headers: accepted ? { "Accept-Encoding": accepted } : {},
    }), data);
    assert.equal(response.headers.get("Content-Encoding"), null);
    assert.equal(response.headers.get("Content-Length"), null);
    assert.equal(response.headers.get("Content-Type"), "application/json; charset=utf-8");
    assert.deepEqual(await response.json(), data);
  });
}

test("preserves response status and caller-owned cache, Vary and cookie headers", async () => {
  const init = {
    status: 202,
    headers: {
      "Cache-Control": "private, no-store",
      Vary: "Origin",
      "Set-Cookie": "fixture=one; HttpOnly; SameSite=Lax",
      "Content-Encoding": "gzip",
      "Content-Length": "1",
      "Transfer-Encoding": "chunked",
    },
  };
  const response = jsonResponse(new Request("http://localhost/test"), { ok: true }, init);
  assert.equal(response.status, 202);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.equal(response.headers.get("Vary"), "Origin");
  assert.match(response.headers.get("Set-Cookie"), /HttpOnly/);
  for (const name of ["Content-Encoding", "Content-Length", "Transfer-Encoding"]) {
    assert.equal(response.headers.get(name), null, `${name} belongs to the transport, not the JSON helper`);
  }
  assert.equal(init.headers["Content-Encoding"], "gzip", "the caller's headers were not mutated");
  assert.deepEqual(await response.json(), { ok: true });
});

test("small JSON retains the same payload", async () => {
  const response = jsonResponse(new Request("http://localhost/test"), { ok: true });
  assert.deepEqual(await response.json(), { ok: true });
});
