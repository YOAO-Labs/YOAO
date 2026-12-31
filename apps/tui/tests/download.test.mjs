import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm, readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { downloader } from "../src/runtime/download.ts";

const active = new AbortController().signal;
const expiresAt = "2099-01-01T00:00:00Z";

async function environment(t, body) {
  const dir = await mkdtemp(join(tmpdir(), "yoao-tui-"));
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.headers);
    if (req.url.startsWith("/redirect")) res.writeHead(302, { Location: "/result" });
    res.end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await rm(dir, { recursive: true, force: true });
  });
  const serverUrl = `http://127.0.0.1:${server.address().port}`;
  const run = async (cmd, args, options) => {
    await promisify(execFile)(cmd, args, options);
    return { code: 0 };
  };
  return {
    dir,
    requests,
    save: (file) =>
      downloader(dir, run)(
        serverUrl,
        { expiresAt, url: "/result?signature=private", ...file },
        active,
      ),
  };
}

test("large signed downloads are byte-exact, private and never use platform credentials or remote paths", async (t) => {
  const body = Buffer.alloc(8 * 1024 * 1024 + 99, 7);
  body.write("PK\x03\x04");
  body.write("final", body.length - 5);
  const { dir, requests, save } = await environment(t, body);
  const path = await save({ size: body.length, name: "../../escape" });
  assert.ok(path.startsWith(join(dir, "exports") + "/"));
  assert.ok(path.endsWith("/result.zip"));
  assert.equal((await stat(join(path, ".."))).mode & 0o077, 0);
  assert.deepEqual(await readFile(path), body);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].authorization, undefined);
});

test("expired or unsafe links never connect, failed and redirected downloads never publish partial files", async (t) => {
  const { dir, requests, save } = await environment(t, Buffer.from("PK\x03\x04"));
  for (const file of [
    { expiresAt: "2001-01-01" },
    { url: "file:///tmp/not-a-download" },
    { url: "http://other.example/secret" },
    { url: "https://user:pass@server.example" },
  ])
    await assert.rejects(save(file), /拒绝|有效期/);
  assert.equal(requests.length, 0);
  await assert.rejects(save({ url: "/redirect?signature=private" }), /未完成/);
  assert.equal(requests.length, 1);
  await assert.rejects(save({ size: 12 }), /未完成/);
  assert.deepEqual(await readdir(join(dir, "exports")), []);
});
