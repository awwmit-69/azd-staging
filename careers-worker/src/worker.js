// AZD Global careers: /careers page + apply form.
// On submit: saves to D1 `leads` (kind=application), adds an Airtable Team
// candidate, then sends the applicant straight into a WhatsApp chat with the owner.
//
// Env:  DB (D1 binding, required)
//       OWNER_WHATSAPP   digits only, international format, e.g. 16076639669
//       AIRTABLE_TOKEN   optional; Airtable step is skipped when unset
//       AIRTABLE_BASE_ID / AIRTABLE_TEAM_TABLE (defaults below)

export const ROLES = {
  "Virtual Assistant": "VA",
  "Social Media Marketer": "Social Media Marketer",
  "Outbound Marketer": "Outbound Marketer",
};
const DEFAULT_BASE = "appm8VF1VzJvdHMO8";
const DEFAULT_TEAM_TABLE = "tbl5YPDQ3c32j78KQ";
const F = {
  name: "fldO0ZOq1WSyveTnZ",
  role: "fldDiUYzaIAw8X9kf",
  status: "fldqBPJteh3iBx6jh",
  email: "fld2J0gZb07iEUn9b",
  whatsapp: "fldVxr4Vf2UtuENrA",
  notes: "fldQtdkL8BMyS68xR",
};
const RATE_LIMIT = 6; // submissions per IP per hour

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (path === "/careers/apply" && request.method === "POST") return apply(request, env, ctx);
    if (path === "/careers" || path === "/" || path === "/careers/index.html") {
      return html(page(), 200);
    }
    return new Response("Not found", { status: 404 });
  },
};

// ---------- submit ----------
export async function apply(request, env, ctx) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ ok: false, error: "Could not read the form." }, 400);
  }
  const get = (k, max = 500) => String(form.get(k) ?? "").trim().slice(0, max);

  // Honeypot: bots fill it, humans never see it. Pretend success, store nothing.
  if (get("company_website")) return json({ ok: true, ref: "APP-OK", whatsapp: null });

  const d = {
    name: get("name", 120),
    whatsapp: get("whatsapp", 40),
    email: get("email", 160),
    role: get("role", 60),
    experience: get("experience", 10),
    portfolio: get("portfolio", 300),
    voice_note: get("voice_note", 300),
    why: get("why", 2000),
  };
  const errors = validate(d);
  if (Object.keys(errors).length) return json({ ok: false, errors }, 422);

  const ip = request.headers.get("cf-connecting-ip") || "0.0.0.0";
  const ipHash = await sha256(ip + "|azd-careers");
  if (env.DB && !(await allow(env.DB, "careers:" + ipHash.slice(0, 24)))) {
    return json({ ok: false, error: "Too many applications from this connection. Try again in an hour." }, 429);
  }

  const ref = makeRef();
  const phone = normalizePhone(d.whatsapp);
  const data = { ...d, whatsapp: phone, position: d.role, source: "careers-page" };

  try {
    await env.DB.prepare(
      `INSERT INTO leads (id, ref, kind, name, email, phone, company, service, data, ip_hash, user_agent, status, landing, referrer)
       VALUES (?, ?, 'application', ?, ?, ?, NULL, ?, ?, ?, ?, 'new', ?, ?)`
    )
      .bind(crypto.randomUUID(), ref, d.name, d.email, phone, d.role, JSON.stringify(data), ipHash,
        (request.headers.get("user-agent") || "").slice(0, 300), "/careers",
        (request.headers.get("referer") || "").slice(0, 300))
      .run();
  } catch (e) {
    return json({ ok: false, error: "We could not save your application. Please try again." }, 500);
  }

  const airtable = addCandidate(env, d, phone, ref).catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(airtable);
  else await airtable;

  return json({ ok: true, ref, whatsapp: whatsappLink(env, d.role, d.name, ref) });
}

export function validate(d) {
  const e = {};
  if (d.name.length < 2) e.name = "Enter your full name.";
  if (normalizePhone(d.whatsapp).replace(/\D/g, "").length < 8) e.whatsapp = "Enter your WhatsApp number with country code.";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(d.email)) e.email = "Enter a valid email.";
  if (!ROLES[d.role]) e.role = "Pick a role.";
  if (d.experience === "" || isNaN(Number(d.experience)) || Number(d.experience) < 0 || Number(d.experience) > 50) e.experience = "Years of experience (0–50).";
  if (d.portfolio && !/^https?:\/\/\S+$/i.test(d.portfolio)) e.portfolio = "Use a full link starting with https://";
  if (!/^https?:\/\/\S+$/i.test(d.voice_note)) e.voice_note = "Add a link to a short voice note or Loom.";
  if (d.why.length < 20) e.why = "Tell us in a sentence or two why you.";
  return e;
}

