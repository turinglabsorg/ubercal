import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../src/server.js";
import { keyFrom } from "../src/secrets.js";

test("awadmin OIDC form_post and error callbacks forward cleanly to admin.alienwatch.buzz", async () => {
  const srv = createServer(
    { db: {}, key: keyFrom("test-session-key"), log: () => {} },
    { publicUrl: "https://ubercal.fluxkit.dev", googleClientId: "cid", googleClientSecret: "csec", secureCookies: true },
  );
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const state = "awadmin.abc123def456ghi789jkl012";
    const post = await fetch(base + "/auth/google/callback", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ state, id_token: "hdr.payload.sig" }).toString(),
      redirect: "manual",
    });
    assert.equal(post.status, 200);
    assert.equal(post.headers.get("set-cookie"), null);
    assert.match(post.headers.get("content-security-policy") || "", /form-action https:\/\/admin\.alienwatch\.buzz/);
    const html = await post.text();
    assert.match(html, /action="https:\/\/admin\.alienwatch\.buzz\/auth\/google\/callback"/);
    assert.match(html, /name="state" value="awadmin\.abc123def456ghi789jkl012"/);
    assert.match(html, /name="id_token" value="hdr\.payload\.sig"/);

    // POST error forwarding
    const postErr = await fetch(base + "/auth/google/callback", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ state, error: "access_denied" }).toString(),
      redirect: "manual",
    });
    assert.equal(postErr.status, 200);
    assert.match(await postErr.text(), /name="error" value="access_denied"/);

    // Reject unknown / invalid state
    const bad = await fetch(base + "/auth/google/callback", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ state: "evil.12345678901234567890", id_token: "x" }).toString(),
      redirect: "manual",
    });
    assert.equal(bad.status, 400);

    // GET error callback forwards to admin.alienwatch.buzz callback
    const getErr = await fetch(`${base}/auth/google/callback?${new URLSearchParams({ state, error: "access_denied" })}`, { redirect: "manual" });
    assert.equal(getErr.status, 302);
    const loc = new URL(getErr.headers.get("location"));
    assert.equal(loc.origin, "https://admin.alienwatch.buzz");
    assert.equal(loc.pathname, "/auth/google/callback");
    assert.equal(loc.searchParams.get("state"), state);
    assert.equal(loc.searchParams.get("error"), "access_denied");
  } finally {
    await new Promise((r) => srv.close(r));
  }
});
