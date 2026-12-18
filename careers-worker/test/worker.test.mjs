import test from "node:test";
import assert from "node:assert/strict";
import worker, { validate, normalizePhone, whatsappLink, makeRef } from "../src/worker.js";

function mockDB() {
  const calls = [];
  const rl = new Map();
  return {
    calls,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async run() { calls.push({ sql, args }); if (sql.includes("rate_limits")) rl.set(args[0], { count: 1, expires_at: args[1] }); return { success: true }; },
            async first() { return rl.get(args[0]) || null; },
          };
        },
      };
    },
  };
}

const good = {
  name: "Rahim Uddin", whatsapp: "01712345678", email: "rahim@example.com", role: "Social Media Marketer",
  experience: "2", portfolio: "https://linkedin.com/in/rahim", voice_note: "https://www.loom.com/share/abc",
  why: "I grew a local brand page from 200 to 9,000 followers in four months.",
};
const fd = (o) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.append(k, v); return f; };
const post = (body, headers = {}) => new Request("https://x.dev/careers/apply", { method: "POST", body, headers });

test("GET /careers serves the page with the form and all roles", async () => {
  const r = await worker.fetch(new Request("https://x.dev/careers"), {});
  assert.equal(r.status, 200);
  const h = await r.text();
  for (const s of ["Virtual Assistant", "Social Media Marketer", "Outbound Marketer", "৳40,000", "company_website", "/careers/apply"]) assert.ok(h.includes(s), s);
});

test("unknown path 404s", async () => {
  const r = await worker.fetch(new Request("https://x.dev/nope"), {});
  assert.equal(r.status, 404);
});

test("valid application saves to D1, logs to Airtable, returns WhatsApp link", async () => {
  const DB = mockDB();
  const fetched = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { fetched.push({ url, init }); return new Response("{}"); };
  try {
    const r = await worker.fetch(post(fd(good), { "cf-connecting-ip": "1.2.3.4" }), { DB, OWNER_WHATSAPP: "+1 (607) 663-9669", AIRTABLE_TOKEN: "tok" });
    const j = await r.json();
    assert.equal(r.status, 200);
    assert.equal(j.ok, true);
    assert.match(j.ref, /^APP-\d{8}-[A-Z2-9]{5}$/);
    assert.ok(j.whatsapp.startsWith("https://wa.me/16076639669?text="));
    assert.ok(decodeURIComponent(j.whatsapp).includes(`I just applied for Social Media Marketer at AZD Global. My name is Rahim Uddin. Ref ${j.ref}.`));
    const ins = DB.calls.find((c) => c.sql.includes("INSERT INTO leads"));
    assert.ok(ins);
    assert.equal(ins.args[1], j.ref);
    assert.equal(ins.args[4], "+8801712345678");
    assert.equal(ins.args[5], "Social Media Marketer");
    assert.equal(fetched.length, 1);
    const body = JSON.parse(fetched[0].init.body);
    assert.equal(body.records[0].fields.fldqBPJteh3iBx6jh, "Candidate");
    assert.equal(body.records[0].fields.fldDiUYzaIAw8X9kf, "Social Media Marketer");
    assert.equal(fetched[0].init.headers.Authorization, "Bearer tok");
  } finally { globalThis.fetch = realFetch; }
});

test("Airtable skipped silently when token unset; no WhatsApp link when owner unset", async () => {
  const DB = mockDB();
  const realFetch = globalThis.fetch; let n = 0;
  globalThis.fetch = async () => { n++; return new Response("{}"); };
  try {
    const r = await worker.fetch(post(fd({ ...good, role: "Virtual Assistant" })), { DB });
    const j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.whatsapp, null);
    assert.equal(n, 0);
  } finally { globalThis.fetch = realFetch; }
});

test("Airtable failure never breaks the application", async () => {
  const DB = mockDB();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("down"); };
  try {
    const r = await worker.fetch(post(fd(good)), { DB, AIRTABLE_TOKEN: "tok", OWNER_WHATSAPP: "16076639669" });
    assert.equal((await r.json()).ok, true);
  } finally { globalThis.fetch = realFetch; }
});

test("honeypot: pretends success and stores nothing", async () => {
  const DB = mockDB();
  const r = await worker.fetch(post(fd({ ...good, company_website: "spam.biz" })), { DB });
  assert.equal((await r.json()).ok, true);
  assert.equal(DB.calls.length, 0);
});

test("validation errors return 422 with field messages", async () => {
  const DB = mockDB();
  const r = await worker.fetch(post(fd({ ...good, email: "bad", role: "CEO", voice_note: "", why: "hi" })), { DB });
  assert.equal(r.status, 422);
  const j = await r.json();
  assert.deepEqual(Object.keys(j.errors).sort(), ["email", "role", "voice_note", "why"]);
  assert.equal(DB.calls.length, 0);
});

test("rate limit blocks after 6 per hour", async () => {
  const rows = new Map([["x", null]]);
  const DB = {
    prepare(sql) { return { bind(...a) { return {
      async first() { return { count: 6, expires_at: Math.floor(Date.now() / 1000) + 100 }; },
      async run() { return {}; } }; } }; },
  };
  const r = await worker.fetch(post(fd(good)), { DB });
  assert.equal(r.status, 429);
});

test("helpers", () => {
  assert.equal(normalizePhone("01712345678"), "+8801712345678");
  assert.equal(normalizePhone("+92 329 4941892"), "+923294941892");
  assert.equal(normalizePhone("00971501234567"), "+971501234567");
  assert.equal(whatsappLink({}, "VA", "A", "R"), null);
  assert.match(makeRef(new Date("2026-12-18T00:00:00Z")), /^APP-20261218-[A-Z2-9]{5}$/);
  assert.deepEqual(validate(good), {});
});