export function normalizePhone(p) {
  const s = String(p || "").trim();
  const digits = s.replace(/\D/g, "");
  if (!digits) return "";
  if (s.startsWith("+")) return "+" + digits;
  if (digits.startsWith("00")) return "+" + digits.slice(2);
  if (digits.startsWith("01") && digits.length === 11) return "+880" + digits.slice(1); // Bangladesh mobile
  if (digits.startsWith("880")) return "+" + digits;
  return "+" + digits;
}

export function whatsappLink(env, role, name, ref) {
  const owner = String(env.OWNER_WHATSAPP || "").replace(/\D/g, "");
  if (!owner) return null;
  const msg = `Hi, I just applied for ${role} at AZD Global. My name is ${name}. Ref ${ref}.`;
  return `https://wa.me/${owner}?text=${encodeURIComponent(msg)}`;
}

export function makeRef(now = new Date()) {
  const date = now.toISOString().slice(0, 10).replace(/-/g, "");
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  return `APP-${date}-${Array.from(bytes, (b) => chars[b % chars.length]).join("")}`;
}

async function allow(db, bucket) {
  const now = Math.floor(Date.now() / 1000);
  try {
    const row = await db.prepare("SELECT count, expires_at FROM rate_limits WHERE bucket = ?").bind(bucket).first();
    if (!row || row.expires_at < now) {
      await db.prepare("INSERT OR REPLACE INTO rate_limits (bucket, count, expires_at) VALUES (?, 1, ?)").bind(bucket, now + 3600).run();
      return true;
    }
    if (row.count >= RATE_LIMIT) return false;
    await db.prepare("UPDATE rate_limits SET count = count + 1 WHERE bucket = ?").bind(bucket).run();
    return true;
  } catch {
    return true; // never block an applicant because the limiter failed
  }
}

