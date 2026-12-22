/**
 * End-to-end checks for access control and limits on /api/v1/research,
 * including edits to tags and titles.
 * Runs the production build against a fake Anthropic API, so it costs nothing:
 *
 *   npm run build && npm run test:research
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { DatabaseSync } from "node:sqlite";

const CODE = "test-access-code-123456";
const SECRET = "s".repeat(64);
const ORIGIN = "https://app.example";
const dir = mkdtempSync(path.join(tmpdir(), "research-test-"));
const servers = new Set();

// --- Fake Anthropic API and IMPACT-MH backend ---------------------------------

const llm = { calls: 0, disconnects: 0, bodies: [] };
const NAMES = Array.from({ length: 12 }, (_, i) => `zzz_none${i}`);
const MANY = {
  suggestions: [...NAMES, ...NAMES].map((shortName) => ({ shortName, title: "t", relevanceReason: "r", confidence: "high" })),
  reasoning: "ok",
};
// One real candidate, with an invented structure, among picks that are not on the list
const pick = (id, fit = "exact") => ({ id, structure: "invented01", fit, reason: "r" });
const matches = [pick(9999), pick(-1), pick("1"), pick(1, "great"), pick(1), pick(1)];
const PICKS = { matches, version: "none", rows: [{ row: 7, matches }, { row: 99, matches }] };
const edits = []; // changes that reached the fake backend
const BACKEND_TAGS = {
  "tag-1": { tag: { name: "Mood", tagType: "Category" }, dataStructures: [{ shortName: "phq01" }] },
  "tag-2": { tag: { name: "REMOVED_CATEGORY:phq01:Old: name", tagType: "Removed Category" }, dataStructures: null },
};
const USAGE = { input_tokens: 100, output_tokens: 20 };

const stub = http.createServer(async (req, res) => {
  const json = (status, data, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(data));
  };
  if (req.url === "/api/v1/data-structures") {
    return json(200, { dataStructures: {
      ...Object.fromEntries(NAMES.map((n) => [n, { shortName: n, title: n }])),
      zzz_people01: { shortName: "zzz_people01", title: "People", dataElements: [{ name: "zzz_shoe_size", description: "Shoe size zzzpick" }] },
    } });
  }
  if (req.url === "/api/v1/tags") return json(200, []);

  let raw = "";
  for await (const chunk of req) raw += chunk;
  if (req.method === "GET" && req.url === "/backend/v1/data-structures") {
    return json(200, { dataStructures: {
      phq01: { shortName: "phq01", title: "Old title", id: 12, dataStructureId: "uuid-12" },
      gad01: { shortName: "gad01", title: "Anxiety", id: 13, dataStructureId: "uuid-13" },
    } });
  }
  if (req.method === "GET" && req.url.startsWith("/backend/v1/tags/")) {
    const found = BACKEND_TAGS[req.url.split("/")[4]];
    return found ? json(200, found) : json(404, { error: "not found" });
  }
  if (req.url.startsWith("/backend/v1/")) {
    edits.push({ method: req.method, path: req.url, body: raw && JSON.parse(raw), cookie: req.headers.cookie });
    if (raw.includes("CASE_CONFLICT")) return json(409, { error: "Tag already exists" });
    if (raw.includes("CASE_BACKEND_401")) return json(401, { error: "nope" });
    if (raw.includes("CASE_CRASH")) return req.socket.destroy();
    if (req.method === "DELETE") return res.writeHead(204).end();
    return json(200, { id: "tag-1", name: "ok" });
  }
  const body = JSON.parse(raw);
  llm.calls++;
  llm.bodies.push(body);
  let finished = false;
  res.on("close", () => { if (!finished) llm.disconnects++; });
  const done = (fn) => { finished = true; fn(); };

  if (raw.includes("CASE_SPEND_LIMIT")) {
    const message = "You have reached your specified workspace API usage limits.";
    return done(() => json(400, { type: "error", error: { type: "invalid_request_error", message } }));
  }
  if (raw.includes("CASE_BUSY_ONCE") && !llm.wasBusy) {
    llm.wasBusy = true;
    return done(() => json(529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }));
  }
  if (raw.includes("CASE_SLOW")) await new Promise((r) => setTimeout(r, 1500));

  if (body.stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (e) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    send({ type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], model: body.model, stop_reason: null, stop_sequence: null, usage: { ...USAGE, output_tokens: 1 } } });
    send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello " } });
    if (raw.includes("CASE_HANG")) return;
    if (raw.includes("CASE_CUT_OFF")) return done(() => res.end());
    send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "world" } });
    send({ type: "content_block_stop", index: 0 });
    send({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } });
    send({ type: "message_stop" });
    return done(() => res.end());
  }
  const content = body.tools
    ? [{ type: "tool_use", id: "t", name: body.tools[0].name, input: raw.includes("CASE_MANY") ? MANY : { suggestions: [], reasoning: "ok" } }]
    : [{ type: "text", text: raw.includes("CASE_NOT_JSON") ? "{" : raw.includes("zzzpick") ? JSON.stringify(PICKS) : "{}" }];
  done(() => json(200, { id: "m", type: "message", role: "assistant", model: body.model, content, stop_reason: "end_turn", stop_sequence: null, usage: USAGE }));
});

// --- Helpers --------------------------------------------------------------------

let stubUrl;
// Set TEST_PORT to run parts of this file side by side (with --test-name-pattern)
let nextPort = Number(process.env.TEST_PORT) || 4310 + Math.floor(Math.random() * 500);

async function start(env = {}, dbName = `${nextPort}.db`) {
  const port = nextPort++;
  const db = path.join(dir, dbName);
  let output = "";
  const child = spawn("node_modules/.bin/next", ["start", "-p", String(port), "-H", "127.0.0.1"], {
    env: {
      ...process.env,
      ANTHROPIC_API_KEY: "test-key",
      ANTHROPIC_BASE_URL: stubUrl,
      NEXT_PUBLIC_APP_URL: stubUrl,
      BACKEND_API_URL: `${stubUrl}/backend/v1`,
      RESEARCH_ACCESS_CODE: CODE,
      RESEARCH_SESSION_SECRET: SECRET,
      RESEARCH_USAGE_DB_PATH: db,
      APP_ORIGIN: ORIGIN,
      ...env,
    },
  });
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const base = `http://127.0.0.1:${port}/api/v1/research`;
  const server = {
    db,
    output: () => output,
    call: (route, { method = "POST", body, cookie, ip = "203.0.113.1", headers = {}, raw, signal } = {}) =>
      fetch(`${base}/${route}`, {
        method,
        signal,
        headers: {
          "content-type": "application/json",
          "x-real-ip": ip,
          ...(cookie && { cookie }),
          ...headers,
        },
        ...(method !== "GET" && method !== "OPTIONS" && { body: raw ?? JSON.stringify(body ?? {}) }),
      }),
    login: async (ip) => {
      const res = await server.call("session", { body: { code: CODE }, ip });
      assert.equal(res.status, 200);
      return res.headers.get("set-cookie").split(";")[0];
    },
    stop: async () => {
      servers.delete(server);
      if (child.exitCode !== null) return;
      const exited = new Promise((r) => child.once("exit", r));
      child.kill();
      await exited;
    },
  };
  servers.add(server);
  for (let i = 0; i < 100; i++) {
    try {
      await server.call("session", { method: "GET" });
      return server;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  throw new Error(`server did not start:\n${output}`);
}

const ask = (question = "Which instruments measure sleep?", extra = {}) => ({ question, ...extra });
const budgetTotal = (db) =>
  new DatabaseSync(db, { readOnly: true }).prepare("SELECT units FROM budget WHERE key = 'global'").get()?.units ?? 0;
const relaxed = { RESEARCH_RATE_HEAVY_PER_MIN_SESSION: "1000", RESEARCH_RATE_HEAVY_PER_MIN_IP: "1000" };
const LLM_ROUTES = ["analyze", "suggest", "harmonize", "element-harmonize", "rosetta", "rosetta/omap", "rosetta/rdoc", "rosetta/plan", "rosetta/match", "mock"];

before(async () => {
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  stubUrl = `http://127.0.0.1:${stub.address().port}`;
});

after(async () => {
  await Promise.all([...servers].map((s) => s.stop()));
  stub.closeAllConnections();
  stub.close();
  rmSync(dir, { recursive: true, force: true });
});

// --- Tests ----------------------------------------------------------------------

test("every AI route needs a valid session", async () => {
  const s = await start();
  const before = llm.calls;
  for (const route of LLM_ROUTES) {
    const res = await s.call(route, { body: ask() });
    assert.equal(res.status, 401, route);
    assert.equal((await res.json()).code, "auth_required");
  }
  const cookie = await s.login();
  const [name, token] = cookie.split("=");
  const [payload, signature] = token.split(".");
  const forge = (changes, key = SECRET) => {
    const session = { ...JSON.parse(Buffer.from(payload, "base64url")), ...changes };
    const p = Buffer.from(JSON.stringify(session)).toString("base64url");
    return `${name}=${p}.${createHmac("sha256", key).update(p).digest("base64url")}`;
  };
  const altered = Buffer.from(JSON.stringify({ sid: "x", exp: 9e9 })).toString("base64url");
  const bad = {
    altered: `${name}=${altered}.${signature}`,
    wrongKey: forge({}, "wrong"),
    expired: forge({ exp: 1 }),
    oldCode: forge({ codeHash: "old" }),
    garbage: `${name}=a.b.c`,
  };
  for (const [label, value] of Object.entries(bad)) {
    assert.equal((await s.call("suggest", { body: ask(), cookie: value })).status, 401, label);
  }
  assert.equal(llm.calls, before, "no LLM call without a session");
  assert.equal((await s.call("suggest", { body: ask(), cookie })).status, 200);
  await s.stop();
});

test("session cookie flags, status and sign-out", async () => {
  const s = await start();
  const res = await s.call("session", { body: { code: CODE } });
  const header = res.headers.get("set-cookie");
  for (const flag of [/HttpOnly/i, /Secure/i, /SameSite=strict/i, /Path=\/api\/v1\/research/i]) assert.match(header, flag);
  assert.ok(!Buffer.from(header.split("=")[1].split(".")[0], "base64url").toString().includes(CODE));
  const cookie = header.split(";")[0];
  assert.equal((await (await s.call("session", { method: "GET", cookie })).json()).authenticated, true);
  assert.equal((await (await s.call("session", { method: "GET" })).json()).authenticated, false);
  assert.match((await s.call("session", { method: "DELETE", cookie })).headers.get("set-cookie"), /Max-Age=0/i);
  assert.equal(statSync(s.db).mode & 0o077, 0, "usage database is private");
  await s.stop();
});

test("no CORS access and foreign origins are rejected", async () => {
  const s = await start();
  const cookie = await s.login();
  for (const route of [...LLM_ROUTES, "session", "pubmed", "nda-structures"]) {
    const res = await s.call(route, { method: "OPTIONS", headers: { origin: "https://evil.example" } });
    assert.equal(res.headers.get("access-control-allow-origin"), null, route);
  }
  const evil = await s.call("suggest", { body: ask(), cookie, headers: { origin: "https://evil.example" } });
  assert.equal(evil.status, 403);
  assert.equal((await s.call("suggest", { body: ask(), cookie, headers: { origin: ORIGIN } })).status, 200);
  await s.stop();
});

test("bad input returns 400 or 413 and never reaches the LLM", async () => {
  const s = await start({ ...relaxed, RESEARCH_ENABLED_ROUTES: LLM_ROUTES.join(","), RESEARCH_RATE_ROSETTA_PER_MIN_SESSION: "1000" });
  const cookie = await s.login();
  const before = llm.calls;
  const history = (h) => ask("q", { conversationHistory: h });
  const cases = [
    ["suggest", history([{ role: "system", content: "x" }])],
    ["suggest", history([{ role: "user", content: [{ type: "text", text: "x" }] }])],
    ["suggest", history("x")],
    ["suggest", history([null])],
    ["suggest", ask(42)],
    ["suggest", ask("  ")],
    ["suggest", ask("x".repeat(2001))],
    ["suggest", ask("q", { databaseStructures: "x" })],
    ["analyze", history([{ role: "system", content: "x" }])],
    ["analyze", ask("q", { selectedStructures: [{ shortName: "../../x" }] })],
    ["analyze", ask("q", { mockDatasets: [{}] })],
    ["harmonize", ask("q", { structures: [{ shortName: "a" }] })],
    ["element-harmonize", ask("q", { suggestions: [{ shortName: "a" }, { shortName: "A" }] })],
    ["element-harmonize", ask("q", { suggestions: [{ shortName: "a?b" }, { shortName: "c" }] })],
    ["mock", { selectedStructures: ["../../x"] }],
    ["mock", { selectedStructures: Array(9).fill("a") }],
    ["rosetta", { description: 5 }],
    ["rosetta", { description: "x".repeat(1001) }],
    ["rosetta", { description: "x", exclude: "x" }],
    ["rosetta/plan", {}],
    ["rosetta/plan", { rows: Array.from({ length: 101 }, () => ({ description: "x" })) }],
    ["rosetta/plan", { rows: [{ description: "x", row: 1 }, { description: "y", row: 1 }] }],
    ["rosetta/match", { rows: Array.from({ length: 11 }, () => ({ description: "x" })) }],
    ["rosetta/match", { rows: [{ description: "x".repeat(1001) }] }],
    ["rosetta/match", { rows: [{ description: "x" }], structures: ["../x"] }],
    ["rosetta/omap", { description: "x", exclude: ["1"] }],
    ["rosetta/rdoc", { description: "x", exclude: [1] }],
  ];
  for (const [route, body] of cases) {
    const res = await s.call(route, { body, cookie });
    assert.equal(res.status, 400, `${route} ${JSON.stringify(body).slice(0, 80)}`);
    assert.equal((await res.json()).code, "invalid_request");
  }
  for (const raw of ["{", "null", "[]", '"x"', ""]) {
    assert.equal((await s.call("suggest", { raw, cookie })).status, 400, raw);
  }
  assert.equal((await s.call("suggest", { raw: "x".repeat(70_000), cookie })).status, 413);
  assert.equal(llm.calls, before);
  await s.stop();
});

test("long history is trimmed to recent turns starting with the user", async () => {
  const s = await start();
  const cookie = await s.login();
  const turns = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i}` }));
  assert.equal((await s.call("suggest", { body: ask("latest", { conversationHistory: turns }), cookie })).status, 200);
  const { messages } = llm.bodies.findLast((b) => b.messages.at(-1).content === "latest");
  assert.equal(messages.length, 13);
  assert.equal(messages[0].role, "user");
  assert.equal(messages.at(-2).content, "turn 29");
  await s.stop();
});

test("rosetta only returns elements and structures that exist", async () => {
  const s = await start();
  const cookie = await s.login();
  const check = (results) => {
    assert.equal(results.length, 1);
    assert.ok(results[0].name);
    assert.equal(results[0].fit, "exact");
    assert.ok(!results[0].dataStructures.includes("invented01"));
  };
  const single = await s.call("rosetta", { body: { description: "zzzpick" }, cookie });
  assert.equal(single.status, 200);
  check((await single.json()).results);

  const match = await s.call("rosetta/match", { body: { structures: ["zzz_people01"], rows: [{ row: 7, description: "zzzpick" }] }, cookie });
  assert.equal(match.status, 200);
  const { rows } = await match.json();
  assert.deepEqual(rows.map((r) => r.row), [7]);
  check(rows[0].results);
  assert.equal(rows[0].results[0].name, "zzz_shoe_size");

  // Every row is planned exactly once even when the model leaves them all out
  const plan = await s.call("rosetta/plan", { body: { rows: Array.from({ length: 23 }, (_, i) => ({ description: `v${i}` })) }, cookie });
  const { batches } = await plan.json();
  assert.deepEqual(batches.map((b) => b.rows.length), [10, 10, 3]);
  assert.deepEqual(batches.flatMap((b) => b.rows.map((r) => r.row)), Array.from({ length: 23 }, (_, i) => i));

  // An unreadable plan is an error, not a plan without groups
  const unread = await s.call("rosetta/plan", { body: { rows: [{ description: "CASE_NOT_JSON" }] }, cookie });
  assert.equal(unread.status, 503);

  // A structure the user typed must exist; a guessed one need not
  const calls = llm.calls;
  const missing = { structures: ["zzz_missing01"], rows: [{ row: 7, description: "zzzpick" }] };
  assert.equal((await s.call("rosetta/match", { body: { ...missing, structureRequired: true }, cookie })).status, 400);
  assert.equal(llm.calls, calls);
  assert.equal((await s.call("rosetta/match", { body: missing, cookie })).status, 200);
  await s.stop();
});

test("disabled routes return 404 by default", async () => {
  const s = await start();
  const cookie = await s.login();
  for (const route of ["analyze", "harmonize", "mock"]) {
    assert.equal((await s.call(route, { body: ask(), cookie })).status, 404, route);
  }
  await s.stop();
});

test("rate limits apply per session and per IP", async () => {
  const s = await start({ RESEARCH_RATE_HEAVY_PER_MIN_IP: "8" });
  const first = await s.login();
  for (let i = 0; i < 6; i++) assert.equal((await s.call("suggest", { body: ask(), cookie: first })).status, 200);
  const seventh = await s.call("suggest", { body: ask(), cookie: first });
  assert.equal(seventh.status, 429);
  assert.ok(Number(seventh.headers.get("retry-after")) > 0);
  // A new session gets around the session limit but not the IP limit, whatever X-Forwarded-For says
  const second = await s.login();
  const statuses = [];
  for (let i = 0; i < 3; i++) {
    statuses.push((await s.call("suggest", { body: ask(), cookie: second, headers: { "x-forwarded-for": `198.51.100.${i}` } })).status);
  }
  assert.deepEqual(statuses, [200, 200, 429]);
  const other = await s.login("203.0.113.99");
  assert.equal((await s.call("suggest", { body: ask(), cookie: other, ip: "203.0.113.99" })).status, 200);
  await s.stop();
});

test("wrong access codes are limited, even in parallel", async () => {
  const s = await start();
  const guess = () => s.call("session", { body: { code: "wrong-code" } });
  const statuses = (await Promise.all(Array.from({ length: 12 }, guess))).map((r) => r.status);
  assert.equal(statuses.filter((x) => x === 401).length, 5);
  assert.equal(statuses.filter((x) => x === 429).length, 7);
  assert.equal((await s.call("session", { body: { code: CODE } })).status, 429, "locked out for now");
  await s.login("203.0.113.50");
  await s.stop();
});

test("the daily budget holds under load, across processes and after a restart", async () => {
  const env = {
    ...relaxed,
    RESEARCH_DAILY_TOKEN_UNITS_GLOBAL: "40000",
    RESEARCH_CONCURRENCY_SESSION: "50",
    RESEARCH_CONCURRENCY_IP: "50",
    RESEARCH_CONCURRENCY_GLOBAL: "50",
  };
  const [a, b] = [await start(env, "shared.db"), await start(env, "shared.db")];
  const cookie = await a.login();
  const before = llm.calls;
  const responses = await Promise.all(
    Array.from({ length: 16 }, (_, i) => (i % 2 ? a : b).call("suggest", { body: ask("CASE_SLOW"), cookie }))
  );
  const ok = responses.filter((r) => r.status === 200).length;
  assert.ok(ok >= 1 && ok < 16, `${ok} succeeded`);
  assert.equal(responses.filter((r) => r.status === 429).length, 16 - ok);
  assert.equal(llm.calls - before, ok, "refused requests never reach the LLM");
  assert.equal(budgetTotal(a.db), ok * 200, "settled to real usage: 100 input + 5 x 20 output");
  await a.stop();
  await b.stop();

  const db = new DatabaseSync(path.join(dir, "shared.db"));
  db.exec("UPDATE budget SET units = 40000 WHERE key = 'global'");
  db.close();
  const restarted = await start(env, "shared.db");
  const res = await restarted.call("suggest", { body: ask(), cookie });
  assert.equal(res.status, 429);
  assert.equal((await res.json()).code, "budget_exhausted");
  await restarted.stop();
});

test("rdoc and element-harmonize give back unused budget", async () => {
  const s = await start(relaxed);
  const cookie = await s.login();
  assert.equal((await s.call("rosetta/rdoc", { body: { description: "working memory" }, cookie })).status, 200);
  assert.equal(budgetTotal(s.db), 200);
  const res = await s.call("element-harmonize", {
    body: ask("q", { suggestions: [{ shortName: "zzz_none1" }, { shortName: "zzz_none2" }] }),
    cookie,
  });
  assert.equal(res.status, 200);
  const events = (await res.text()).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(events.at(-1).type, "result");
  assert.equal(budgetTotal(s.db), 200);
  await s.stop();
});

test("analyze streams, reports provider errors, and stops on disconnect", async () => {
  const s = await start({ ...relaxed, RESEARCH_ENABLED_ROUTES: "analyze", RESEARCH_CONCURRENCY_SESSION: "1" });
  const cookie = await s.login();
  const ok = await s.call("analyze", { body: ask(), cookie });
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "hello world");
  assert.equal(budgetTotal(s.db), 200);

  const limited = await s.call("analyze", { body: ask("CASE_SPEND_LIMIT"), cookie });
  assert.equal(limited.status, 503);
  assert.equal((await limited.json()).code, "provider_unavailable");
  assert.equal(budgetTotal(s.db), 200, "a rejected call is not charged");

  const disconnects = llm.disconnects;
  const abort = new AbortController();
  const hanging = await s.call("analyze", { body: ask("CASE_HANG"), cookie, signal: abort.signal });
  await hanging.body.getReader().read();
  assert.equal((await s.call("analyze", { body: ask(), cookie })).status, 429, "one at a time per session");
  abort.abort();
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(llm.disconnects, disconnects + 1, "the LLM request was cancelled");
  assert.ok(budgetTotal(s.db) > 10_000, "the full reservation is kept");
  assert.equal((await s.call("analyze", { body: ask(), cookie })).status, 200, "the slot was released");
  await s.stop();
});

test("a stream cut off early is an error, not a complete answer", async () => {
  const s = await start({ ...relaxed, RESEARCH_ENABLED_ROUTES: "analyze" });
  const cookie = await s.login();
  const res = await s.call("analyze", { body: ask("CASE_CUT_OFF"), cookie });
  await assert.rejects(res.text());
  await s.stop();
});

test("suggestions are capped, and a busy provider is retried with its own reservation", async () => {
  const s = await start(relaxed);
  const cookie = await s.login();
  const many = await (await s.call("suggest", { body: ask("CASE_MANY"), cookie })).json();
  assert.equal(many.suggestions.length, 6);
  assert.equal(new Set(many.suggestions.map((x) => x.shortName)).size, 6);
  const settled = budgetTotal(s.db);
  assert.equal((await s.call("suggest", { body: ask("CASE_BUSY_ONCE"), cookie })).status, 200);
  assert.ok(budgetTotal(s.db) - settled > 10_000, "the failed attempt keeps its reservation");
  await s.stop();
});

const EDITS = [
  ["POST", "tags", { name: "a", tagType: "Category" }],
  ["POST", "tags/assign", { tagId: "1", DataStructureID: "2" }],
  ["POST", "tags/remove", { tagId: "1", DataStructureID: "2" }],
  ["PUT", "tags/tag-1", { name: "b" }],
  ["DELETE", "tags/tag-1", undefined],
  ["PUT", "data-structures/12/title", { title: "t" }],
];

test("edits need a session from this site, and are passed on unchanged", async () => {
  const s = await start();
  const cookie = await s.login();
  edits.length = 0;
  for (const [method, path, body] of EDITS) {
    const res = await s.call(`edits/${path}`, { method, body });
    assert.equal(res.status, 401, `${method} ${path}`);
    assert.equal((await res.json()).code, "auth_required");
    const evil = await s.call(`edits/${path}`, { method, body, cookie, headers: { origin: "https://evil.example" } });
    assert.equal(evil.status, 403, `${method} ${path}`);
  }
  assert.equal(edits.length, 0, "nothing reached the backend");
  for (const [method, path, body] of EDITS) {
    const res = await s.call(`edits/${path}`, { method, body, cookie, headers: { origin: ORIGIN } });
    assert.equal(res.status, 200, `${method} ${path}`);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    const sent = edits.at(-1);
    assert.deepEqual([sent.method, sent.path, sent.body || undefined], [method, `/backend/v1/${path}`, body]);
    assert.equal(sent.cookie, undefined, "the session cookie is not forwarded");
  }
  assert.equal(s.output().match(/"event":"shared_edit"/g).length, EDITS.length, "each edit is logged");
  await s.stop();
});

test("only known edits are passed on, and backend errors are reported", async () => {
  const s = await start();
  const cookie = await s.login();
  edits.length = 0;
  for (const [method, path] of [
    ["POST", "audit"],
    ["POST", "data-structures"],
    ["PUT", "data-structures/12"],
    ["DELETE", "data-structures/12"],
    ["DELETE", "tags"],
    ["DELETE", "tags/a%2Fb"],
    ["DELETE", "tags/..%2Fdata-structures"],
    ["PUT", "tags/a%3Fb"],
    ["PUT", "tags/a%0Ab"],
  ]) {
    assert.equal((await s.call(`edits/${path}`, { method, cookie })).status, 404, `${method} ${path}`);
  }
  assert.equal((await s.call("edits/tags", { raw: "[]", cookie })).status, 400);
  assert.equal((await s.call("edits/tags", { raw: "x".repeat(9000), cookie })).status, 413);
  assert.equal(edits.length, 0);

  const conflict = await s.call("edits/tags", { body: { name: "CASE_CONFLICT" }, cookie });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error, "Tag already exists");
  const refused = await s.call("edits/tags", { body: { name: "CASE_BACKEND_401" }, cookie });
  assert.equal(refused.status, 502, "a backend 401 does not look like an expired session");
  assert.equal((await s.call("edits/tags", { body: { name: "CASE_CRASH" }, cookie })).status, 502);
  await s.stop();
});

test("the edit history keeps old values and survives a restart", async () => {
  mkdirSync(path.join(dir, "history"));
  let s = await start({ RESEARCH_ACCESS_CODE: CODE.slice(0, 14) }, "history/usage.db");
  const signIn = async () =>
    (await s.call("session", { body: { code: CODE.slice(0, 14) } })).headers.get("set-cookie").split(";")[0];
  let cookie = await signIn();
  const history = async (query = "") => {
    const res = await s.call(`edit-history${query}`, { method: "GET", cookie });
    assert.equal(res.status, 200);
    return res.json();
  };
  assert.equal((await s.call("edit-history", { method: "GET" })).status, 401);
  assert.equal((await s.call("edit-history?structure=a'b", { method: "GET", cookie })).status, 400);
  assert.deepEqual(await history(), { startedAt: null, hasMore: false, entries: [] });

  for (const [method, path, body] of [
    ["POST", "tags", { name: "Sleep", tagType: "Data Type" }],
    ["PUT", "tags/tag-1", { name: "Affect" }],
    ["POST", "tags/assign", { tagId: "tag-1", DataStructureID: "uuid-13" }],
    ["POST", "tags/assign", { tagId: "tag-1", DataStructureID: "uuid-12" }], // already there: not recorded
    ["POST", "tags/remove", { tagId: "tag-1", DataStructureID: "uuid-12" }],
    ["POST", "tags", { name: "REMOVED_CATEGORY:phq01:Clinical", tagType: "Removed Category" }],
    ["DELETE", "tags/tag-2", undefined],
    ["PUT", "data-structures/uuid-12/title", { title: "New title" }],
    ["DELETE", "tags/tag-1", undefined],
    ["DELETE", "tags/tag-unknown", undefined], // the old name cannot be read, but the edit still works
  ]) {
    assert.equal((await s.call(`edits/${path}`, { method, body, cookie })).status, 200, `${method} ${path}`);
  }
  await s.call("edits/tags", { body: { name: "CASE_CONFLICT" }, cookie });
  await s.call("edits/tags", { body: { name: "CASE_CRASH" }, cookie });

  await s.stop();
  s = await start({ RESEARCH_ACCESS_CODE: CODE.slice(0, 14) }, "history/usage.db");
  cookie = await signIn();
  const brief = (page) => page.entries.map((e) => [e.action, e.tagName, e.structure, e.oldValue, e.newValue, e.confirmed]);
  const all = await history();
  assert.deepEqual(brief(all), [
    ["create", "CASE_CRASH", null, null, "CASE_CRASH", false],
    ["delete", null, null, null, null, true],
    ["delete", "Mood", null, "Mood", null, true],
    ["title", null, "phq01", "Old title", "New title", true],
    ["restore", "Old: name", "phq01", null, null, true],
    ["hide", "Clinical", "phq01", null, null, true],
    ["remove", "Mood", "phq01", null, null, true],
    ["assign", "Mood", "gad01", null, null, true],
    ["rename", "Mood", null, "Mood", "Affect", true],
    ["create", "Sleep", null, null, "Sleep", true],
  ]);
  assert.deepEqual(all.entries[2].linked, ["phq01"]);
  assert.deepEqual((await history("?structure=phq01&tagType=Category")).entries.map((e) => e.action), ["delete", "title", "restore", "hide", "remove", "rename"]);
  assert.deepEqual((await history("?tagType=Data%20Type&action=create")).entries.map((e) => e.tagName), ["Sleep"]);
  assert.equal((await history(`?before=${all.entries[8].id}`)).entries.length, 1);
  await s.stop();
});

test("edits are rate limited, and work with every AI route turned off", async () => {
  const s = await start({ RESEARCH_RATE_EDITS_PER_MIN_SESSION: "2", RESEARCH_ENABLED_ROUTES: "" });
  const cookie = await s.login();
  const statuses = [];
  for (let i = 0; i < 3; i++) statuses.push((await s.call("edits/tags", { body: { name: "a" }, cookie })).status);
  assert.deepEqual(statuses, [200, 200, 429]);
  await s.stop();
});

test("the old edit routes are gone", async () => {
  const s = await start();
  const cookie = await s.login();
  for (const [method, path, body] of EDITS) {
    const status = (await s.call(`../${path}`, { method, body, cookie })).status;
    assert.ok([404, 405].includes(status), `${method} ${path}: ${status}`);
  }
  await s.stop();
});

test("missing configuration fails closed, and prompts are never logged", async () => {
  for (const name of ["RESEARCH_ACCESS_CODE", "RESEARCH_SESSION_SECRET", "RESEARCH_USAGE_DB_PATH", "APP_ORIGIN"]) {
    const s = await start({ [name]: "" });
    assert.equal((await s.call("suggest", { body: ask() })).status, 503, name);
    assert.equal((await s.call("edits/tags", { body: { name: "a" } })).status, 503, name);
    assert.equal((await (await s.call("session", { method: "GET" })).json()).configured, false);
    await s.stop();
  }
  // Nonsense limits fall back to the defaults instead of switching the limit off
  const s = await start({ RESEARCH_RATE_HEAVY_PER_MIN_SESSION: "unlimited" });
  const cookie = await s.login();
  let last;
  for (let i = 0; i < 7; i++) last = await s.call("suggest", { body: ask("PRIVATE_QUESTION"), cookie });
  assert.equal(last.status, 429);
  assert.match(s.output(), /"event":"research_llm"/);
  assert.ok(!s.output().includes("PRIVATE_QUESTION"));
  assert.ok(!s.output().includes(CODE));
  await s.stop();
});
