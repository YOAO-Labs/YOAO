import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { Client } from "../src/client.ts";
import { Profiles } from "../src/runtime/profiles.ts";
import { Session, passwordLogin, serverAddress, plain } from "../src/runtime/session.ts";

const actor = { id: "account", name: "A", role: "admin" };
const address = "https://one.example.com/root";
const credential = { method: "password", token: "old" };
const signal = new AbortController().signal;
const page = { items: [], has_more: false, next_cursor: null, total: 0 };

function preferences(secure) {
  const vault = new Map();
  let data;
  const profiles = () =>
    new Profiles(
      {
        getItem: async () => data,
        setItem: async (_, value) => {
          data = value;
        },
      },
      {
        available: async () => secure,
        read: async (id) => vault.get(id),
        remove: async (id) => vault.delete(id),
        write: async (id, value) => vault.set(id, value),
      },
    );
  return { profiles, vault, raw: () => data };
}

async function listen(t, route) {
  const server = createServer(async (req, res) => {
    const path = req.url.slice("/api/v1".length).split("?")[0];
    const [status, body, headers] = await route(path, req.headers.authorization, req.method);
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test("remote HTTP, embedded secrets, ambiguous addresses, and terminal escapes are rejected", () => {
  for (const input of [
    "http://remote.lan",
    "https://me:secret@a",
    "http://localhost.example.com",
    "https://a?token=x",
    "https://a/api/v1/",
    "file:///tmp/x",
    "http://127.0.0.1\\@evil.test",
  ])
    assert.throws(() => serverAddress(input));
  assert.equal(serverAddress("HTTPS://ONE.example.com:443/root/"), address);
  assert.equal(serverAddress("http://[::1]:8000/"), "http://[::1]:8000");
  assert.doesNotMatch(plain("\x1b]0;hello\x07\n\x9b1m"), /[\x00-\x1f\x9b]/);
});

test("environment credentials never mix with the last connection and saved credentials can't follow edits", async () => {
  const store = preferences(true);
  const profiles = store.profiles();
  await profiles.load();
  assert.equal(profiles.startup({}).url, "http://localhost:8000");
  const saved = await profiles.remember(address, "one", actor, "password", credential);
  assert.ok(!store.raw().includes(credential.token));
  const other = await profiles.remember("https://two.example", "two", actor, "key");
  const next = store.profiles();
  await next.load();
  assert.equal(next.startup({}).profile.id, other.id);
  assert.equal(await next.restore(other), null);
  assert.deepEqual(await next.restore(saved), credential);
  assert.equal(next.startup({ YOAO_API_KEY: "x" }).url, "");
  assert.deepEqual(next.startup({ YOAO_BASE_URL: address }), { kind: "manual", url: address });
  assert.deepEqual(next.startup({ YOAO_API_KEY: "x", YOAO_BASE_URL: address }), {
    kind: "environment",
    url: address,
    key: "x",
  });
  await assert.rejects(next.restore({ ...saved, url: other.url }), /不匹配/);
  await next.change(saved, "remove");
  assert.equal(store.vault.size, 0);
  assert.equal(next.items.length, 1);
});

test("captcha and redirects never retry login or send authorization to another endpoint", async (t) => {
  for (const status of [307, 308, 400]) {
    const requests = [];
    const url = await listen(t, (path) => {
      requests.push(path);
      return [status, { detail: "captcha_required" }, { location: "/api/v1/captured" }];
    });
    await assert.rejects(
      passwordLogin(url, "name@example.com", "secret", signal),
      status === 400 ? /人机验证/ : /重定向|无法连接/,
    );
    await assert.rejects(new Session(url, { method: "key", token: "test" }).verify(signal));
    assert.deepEqual(requests, ["/auth/login", "/auth/me"]);
  }
});

test("parallel expired JWT reads renew once, validate identity and replay only against the same server", async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  let renewals = 0,
    reads = 0;
  const url = await listen(t, async (path, auth) => {
    if (path === "/auth/me") return [200, actor];
    if (path === "/auth/refresh") {
      renewals++;
      await promise;
      return [200, { access_token: "new" }];
    }
    if (auth === "Bearer old") {
      if (++reads === 2) resolve();
      return [401, {}];
    }
    return [200, { auth }];
  });
  const session = new Session(url, credential);
  await session.verify(signal);
  const read = session.reader(signal);
  const results = await Promise.all([read("/projects/query"), read("/projects/query")]);
  assert.deepEqual(results, [{ auth: "Bearer new" }, { auth: "Bearer new" }]);
  assert.equal(renewals, 1);
});

test("renewal cannot replay governance reads after a role or edition change", async (t) => {
  const admin = { ...actor, role: "super_admin", edition: "team" };
  for (const changed of [{ role: "project_admin" }, { edition: "personal" }]) {
    let reads = 0;
    const url = await listen(t, (path, auth) => {
      if (path === "/auth/me")
        return [200, auth === "Bearer old" ? admin : { ...admin, ...changed }];
      if (path === "/auth/refresh") return [200, { access_token: "new" }];
      reads++;
      return [401, {}];
    });
    const session = new Session(url, credential);
    await session.verify(signal);
    await assert.rejects(session.reader(signal)("/audit-logs"), { status: 401 });
    assert.equal(reads, 1);
    session.close();
  }
});

test("disconnect during renewal cannot rewrite a user's stored credential", async (t) => {
  const started = Promise.withResolvers(),
    finish = Promise.withResolvers();
  const url = await listen(t, async (path) => {
    if (path === "/auth/refresh") {
      started.resolve();
      await finish.promise;
      return [200, { access_token: "other" }];
    }
    return [401, {}];
  });
  const session = new Session(url, credential);
  const saves = [];
  session.onRenew = async (value) => saves.push(value);
  const read = session.verify(signal);
  await started.promise;
  session.close();
  finish.resolve();
  await assert.rejects(read, { name: "AbortError" });
  assert.deepEqual(saves, []);
});

test("invalid key, disabled keep-login and rejected refresh don't fall back to plaintext or another session", async (t) => {
  const paths = [];
  const url = await listen(t, (path) => {
    paths.push(path);
    return [401, { detail: "sensitive" }];
  });
  const store = preferences(false);
  const client = new Client(store.profiles(), () => {});
  await client.start({ YOAO_BASE_URL: url, YOAO_API_KEY: "invalid" });
  assert.equal(client.connected, false);
  assert.equal(client.panel, "secret");
  assert.equal(client.url, url);
  assert.doesNotMatch(client.error, /sensitive|invalid/);
  client.key("f3");
  client.key("f4");
  assert.equal(client.persist, false);
  assert.deepEqual(paths, ["/auth/me"]);
  await assert.rejects(new Session(url, credential).verify(signal), { status: 401 });
  assert.deepEqual(paths, ["/auth/me", "/auth/me", "/auth/refresh"]);
  assert.equal(store.raw(), undefined);
});

test("restoring an existing account and logging out forgets its session, not the address", async (t) => {
  const paths = [];
  const url = await listen(t, (path) => {
    paths.push(path);
    if (path === "/auth/me") return [200, actor];
    if (path === "/auth/logout") return [204];
    return [200, page];
  });
  const store = preferences(true);
  await store.profiles().remember(url, "server", actor, "password", credential);
  const app = new Client(store.profiles(), () => {});
  await app.start({});
  assert.equal(app.screen.kind, "projects");
  await app.key("l");
  assert.equal(app.connected, false);
  assert.equal(store.vault.size, 0);
  const reopened = new Client(store.profiles(), () => {});
  await reopened.start({});
  assert.equal(reopened.url, url);
  assert.equal(reopened.panel, "address");
  assert.deepEqual(paths, ["/auth/me", "/projects/query", "/auth/logout"]);
});

test("opening the server list keeps the current session, switching same-name accounts isolates keys", async (t) => {
  const seen = [];
  const server = (id) =>
    listen(t, (path, authorization) => {
      seen.push([id, authorization]);
      return [200, path === "/auth/me" ? { ...actor, id } : page];
    });
  const first = await server("first");
  const second = await server("second");
  const store = preferences(true);
  const profiles = store.profiles();
  for (const [url, id] of [
    [first, "first"],
    [second, "second"],
  ]) {
    await profiles.remember(url, id, { ...actor, id }, "key", { method: "key", token: id });
  }
  const app = new Client(store.profiles(), () => {});
  await app.start({});
  app.key("c");
  assert.equal(app.chosen.id, app.currentId);
  app.key("escape");
  assert.equal(app.actor.id, "second");
  app.key("c");
  app.key("down");
  await app.key("enter");
  assert.equal(app.actor.id, "first");
  assert.deepEqual(seen, [
    ["second", "Bearer second"],
    ["second", "Bearer second"],
    ["first", "Bearer first"],
    ["first", "Bearer first"],
  ]);
  app.key("c");
  app.key("up");
  app.key("d");
  await app.key("y");
  assert.equal(app.connected, false);
  assert.equal(store.vault.size, 1);
  assert.equal(app.chosen.url, second);
});

test("an invalid cursor leaves the current page intact and the first-page command drops its anchor", async (t) => {
  const item = {
    id: "project",
    name: "Project",
    type_key: "image",
    data_type: "image",
    status: "in_progress",
    total_tasks: 5,
    completed_tasks: 1,
    review_tasks: 0,
    in_progress_tasks: 0,
    ai_completed_tasks: 0,
  };
  let response = 0;
  const server = await listen(t, (path) => {
    if (path === "/auth/me") return [200, actor];
    if (++response === 3) return [422, { detail: "Invalid pagination cursor" }];
    return [
      200,
      {
        items: [{ ...item, id: `id-${response}` }],
        has_more: true,
        next_cursor: `cursor-${response}`,
        total: 100,
      },
    ];
  });
  const client = new Client(preferences(false).profiles(), () => {});
  await client.start({ YOAO_BASE_URL: server, YOAO_API_KEY: "read" });
  await client.key("right");
  await client.key("right");
  assert.match(client.error, /游标已失效/);
  assert.equal(client.screen.items[0].id, "id-2");
  assert.equal(client.screen.cursor, "cursor-1");
  await client.key("0");
  assert.equal(client.screen.items[0].id, "id-4");
  assert.equal(client.screen.cursor, null);
  assert.equal(client.screen.history.length, 0);
});

test("cancelling a pending page and switching servers discards responses from the old identity", async (t) => {
  const started = Promise.withResolvers(),
    finish = Promise.withResolvers();
  const old = await listen(t, async (path) => {
    if (path === "/auth/me") return [200, actor];
    started.resolve();
    await finish.promise;
    return [200, { ...page, total: 150 }];
  });
  const next = await listen(t, (path) => [200, path === "/auth/me" ? { ...actor, id: "B" } : page]);
  const app = new Client(preferences(false).profiles(), () => {});
  const pending = app.start({ YOAO_BASE_URL: old, YOAO_API_KEY: "first" });
  await started.promise;
  app.key("escape");
  app.key("c");
  app.key("a");
  app.key("f2");
  app.submit(next);
  await app.submit("second");
  finish.resolve();
  await pending;
  assert.equal(app.actor.id, "B");
  assert.equal(app.screen.total, 0);
});