export async function addCandidate(env, d, phone, ref) {
  if (!env.AIRTABLE_TOKEN) return;
  const base = env.AIRTABLE_BASE_ID || DEFAULT_BASE;
  const table = env.AIRTABLE_TEAM_TABLE || DEFAULT_TEAM_TABLE;
  const notes = [
    `Applied via azdglobal.com/careers on ${new Date().toISOString().slice(0, 10)} (ref ${ref}).`,
    `Role applied for: ${d.role}`,
    `Experience: ${d.experience} years`,
    d.portfolio ? `Portfolio/LinkedIn: ${d.portfolio}` : null,
    `Voice note / Loom: ${d.voice_note}`,
    `Why: ${d.why}`,
  ].filter(Boolean).join("\n");
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 5000);
  try {
    await fetch(`https://api.airtable.com/v0/${base}/${table}`, {
      method: "POST",
      signal: ac.signal,
      headers: { Authorization: `Bearer ${env.AIRTABLE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        typecast: true,
        records: [{ fields: {
          [F.name]: d.name,
          [F.role]: ROLES[d.role],
          [F.status]: "Candidate",
          [F.email]: d.email,
          [F.whatsapp]: phone,
          [F.notes]: notes,
        } }],
        returnFieldsByFieldId: true,
      }),
    });
  } finally {
    clearTimeout(t);
  }
}

async function sha256(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const html = (body, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" } });

// ---------- page ----------
export function page() {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Careers | AZD Global</title>
<meta name="description" content="Remote roles at AZD Global: Virtual Assistant, Social Media Marketer, Outbound Marketer. ৳40,000/month plus commission."/>
<link rel="preconnect" href="https://fonts.googleapis.com"/><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin/>
<link href="https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet"/>
<style>
:root{--mineral:#F4F2EC;--ink:#0E1116;--navy:#0B1B2B;--panel:#102A40;--border:#243444;--silver:#C4CCD6;--gray:#8A93A1;--cobalt:#2C6BFF;--cyan:#38E1D6;--emerald:#12B981;--red:#E5675A;--wa:#25D366}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:radial-gradient(1200px 600px at 80% -10%,rgba(44,107,255,.18),transparent 60%),radial-gradient(900px 500px at -10% 10%,rgba(56,225,214,.10),transparent 60%),var(--navy);color:var(--mineral);font-family:'Manrope',system-ui,sans-serif;line-height:1.55}
a{color:var(--cyan)}
.wrap{max-width:1080px;margin:0 auto;padding:24px 20px 80px}
header{display:flex;align-items:center;justify-content:space-between;padding:8px 0 28px}
.logo{font-weight:800;letter-spacing:.04em;font-size:20px;color:var(--mineral);text-decoration:none}.logo span{color:var(--cyan)}
.mono{font-family:'JetBrains Mono',ui-monospace,monospace;font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:var(--cyan)}
h1{font-size:clamp(32px,6vw,56px);line-height:1.05;margin:10px 0 14px;font-weight:800;letter-spacing:-.02em}
h1 em{font-style:normal;background:linear-gradient(90deg,var(--cyan),var(--cobalt));-webkit-background-clip:text;background-clip:text;color:transparent}
.lead{color:var(--silver);font-size:18px;max-width:640px}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin:18px 0 34px}.chip{border:1px solid var(--border);background:rgba(16,42,64,.6);padding:7px 12px;border-radius:999px;font-size:14px;color:var(--silver)}
.roles{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px;margin-bottom:40px}
.role{background:linear-gradient(180deg,rgba(16,42,64,.9),rgba(16,42,64,.55));border:1px solid var(--border);border-radius:18px;padding:22px;transition:transform .2s,border-color .2s}
.role:hover{transform:translateY(-3px);border-color:var(--cobalt)}
.role h3{margin:6px 0 8px;font-size:20px}.role p{margin:0 0 12px;color:var(--silver);font-size:15px}
.role ul{margin:0;padding-left:18px;color:var(--silver);font-size:14px}.role li{margin:4px 0}
.role .pick{margin-top:14px;display:inline-block;font-weight:700;font-size:14px;color:var(--cyan);text-decoration:none;cursor:pointer;background:none;border:0;padding:0;font-family:inherit}
.card{background:rgba(16,42,64,.75);border:1px solid var(--border);border-radius:22px;padding:26px;backdrop-filter:blur(6px)}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}@media(max-width:700px){.grid{grid-template-columns:1fr}}
label{display:block;font-size:13px;font-weight:600;color:var(--silver);margin:0 0 6px}
input,select,textarea{width:100%;background:#0B1B2B;border:1px solid var(--border);color:var(--mineral);border-radius:12px;padding:13px 14px;font:inherit;font-size:16px;outline:none;transition:border-color .15s}
input:focus,select:focus,textarea:focus{border-color:var(--cyan)}textarea{min-height:110px;resize:vertical}
.field{margin-bottom:14px}.full{grid-column:1/-1}.err{color:var(--red);font-size:13px;min-height:16px;margin-top:4px}
.hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}
button.submit{width:100%;margin-top:6px;padding:16px;border:0;border-radius:14px;font:inherit;font-weight:800;font-size:17px;color:#04121d;background:linear-gradient(90deg,var(--cyan),#5aa2ff);cursor:pointer;transition:filter .15s,transform .1s}
button.submit:hover{filter:brightness(1.08)}button.submit:active{transform:scale(.99)}button.submit[disabled]{opacity:.6;cursor:wait}
.note{color:var(--gray);font-size:13px;margin-top:10px;text-align:center}
.done{display:none;text-align:center;padding:10px 0}.done h2{font-size:28px;margin:8px 0}.done p{color:var(--silver)}
.wa{display:inline-flex;align-items:center;gap:10px;margin:18px 0 8px;padding:18px 28px;border-radius:16px;background:var(--wa);color:#05210f;font-weight:800;font-size:19px;text-decoration:none;box-shadow:0 10px 30px rgba(37,211,102,.25)}
.wa svg{width:26px;height:26px}.ref{font-family:'JetBrains Mono',monospace;color:var(--cyan)}
.formerr{color:var(--red);text-align:center;margin-top:10px;min-height:18px}
footer{margin-top:40px;color:var(--gray);font-size:13px;text-align:center}
</style></head><body><div class="wrap">
<header><a class="logo" href="https://azdglobal.com/">AZD <span>Global</span></a><span class="mono">We're hiring</span></header>

<section>
  <div class="mono">Careers · Remote · Dhaka</div>
  <h1>Build the machine that <em>books America's appointments.</em></h1>
  <p class="lead">AZD Global runs data, appointment setting and call center operations for US home-service companies. We're hiring four people who finish what they start.</p>
  <div class="chips"><span class="chip">৳40,000/month + commission</span><span class="chip">Remote from Dhaka</span><span class="chip">US hours (BD evening/night)</span><span class="chip">Paid trial before hire</span></div>
</section>

<section class="roles">
  <article class="role"><div class="mono">1 opening</div><h3>Virtual Assistant</h3>
    <p>Keep the business running: inbox, CRM, invoices, daily reports.</p>
    <ul><li>Answer new leads within the hour</li><li>Keep the CRM spotless</li><li>Invoices, reminders, follow-ups</li></ul>
    <button class="pick" data-role="Virtual Assistant">Apply for this role →</button></article>
  <article class="role"><div class="mono">2 openings</div><h3>Social Media Marketer</h3>
    <p>Turn our Facebook, Instagram and LinkedIn into a lead source, not just a feed.</p>
    <ul><li>Daily posts, reels and carousels</li><li>Reply to DMs, book calls</li><li>Small Meta ad tests, weekly numbers</li></ul>
    <button class="pick" data-role="Social Media Marketer">Apply for this role →</button></article>
  <article class="role"><div class="mono">1 opening</div><h3>Outbound Marketer</h3>
    <p>Find US contractors who need appointments and start the conversation.</p>
    <ul><li>Build prospect lists</li><li>Cold email + LinkedIn every day</li><li>Hand warm calls to the owner</li></ul>
    <button class="pick" data-role="Outbound Marketer">Apply for this role →</button></article>
</section>

<section class="card" id="apply">
  <form id="f" action="/careers/apply" method="post" novalidate>
    <div class="mono" style="margin-bottom:14px">Apply in 2 minutes</div>
    <div class="grid">
      <div class="field"><label for="name">Full name</label><input id="name" name="name" autocomplete="name" required/><div class="err" data-for="name"></div></div>
      <div class="field"><label for="whatsapp">WhatsApp number</label><input id="whatsapp" name="whatsapp" type="tel" inputmode="tel" autocomplete="tel" placeholder="+8801XXXXXXXXX" required/><div class="err" data-for="whatsapp"></div></div>
      <div class="field"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required/><div class="err" data-for="email"></div></div>
      <div class="field"><label for="role">Role</label><select id="role" name="role" required><option value="">Choose a role</option><option>Virtual Assistant</option><option>Social Media Marketer</option><option>Outbound Marketer</option></select><div class="err" data-for="role"></div></div>
      <div class="field"><label for="experience">Years of experience</label><input id="experience" name="experience" type="number" min="0" max="50" inputmode="numeric" required/><div class="err" data-for="experience"></div></div>
      <div class="field"><label for="portfolio">Portfolio or LinkedIn <span style="color:var(--gray)">(optional)</span></label><input id="portfolio" name="portfolio" type="url" placeholder="https://"/><div class="err" data-for="portfolio"></div></div>
      <div class="field full"><label for="voice_note">Link to a 1-minute voice note or Loom: introduce yourself in English</label><input id="voice_note" name="voice_note" type="url" placeholder="https://www.loom.com/... or a Google Drive link" required/><div class="err" data-for="voice_note"></div></div>
      <div class="field full"><label for="why">Why you?</label><textarea id="why" name="why" placeholder="One example of something you finished without being chased." required></textarea><div class="err" data-for="why"></div></div>
    </div>
    <div class="hp" aria-hidden="true"><label>Company website<input name="company_website" tabindex="-1" autocomplete="off"/></label></div>
    <button class="submit" type="submit">Submit and continue on WhatsApp</button>
    <div class="formerr" id="formerr"></div>
    <p class="note">After you submit, you'll chat with us directly on WhatsApp.</p>
  </form>
  <div class="done" id="done">
    <div class="mono">Application received</div>
    <h2>One last step: say hi on WhatsApp.</h2>
    <p>Your reference is <span class="ref" id="ref"></span>. Tap below to message the hiring team directly.</p>
    <a class="wa" id="wa" href="#" target="_blank" rel="noopener"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M20.5 3.5A11.8 11.8 0 0 0 12 0C5.4 0 .1 5.3.1 11.9c0 2.1.5 4.1 1.6 5.9L0 24l6.4-1.7a11.9 11.9 0 0 0 5.6 1.4h.1c6.6 0 11.9-5.3 11.9-11.9 0-3.2-1.2-6.2-3.5-8.3zM12 21.7c-1.8 0-3.5-.5-5-1.4l-.4-.2-3.8 1 1-3.7-.2-.4a9.8 9.8 0 0 1-1.5-5.2c0-5.4 4.4-9.8 9.9-9.8 2.6 0 5.1 1 7 2.9a9.7 9.7 0 0 1 2.9 7c0 5.4-4.5 9.8-9.9 9.8zm5.4-7.3c-.3-.1-1.8-.9-2-1-.3-.1-.5-.1-.7.1-.2.3-.8 1-.9 1.2-.2.2-.3.2-.6.1-.3-.1-1.3-.5-2.4-1.5-.9-.8-1.5-1.8-1.7-2.1-.2-.3 0-.5.1-.6l.4-.5.3-.5c.1-.2 0-.4 0-.5l-.9-2.2c-.2-.6-.5-.5-.7-.5h-.6c-.2 0-.5.1-.8.4-.3.3-1 1-1 2.5s1.1 2.9 1.2 3.1c.1.2 2.1 3.2 5.1 4.5.7.3 1.3.5 1.7.6.7.2 1.4.2 1.9.1.6-.1 1.8-.7 2-1.4.2-.7.2-1.3.2-1.4-.1-.2-.3-.2-.6-.4z"/></svg>Continue on WhatsApp</a>
    <p id="nowa" style="display:none">We'll message you on WhatsApp within one business day.</p>
  </div>
</section>
<footer>© AZD Global · <a href="https://azdglobal.com/">azdglobal.com</a></footer>
</div>
<script>
(function(){
  var f=document.getElementById('f'),btn=f.querySelector('.submit'),fe=document.getElementById('formerr');
  document.querySelectorAll('.pick').forEach(function(b){b.addEventListener('click',function(){document.getElementById('role').value=b.dataset.role;document.getElementById('apply').scrollIntoView({behavior:'smooth'});setTimeout(function(){document.getElementById('name').focus()},400)})});
  var p=new URLSearchParams(location.search).get('role');if(p){var s=document.getElementById('role');for(var i=0;i<s.options.length;i++){if(s.options[i].text.toLowerCase()===p.toLowerCase())s.value=s.options[i].text}}
  function showErr(errs){document.querySelectorAll('.err').forEach(function(e){e.textContent=(errs&&errs[e.dataset.for])||''});var k=errs&&Object.keys(errs)[0];if(k){var el=document.getElementById(k);if(el)el.focus()}}
  function check(){var e={},v=function(id){return document.getElementById(id).value.trim()};
    if(v('name').length<2)e.name='Enter your full name.';
    if(v('whatsapp').replace(/\\D/g,'').length<8)e.whatsapp='Enter your WhatsApp number with country code.';
    if(!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$/.test(v('email')))e.email='Enter a valid email.';
    if(!v('role'))e.role='Pick a role.';
    if(v('experience')===''||+v('experience')<0||+v('experience')>50)e.experience='Years of experience (0–50).';
    if(v('portfolio')&&!/^https?:\\/\\/\\S+$/i.test(v('portfolio')))e.portfolio='Use a full link starting with https://';
    if(!/^https?:\\/\\/\\S+$/i.test(v('voice_note')))e.voice_note='Add a link to a short voice note or Loom.';
    if(v('why').length<20)e.why='Tell us in a sentence or two why you.';
    return e}
  f.addEventListener('submit',function(ev){ev.preventDefault();fe.textContent='';var e=check();showErr(e);if(Object.keys(e).length)return;
    btn.disabled=true;btn.textContent='Sending…';
    fetch(f.getAttribute('action')||location.pathname.replace(/\\/$/,'')+'/apply',{method:'POST',body:new FormData(f)}).then(function(r){return r.json().then(function(j){return{s:r.status,j:j}})}).then(function(x){
      if(!x.j.ok){btn.disabled=false;btn.textContent='Submit and continue on WhatsApp';if(x.j.errors)showErr(x.j.errors);fe.textContent=x.j.error||'Please fix the highlighted fields.';return}
      f.style.display='none';document.getElementById('done').style.display='block';document.getElementById('ref').textContent=x.j.ref;
      var wa=document.getElementById('wa');if(x.j.whatsapp){wa.href=x.j.whatsapp;if(/Android|iPhone|iPad|iPod/i.test(navigator.userAgent)){setTimeout(function(){location.href=x.j.whatsapp},1200)}}else{wa.style.display='none';document.getElementById('nowa').style.display='block'}
      document.getElementById('apply').scrollIntoView({behavior:'smooth'});
    }).catch(function(){btn.disabled=false;btn.textContent='Submit and continue on WhatsApp';fe.textContent='Network error. Please try again.'})});
})();
</script>
</body></html>`;
}
