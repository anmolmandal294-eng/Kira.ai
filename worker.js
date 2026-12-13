/**
 * KIRA — FINAL WORKER (ek hi worker: TTS + AI brain + Google Calendar + scheduler + inbox)
 *
 * Deploy: Cloudflare Worker (module syntax). Bindings:
 *   KV binding name : KIRA_KV            (Google token + schedule + inbox store)
 *   Secret          : KIRA_KEY           (optional. set karein to lock worker)
 *   Secret          : GROQ_KEY           (AI + TTS fallback)
 *   Secret          : GEMINI_KEY         (vision + complex tasks)
 *   Secret          : NVIDIA_KEY         (NVIDIA NIM — fastest AI engine)
 *   Secret          : OPENROUTER_KEY     (last AI fallback)
 *   Secret          : GOOGLE_CLIENT_ID
 *   Secret          : GOOGLE_CLIENT_SECRET
 *   Secret          : COLAB_TTS_URL / COLAB_TTS_KEY (optional, XTTS clone)
 *   Var             : GOOGLE_REDIRECT_URI  = https://<worker>/callback
 *   Var             : PHONE_WEBHOOK        = MacroDroid webhook (calls / alarm / SMS)
 *   Cron trigger    : every minute  (* /1 * * * *) -> schedule queue
 *
 * Routes:
 *   POST /            AI brain (chat + vision + web page read)
 *   POST /tts         female voice audio
 *   GET  /connect     Google OAuth start
 *   GET  /callback    Google OAuth return
 *   GET  /status      google connected? + engines + agents
 *   POST /agent       background specialist agent (code / research / action)
 *   GET  /agent?id=   background job ka status + result
 *   GET  /agents      agent roles list
 *   GET  /live-token  Gemini Live ephemeral token (phone direct connect)
 *   GET  /events      upcoming calendar events
 *   POST /event       create / update / delete event
 *   GET/POST /schedule  scheduled jobs (cron chalata hai)
 *   GET/POST /inbox     call + message notes
 */

const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const CAL = "https://www.googleapis.com/calendar/v3";
const SCOPE = "https://www.googleapis.com/auth/calendar";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Kira-Key",
  "Access-Control-Expose-Headers": "X-Voice-Source",
  "Access-Control-Max-Age": "86400"
};

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({ "Content-Type": "application/json" }, CORS)
  });
}

function html(message) {
  const body = "<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'>" +
    "<body style=\"background:#08090d;color:#eaf2ff;font-family:system-ui;padding:32px;line-height:1.6\">" +
    "<h2 style='color:#ffb703'>KIRA Agent</h2><p>" + message + "</p></body>";
  return new Response(body, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", ...CORS } });
}

function redirectUri(env, url) {
  return env.GOOGLE_REDIRECT_URI || (url.origin + "/oauth/callback");
}

function authOK(request, url, env) {
  if (!env.KIRA_KEY) return true;
  const fromQuery = url.searchParams.get("key") || "";
  const fromHeader = request.headers.get("X-Kira-Key") || "";
  return fromQuery === env.KIRA_KEY || fromHeader === env.KIRA_KEY;
}

/* ============================================================
   1. TTS — female voice
   ============================================================ */

function splitForTTS(text, size) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= size) return [clean];
  const parts = [];
  let rest = clean;
  while (rest.length > size) {
    let cut = rest.lastIndexOf(" ", size);
    if (cut < size * 0.5) cut = size;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts.filter(Boolean);
}

async function googleTTS(text) {
  const chunks = splitForTTS(text, 190);
  const buffers = [];
  for (const chunk of chunks) {
    const gUrl = "https://translate.googleapis.com/translate_tts?ie=UTF-8&q=" +
      encodeURIComponent(chunk) + "&tl=hi&client=tw-ob";
    const gRes = await fetch(gUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36",
        "Referer": "https://translate.google.com/"
      }
    });
    if (!gRes.ok) return null;
    buffers.push(await gRes.arrayBuffer());
  }
  if (!buffers.length) return null;
  const total = buffers.reduce((n, b) => n + b.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const b of buffers) {
    out.set(new Uint8Array(b), offset);
    offset += b.byteLength;
  }
  return out.buffer;
}

async function handleTTS(request, env) {
  try {
    let body = {};
    try { body = await request.json(); } catch (e) { throw new Error("Bad JSON"); }

    const cleanText = String(body.text || "")
      .replace(/[<>&"'#*`]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 320);
    if (!cleanText) throw new Error("Empty text");

    const colabUrl = String(body.colabUrl || env.COLAB_TTS_URL || "").replace(/\/+$/, "");
    const colabKey = body.colabKey || env.COLAB_TTS_KEY || "";

    // 1. Colab XTTS-v2 clone
    if (colabUrl) {
      try {
        const endpoint = colabUrl.endsWith("/v1/audio/speech") ? colabUrl : colabUrl + "/v1/audio/speech";
        const cRes = await fetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: "Bearer " + (colabKey || "sk-my-secret-agent-key-123"),
            "Content-Type": "application/json",
            "ngrok-skip-browser-warning": "true"
          },
          body: JSON.stringify({ text: cleanText, language: "hi" }),
          signal: AbortSignal.timeout(5000)
        });
        if (cRes.ok) {
          return new Response(cRes.body, {
            headers: { ...CORS, "Content-Type": "audio/wav", "X-Voice-Source": "Colab-XTTS-Clone", "Cache-Control": "no-store" }
          });
        }
      } catch (e) {}
    }

    // 2. Google Hindi female (chunked, so no words are cut)
    try {
      const audio = await googleTTS(cleanText);
      if (audio) {
        return new Response(audio, {
          headers: { ...CORS, "Content-Type": "audio/mpeg", "X-Voice-Source": "Hindi-Female-Neural", "Cache-Control": "no-store" }
        });
      }
    } catch (e) {}

    // 3. Groq Celeste neural
    if (env.GROQ_KEY) {
      try {
        const gTts = await fetch("https://api.groq.com/openai/v1/audio/speech", {
          method: "POST",
          headers: { Authorization: "Bearer " + env.GROQ_KEY, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "playai-tts",
            voice: "Celeste-PlayAI",
            input: cleanText,
            response_format: "mp3"
          }),
          signal: AbortSignal.timeout(12000)
        });
        if (gTts.ok) {
          return new Response(gTts.body, {
            headers: { ...CORS, "Content-Type": "audio/mpeg", "X-Voice-Source": "Celeste-Neural", "Cache-Control": "no-store" }
          });
        }
      } catch (e) {}
    }

    throw new Error("Use fast local browser voice");
  } catch (e) {
    return json({ error: e.message }, 502);
  }
}

/* ============================================================
   2. GOOGLE CALENDAR (OAuth + CRUD)
   ============================================================ */

async function getAccessToken(env) {
  const cached = await env.KIRA_KV.get("google_access");
  if (cached) {
    try {
      const c = JSON.parse(cached);
      if (c && c.token && c.exp > Date.now()) return c.token;
    } catch (e) {}
  }
  const refresh = await env.KIRA_KV.get("google_refresh");
  if (!refresh) return null;

  const body = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID || "",
    client_secret: env.GOOGLE_CLIENT_SECRET || "",
    refresh_token: refresh,
    grant_type: "refresh_token"
  });
  const res = await fetch(GOOGLE_TOKEN, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => ({}));
  if (!data.access_token) return null;
  await env.KIRA_KV.put("google_access", JSON.stringify({
    token: data.access_token,
    exp: Date.now() + ((data.expires_in || 3600) * 1000) - 60000
  }), { expirationTtl: 3300 });
  return data.access_token;
}

async function handleConnect(url, env) {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return html("GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET secret missing hai.");
  }
  const state = crypto.randomUUID();
  await env.KIRA_KV.put("oauth_state", state, { expirationTtl: 600 });
  const p = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(env, url),
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state: state
  });
  return Response.redirect(GOOGLE_AUTH + "?" + p.toString(), 302);
}

async function handleCallback(url, env) {
  if (url.searchParams.get("error")) return html("Google ne permission nahi di: " + url.searchParams.get("error"));
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code) return html("Google ne code nahi bheja.");

  const stored = await env.KIRA_KV.get("oauth_state");
  if (stored && state !== stored) return html("State match nahi hua. HUD me dobara CONNECT GOOGLE dabayein.");

  const body = new URLSearchParams({
    code: code,
    client_id: env.GOOGLE_CLIENT_ID || "",
    client_secret: env.GOOGLE_CLIENT_SECRET || "",
    redirect_uri: redirectUri(env, url),
    grant_type: "authorization_code"
  });
  const res = await fetch(GOOGLE_TOKEN, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return html("Token fail: " + (data.error_description || data.error || "unknown"));

  if (data.refresh_token) await env.KIRA_KV.put("google_refresh", data.refresh_token);
  if (data.access_token) {
    await env.KIRA_KV.put("google_access", JSON.stringify({
      token: data.access_token,
      exp: Date.now() + ((data.expires_in || 3600) * 1000) - 60000
    }), { expirationTtl: 3300 });
  }
  return html("Google connected. HUD par wapas jayein aur SYNC CALENDAR dabayein.");
}

function mapEvent(ev) {
  return {
    id: ev.id,
    summary: ev.summary || "(no title)",
    start: (ev.start && (ev.start.dateTime || ev.start.date)) || "",
    end: (ev.end && (ev.end.dateTime || ev.end.date)) || "",
    description: ev.description || "",
    location: ev.location || ""
  };
}

async function listEvents(token, max) {
  const timeMin = new Date(Date.now() - 3600000).toISOString();
  const api = CAL + "/calendars/primary/events?timeMin=" + encodeURIComponent(timeMin) +
    "&singleEvents=true&orderBy=startTime&maxResults=" + max;
  const res = await fetch(api, { headers: { Authorization: "Bearer " + token } });
  if (!res.ok) return null;
  const data = await res.json().catch(() => ({}));
  return (data.items || []).map(mapEvent);
}

async function handleEvents(url, env) {
  const token = await getAccessToken(env);
  if (!token) return json({ connected: false, items: [] });
  const max = Math.min(25, Math.max(1, parseInt(url.searchParams.get("max") || "10", 10)));
  const items = await listEvents(token, max);
  if (!items) return json({ connected: true, items: [], error: "calendar fetch failed" });
  return json({ connected: true, items: items });
}

async function findEvent(token, match) {
  const items = await listEvents(token, 25);
  if (!items) return null;
  const want = String(match || "").toLowerCase().trim();
  if (!want) return null;
  return items.find(ev => String(ev.summary || "").toLowerCase().includes(want)) || null;
}

async function handleEvent(request, env) {
  const token = await getAccessToken(env);
  if (!token) return json({ error: "google not connected" }, 400);

  let body = {};
  try { body = await request.json(); } catch (e) { return json({ error: "bad json" }, 400); }
  const action = body.action || "create";

  if (action === "create") {
    const ev = body.event || body;
    const start = ev.start ? new Date(ev.start) : new Date(Date.now() + 3600000);
    const end = ev.end ? new Date(ev.end) : new Date(start.getTime() + 3600000);
    const payload = {
      summary: ev.summary || ev.title || "Meeting",
      description: ev.description || "",
      location: ev.location || "",
      start: { dateTime: start.toISOString(), timeZone: "Asia/Kolkata" },
      end: { dateTime: end.toISOString(), timeZone: "Asia/Kolkata" }
    };
    const res = await fetch(CAL + "/calendars/primary/events", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return json({ error: "create failed", detail: data }, 400);
    return json({ ok: true, event: mapEvent(data) });
  }

  let id = body.id || "";
  if (!id) {
    const found = await findEvent(token, body.match || body.title || body.summary || "");
    if (!found) return json({ error: "event not found" }, 404);
    id = found.id;
  }

  if (action === "update") {
    const patch = {};
    if (body.summary) patch.summary = body.summary;
    if (body.description) patch.description = body.description;
    if (body.location) patch.location = body.location;
    if (body.start) patch.start = { dateTime: new Date(body.start).toISOString(), timeZone: "Asia/Kolkata" };
    if (body.end) patch.end = { dateTime: new Date(body.end).toISOString(), timeZone: "Asia/Kolkata" };
    const res = await fetch(CAL + "/calendars/primary/events/" + encodeURIComponent(id), {
      method: "PATCH",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(patch)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return json({ error: "update failed", detail: data }, 400);
    return json({ ok: true, event: mapEvent(data) });
  }

  if (action === "delete") {
    const res = await fetch(CAL + "/calendars/primary/events/" + encodeURIComponent(id), {
      method: "DELETE",
      headers: { Authorization: "Bearer " + token }
    });
    if (!res.ok && res.status !== 204) return json({ error: "delete failed" }, 400);
    return json({ ok: true });
  }

  return json({ error: "unknown action" }, 400);
}

/* ============================================================
   3. SCHEDULER (cron) + INBOX
   ============================================================ */

async function readList(env, key) {
  const raw = await env.KIRA_KV.get(key);
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}

async function handleScheduleAdd(request, env) {
  let body = {};
  try { body = await request.json(); } catch (e) { return json({ error: "bad json" }, 400); }
  const at = Number(body.at || 0);
  if (!at) return json({ error: "at (epoch ms) required" }, 400);

  const list = await readList(env, "schedules");
  list.push({
    id: crypto.randomUUID(),
    at: at,
    kind: body.kind || "reminder",
    payload: body.payload || body,
    done: false
  });
  await env.KIRA_KV.put("schedules", JSON.stringify(list.slice(-200)));
  return json({ ok: true, count: list.length });
}

async function handleScheduleList(env) {
  const list = await readList(env, "schedules");
  return json({ items: list.filter(i => !i.done), total: list.length });
}

async function addInbox(env, entry) {
  const list = await readList(env, "inbox");
  list.push({
    at: entry.at || new Date().toISOString(),
    type: entry.type || "note",
    from: entry.from || "unknown",
    text: entry.text || ""
  });
  await env.KIRA_KV.put("inbox", JSON.stringify(list.slice(-100)));
}

async function handleInboxAdd(request, env) {
  let body = {};
  try { body = await request.json(); } catch (e) { return json({ error: "bad json" }, 400); }
  await addInbox(env, body);
  return json({ ok: true });
}

async function handleInboxList(url, env) {
  const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get("limit") || "15", 10)));
  const list = await readList(env, "inbox");
  return json({ items: list.slice(-limit) });
}

function actionFromJob(job) {
  const p = job.payload || {};
  if (job.kind === "message") {
    return { type: "send_message", to: p.to || "", text: p.text || "", channel: p.channel || "whatsapp" };
  }
  if (job.kind === "alarm") {
    return { type: "set_alarm", time: p.time || "" };
  }
  return { type: "notify", text: p.label || "Scheduled task" };
}

async function runDueJobs(env) {
  if (!env.KIRA_KV) return 0;
  const list = await readList(env, "schedules");
  const now = Date.now();
  let changed = false;
  let fired = 0;

  for (const job of list) {
    if (job.done || job.at > now) continue;
    job.done = true;
    changed = true;
    fired++;

    const action = actionFromJob(job);
    if (env.PHONE_WEBHOOK) {
      try {
        await fetch(env.PHONE_WEBHOOK, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(action),
          signal: AbortSignal.timeout(8000)
        });
      } catch (e) {}
    }
    await addInbox(env, {
      type: "scheduled",
      from: "KIRA",
      text: action.type + " -> " + (action.to || action.time || action.text || "")
    });
  }

  if (changed) await env.KIRA_KV.put("schedules", JSON.stringify(list.slice(-200)));
  return fired;
}

/* ============================================================
   4. AI BRAIN (chat + vision + webpage + calendar tools)
   ============================================================ */

function buildCalendarBlock(calendar) {
  if (!Array.isArray(calendar) || !calendar.length) return "No upcoming events synced.";
  return calendar.map(ev => {
    let when = ev.start || "";
    if (when) {
      const d = new Date(when);
      if (!isNaN(d.getTime())) {
        when = d.toLocaleString("en-IN", {
          timeZone: "Asia/Kolkata",
          day: "2-digit",
          month: "short",
          hour: "2-digit",
          minute: "2-digit"
        });
      }
    }
    return "- " + (ev.title || ev.summary || "Event") + " @ " + when + (ev.id ? " (id:" + ev.id + ")" : "");
  }).join("\n");
}

function buildInboxBlock(inbox) {
  if (!Array.isArray(inbox) || !inbox.length) return "No new calls or messages.";
  return inbox.map(it => "- [" + (it.type || "note") + "] " + (it.from || "unknown") + ": " + (it.text || "")).join("\n");
}

async function handleBrain(request, env) {
  let payload = {};
  try { payload = await request.json(); } catch (e) { return json({ error: "bad json" }, 400); }

  const prompt = String(payload.prompt || "").slice(0, 4000);
  if (!prompt) return json({ error: "empty prompt" }, 400);

  const history = Array.isArray(payload.history) ? payload.history.slice(-14) : [];
  const memory = String(payload.memory || "").slice(0, 4000);
  const contacts = String(payload.contacts || "").slice(0, 2000);
  const tasks = String(payload.tasks || "").slice(0, 2000);
  const projects = String(payload.projects || "KIRA Neural Core: 99%, GameWise PWA: 90%").slice(0, 1000);
  const telemetry = String(payload.telemetry || "Battery & Weather synced").slice(0, 500);
  const targetUrl = String(payload.targetUrl || "").slice(0, 500);
  const imageBase64 = String(payload.imageBase64 || "");
  const localTime = String(payload.localTime || "") ||
    new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });

  let siteContext = "";
  const isHttpUrl = targetUrl.startsWith("http://") || targetUrl.startsWith("https://");
  if (targetUrl && isHttpUrl) {
    try {
      const r = await fetch(targetUrl, {
        headers: { "User-Agent": "Mozilla/5.0" },
        signal: AbortSignal.timeout(9000)
      });
      siteContext = "\n\n[Live Webpage (" + targetUrl + ")]:\n" + (await r.text()).slice(0, 30000);
    } catch (e) {
      siteContext = "\n\n[URL Read Error: " + e.message + "]";
    }
  }

  let liveSearchContext = "";
  const promptLower = prompt.toLowerCase();
  const NEEDS_LIVE_WORDS = ["news", "aaj", "today", "weather", "mausam", "score", "price", "latest", "kaun hai", "kya hai", "who is", "what is", "2026"];
  const needsLiveInfo = NEEDS_LIVE_WORDS.some(w => promptLower.includes(w));
  if (needsLiveInfo && !imageBase64) {
    try {
      const q = encodeURIComponent(prompt.slice(0, 120));
      const sRes = await fetch("https://api.duckduckgo.com/?q=" + q + "&format=json&no_html=1&skip_disambig=1", {
        signal: AbortSignal.timeout(2500)
      });
      const sData = await sRes.json();
      const snippet = sData.AbstractText || (sData.RelatedTopics && sData.RelatedTopics[0] && sData.RelatedTopics[0].Text) || "";
      if (snippet) liveSearchContext = "\n\n[Live Web Fact]: " + snippet;
    } catch (e) {}
  }

  const sys = `Tum KIRA ho — Arvind Boss ki professional, sharp aur intelligent personal female executive assistant (J.A.R.V.I.S. style).
Current Local Time (India): ${localTime}

Live HUD Telemetry:
${telemetry}

Active Project Progress:
${projects}

Upcoming Google Calendar Events:
${buildCalendarBlock(payload.calendar)}

Calls & Messages Inbox:
${buildInboxBlock(payload.inbox)}

Mandatory Communication Rules:
1. OPENER: Har jawab ki shuruat "Yes Boss," ya "Haan Boss," se karo.
2. HUMAN TONE: Aise baat karo jaise koi asli, samajhdaar aur warm female assistant phone par baat karti hai. Chhote natural vaakya, roz-marra ki Hindi/Hinglish. Robot jaisa formal, list, ya lamba bhashan nahi. Emoji nahi.\n3. SPEED & LENGTH: Normal sawal ka jawab 1 se 2 chhote vaakya mein do (max 35 shabd), taaki turant bolkar khatam ho. Sirf code ya detailed plan maangne par lamba likho. Sawal dohrao mat, filler mat do.
4. SELF-LEARNING: Jab Boss koi nayi preference ya fact batayein, end mein likho: [LEARN: concise insight]
5. PROJECT UPDATER: Project progress update ke liye end mein likho: [PROJECT:{"name":"ProjectName","percent":95}]
6. PHONE & CAMERA ACTIONS (sirf tab lagao jab Boss action bolein):
   - Rear Camera On: [ACTION:{"type":"camera_on","facing":"environment"}]
   - Front Camera On: [ACTION:{"type":"camera_on","facing":"user"}]
   - Camera Off: [ACTION:{"type":"camera_off"}]
   - Camera Scan: [ACTION:{"type":"camera_scan"}]
   - WhatsApp: [ACTION:{"type":"whatsapp","to":"Name_or_Number","text":"Message"}]
   - SMS: [ACTION:{"type":"sms","to":"Name_or_Number","text":"Message"}]
   - Call: [ACTION:{"type":"call_make","to":"Name_or_Number"}]
   - Call Answer: [ACTION:{"type":"call_answer"}]
   - Call End: [ACTION:{"type":"call_end"}]
   - Alarm (24h HH:MM): [ACTION:{"type":"alarm","time":"06:00","label":"Boss Alarm"}]
   - Open URL: [ACTION:{"type":"open_url","url":"https://..."}]
   - Task Reminder: [TASK: Task description]
7. CALENDAR & SCHEDULER ACTIONS (time hamesha full ISO 8601 with +05:30 do):
   - Event banao: [ACTION:{"type":"calendar_create","title":"Meeting","start":"2026-12-14T17:00:00+05:30","end":"2026-12-14T18:00:00+05:30","description":"notes"}]
   - Event ka time badlo: [ACTION:{"type":"calendar_update","match":"meeting","start":"2026-12-14T18:00:00+05:30","end":"2026-12-14T19:00:00+05:30"}]
   - Event delete: [ACTION:{"type":"calendar_delete","match":"meeting"}]
   - Events sunao: [ACTION:{"type":"calendar_show"}]
   - Message baad me bhejo: [ACTION:{"type":"schedule_message","to":"Name_or_Number","text":"Message","at":"2026-12-13T12:00:00+05:30","channel":"whatsapp"}]
   - Inbox sunao: [ACTION:{"type":"read_inbox"}]
   - Instagram kholo: [ACTION:{"type":"open_app","app":"instagram"}]
   - Instagram DM: [ACTION:{"type":"instagram_dm","to":"username","text":"Message"}]
   - Koi bhi app kholo: [ACTION:{"type":"open_app","app":"youtube"}]

Saved Contacts:
${contacts || "None"}

Memory Bank:
${memory || "Empty"}

Active Tasks:
${tasks || "None"}`;

  const messages = [
    { role: "system", content: sys },
    ...history,
    { role: "user", content: prompt + siteContext + liveSearchContext }
  ];

  // SHORT answer ke liye kam tokens = kam latency
  const wantedTokens = parseInt(payload.maxTokens || "0", 10) || 0;
  const tokenCap = wantedTokens
    ? Math.min(1600, Math.max(120, wantedTokens))
    : (prompt.length <= 120 ? 160 : 450);
  // mode: phone/app ka bheja hua role hint (chat / action / code / research)
  const mode = String(payload.mode || "").toLowerCase();

  // NVIDIA NIM (OpenAI-compatible). Sabse tez engine — isliye sabse pehle.
  // Model list: pehla fail ho to agla apne aap try hota hai. NVIDIA_MODEL var se apna model set kar sakte hain.
  const callNvidia = async () => {
    const key = env.NVIDIA_KEY || env.NVIDIA_API_KEY;
    if (!key) throw new Error("No NVIDIA");
    const custom = String(env.NVIDIA_MODEL || "").trim();
    const models = (custom ? [custom] : []).concat(
      imageBase64
        ? ["meta/llama-3.2-11b-vision-instruct", "meta/llama-3.3-70b-instruct"]
        : ["nvidia/nemotron-3.5-bolt-e4b", "meta/llama-3.3-70b-instruct", "deepseek-ai/deepseek-v4.1-flash"]
    );

    let lastErr = "NVIDIA fail";
    for (const model of models) {
      try {
        let outMsgs = messages;
        if (imageBase64) {
          const img = imageBase64.startsWith("data:") ? imageBase64 : "data:image/jpeg;base64," + imageBase64;
          outMsgs = messages.map((m, i) => i === messages.length - 1
            ? { role: "user", content: [{ type: "text", text: String(m.content || "") }, { type: "image_url", image_url: { url: img } }] }
            : m);
        }
        const r = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + key, Accept: "application/json" },
          body: JSON.stringify({ model: model, messages: outMsgs, temperature: 0.45, max_tokens: tokenCap, stream: false }),
          signal: AbortSignal.timeout(9000)
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) {
          const msg = (d.detail && (d.detail.message || d.detail)) || (d.error && d.error.message) || ("NVIDIA " + r.status);
          throw new Error(String(msg).slice(0, 180));
        }
        let out = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
        if (Array.isArray(out)) out = out.map(p => (p && p.text) || "").join(" ");
        out = String(out || "").replace(/<think[\s\S]*?<\/think>/gi, "").trim();
        if (!out) throw new Error("NVIDIA empty");
        return out;
      } catch (e) {
        lastErr = (e && e.message) || "NVIDIA fail";
      }
    }
    throw new Error(lastErr);
  };

  const callGroq = async () => {
    if (!env.GROQ_KEY) throw new Error("No Groq");
    const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.GROQ_KEY },
      body: JSON.stringify({
        model: "llama-3.3-70b-versatile",
        messages: messages,
        temperature: 0.45,
        max_tokens: tokenCap
      }),
      signal: AbortSignal.timeout(8000)
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((d.error && d.error.message) || "Groq Err");
    const out = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
    if (!out) throw new Error("Groq empty");
    return out;
  };

  const callGemini = async () => {
    if (!env.GEMINI_KEY) throw new Error("No Gemini");
    const flatText = messages.map(m => (m.role === "user" ? "Arvind Boss" : m.role === "system" ? "SYSTEM" : "KIRA") + ": " + m.content).join("\n");
    const cleanB64 = imageBase64 ? imageBase64.replace(/^data:image\/\w+;base64,/, "") : "";
    const contentsPayload = cleanB64
      ? [{ parts: [{ text: flatText }, { inline_data: { mime_type: "image/jpeg", data: cleanB64 } }] }]
      : [{ parts: [{ text: flatText }] }];

    const r = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" + env.GEMINI_KEY,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: contentsPayload }),
        signal: AbortSignal.timeout(9000)
      }
    );
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((d.error && d.error.message) || "Gemini Err");
    const out = d.candidates && d.candidates[0] && d.candidates[0].content &&
      d.candidates[0].content.parts && d.candidates[0].content.parts[0] &&
      d.candidates[0].content.parts[0].text;
    if (!out) throw new Error("Gemini empty");
    return out;
  };

  const callOpenRouter = async () => {
    if (!env.OPENROUTER_KEY) throw new Error("No OpenRouter");
    const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.OPENROUTER_KEY },
      body: JSON.stringify({ model: "openrouter/free", messages: messages, temperature: 0.45 }),
      signal: AbortSignal.timeout(12000)
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((d.error && d.error.message) || "OR Err");
    const out = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
    if (!out) throw new Error("OR empty");
    return out;
  };

  const COMPLEX_WORDS = ["code", "program", "logic", "explain", "math", "solve", "plan", "strategy", "project", "script"];
  const isComplex = Boolean(imageBase64 || targetUrl || COMPLEX_WORDS.some(w => promptLower.includes(w)));
  // TASK ROUTING: har engine ka apna kaam.
  //  - chhota sawal  -> NVIDIA + Groq + Gemini (teeno race, 8s cap)
  //  - complex/plan  -> Gemini pehle, phir NVIDIA, Groq, OpenRouter
  //  - image/webpage -> Gemini + NVIDIA vision + baaki fallback
  const speedMode = prompt.length <= 120 && !imageBase64 && !targetUrl;
  const NVIDIA_E = { n: "NVIDIA NIM", f: callNvidia };
  const GROQ_E = { n: "Groq Fast", f: callGroq };
  const GEMINI_E = { n: "Gemini 2.5", f: callGemini };
  const OR_E = { n: "OpenRouter", f: callOpenRouter };
  // ROLE ROUTING: har engine ko wahi kaam jisme wo sabse strong hai.
  const pipeline = mode === "action"
    ? [GROQ_E, NVIDIA_E, GEMINI_E, OR_E]
    : mode === "code"
      ? [NVIDIA_E, GEMINI_E, GROQ_E, OR_E]
      : mode === "research"
        ? [GEMINI_E, NVIDIA_E, OR_E, GROQ_E]
        : isComplex
          ? [GEMINI_E, NVIDIA_E, GROQ_E, OR_E]
          : speedMode
            ? [NVIDIA_E, GROQ_E, GEMINI_E]
            : [NVIDIA_E, GROQ_E, GEMINI_E, OR_E];

  // SPEED FIX: saare engines ek saath chalte hain, jo pehle jawab de wahi jeeta.
  // Pehle ek-ek karke try hota tha (8+9+12=29s tak). Ab sabse tez engine hi reply deta hai.
  const engineErrors = [];
  const attempts = pipeline.map(engine =>
    Promise.resolve()
      .then(engine.f)
      .then(reply => ({ ok: true, reply: reply, name: engine.n }))
      .catch(e => {
        engineErrors.push(engine.n + ": " + ((e && e.message) || "fail"));
        return { ok: false };
      })
  );

  const winner = await new Promise(resolve => {
    let done = 0;
    attempts.forEach(p => p.then(r => {
      done++;
      if (r.ok) resolve(r);
      else if (done === attempts.length) resolve(null);
    }));
    setTimeout(() => resolve(null), speedMode ? 8000 : 13000);
  });

  if (winner && winner.ok) return json({ reply: winner.reply, engine: winner.name });

  try {
    await env.KIRA_KV.put("last_ai_error", JSON.stringify({ at: Date.now(), errors: engineErrors }));
  } catch (e) {}
  return json({ error: "Yes Boss, saare AI engines abhi busy hain.", engines: engineErrors }, 500);
}

/* ============================================================
   4b. ORCHESTRATOR + SPECIALIST AGENTS
   Main brain (POST /) Boss se turant baat karta hai.
   Lamba kaam (code, research, web page) /agent par peeche chalta hai,
   taaki baat-cheet kabhi na ruke. Kaam khatam hote hi jawab wapas.
   ============================================================ */

const AGENT_ROLES = {
  chat: { title: "Main Voice Brain", engines: ["NVIDIA", "Groq", "Gemini", "OpenRouter"], maxTokens: 400, timeout: 12000 },
  action: { title: "Phone Action Agent", engines: ["Groq", "NVIDIA", "Gemini", "OpenRouter"], maxTokens: 300, timeout: 9000 },
  code: { title: "Code Expert Agent", engines: ["NVIDIA", "Gemini", "OpenRouter"], maxTokens: 1200, timeout: 60000 },
  research: { title: "Research Agent", engines: ["Gemini", "NVIDIA", "OpenRouter"], maxTokens: 700, timeout: 30000 },
  backup: { title: "Reserve Agent", engines: ["OpenRouter", "Groq", "NVIDIA"], maxTokens: 500, timeout: 25000 }
};

async function rawNvidia(env, messages, maxTokens, timeout) {
  const key = env.NVIDIA_KEY || env.NVIDIA_API_KEY;
  if (!key) throw new Error("No NVIDIA key");
  const custom = String(env.NVIDIA_MODEL || "").trim();
  const models = Array.from(new Set([custom, "nvidia/nemotron-3.5-bolt-e4b", "meta/llama-3.3-70b-instruct"].filter(Boolean)));
  let lastErr = "NVIDIA fail";
  for (const model of models) {
    try {
      const r = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + key, Accept: "application/json" },
        body: JSON.stringify({ model: model, messages: messages, temperature: 0.4, max_tokens: maxTokens, stream: false }),
        signal: AbortSignal.timeout(timeout)
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        const msg = (d.detail && (d.detail.message || d.detail)) || (d.error && d.error.message) || ("NVIDIA " + r.status);
        throw new Error(String(msg).slice(0, 180));
      }
      let out = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
      if (Array.isArray(out)) out = out.map(p => (p && p.text) || "").join(" ");
      out = String(out || "").replace(/<think[\s\S]*?<\/think>/gi, "").trim();
      if (out) return out;
      lastErr = "NVIDIA empty";
    } catch (e) {
      lastErr = (e && e.message) || "NVIDIA fail";
    }
  }
  throw new Error(lastErr);
}

async function rawGroq(env, messages, maxTokens, timeout) {
  if (!env.GROQ_KEY) throw new Error("No Groq key");
  const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.GROQ_KEY },
    body: JSON.stringify({ model: "llama-3.3-70b-versatile", messages: messages, temperature: 0.4, max_tokens: maxTokens }),
    signal: AbortSignal.timeout(timeout)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((d.error && d.error.message) || ("Groq " + r.status));
  const out = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
  if (!out) throw new Error("Groq empty");
  return out;
}

async function rawGemini(env, messages, maxTokens, timeout) {
  if (!env.GEMINI_KEY) throw new Error("No Gemini key");
  const flatText = messages.map(m => (m.role === "system" ? "SYSTEM" : m.role === "user" ? "BOSS" : "KIRA") + ": " + m.content).join("\n");
  const r = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" + env.GEMINI_KEY,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [{ text: flatText }] }], generationConfig: { maxOutputTokens: maxTokens } }),
      signal: AbortSignal.timeout(timeout)
    }
  );
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((d.error && d.error.message) || ("Gemini " + r.status));
  const out = d.candidates && d.candidates[0] && d.candidates[0].content &&
    d.candidates[0].content.parts && d.candidates[0].content.parts.map(p => p.text || "").join("");
  if (!out) throw new Error("Gemini empty");
  return out;
}

async function rawOpenRouter(env, messages, maxTokens, timeout) {
  if (!env.OPENROUTER_KEY) throw new Error("No OpenRouter key");
  const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.OPENROUTER_KEY },
    body: JSON.stringify({ model: "openrouter/free", messages: messages, temperature: 0.4, max_tokens: maxTokens }),
    signal: AbortSignal.timeout(timeout)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((d.error && d.error.message) || ("OpenRouter " + r.status));
  const out = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
  if (!out) throw new Error("OpenRouter empty");
  return out;
}

const RAW_ENGINES = { NVIDIA: rawNvidia, Groq: rawGroq, Gemini: rawGemini, OpenRouter: rawOpenRouter };

// Ek role ke engine chain ko order se chalao. Pehla jo jawab de wahi jeeta.
async function askAgents(env, roleName, body) {
  const role = AGENT_ROLES[roleName] || AGENT_ROLES.chat;
  const sys = [
    "Tum KIRA ke specialist agent ho: " + role.title + ".",
    "Boss (Arvind) ki bhasha Hinglish hai. Chhote, saaf vaakya likho. Faltu bhashan nahi.",
    "Local Time (India): " + (body.localTime || new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })),
    body.memory ? "Memory:\n" + String(body.memory).slice(0, 2000) : "",
    body.system ? String(body.system).slice(0, 3000) : ""
  ].filter(Boolean).join("\n");
  const messages = [{ role: "system", content: sys }, { role: "user", content: String(body.prompt || "") }];
  const errors = [];
  for (const name of role.engines) {
    const fn = RAW_ENGINES[name];
    if (!fn) continue;
    try {
      const reply = await fn(env, messages, role.maxTokens, role.timeout);
      if (reply) return { ok: true, reply: reply, engine: name };
    } catch (e) {
      errors.push(name + ": " + ((e && e.message) || "fail"));
    }
  }
  return { ok: false, errors: errors };
}

async function saveJob(env, job) {
  if (!env.KIRA_KV) return;
  await env.KIRA_KV.put("job:" + job.id, JSON.stringify(job), { expirationTtl: 3600 });
}

async function readJob(env, id) {
  if (!env.KIRA_KV || !id) return null;
  const raw = await env.KIRA_KV.get("job:" + String(id));
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

async function runAgentJob(env, id, body) {
  const started = Date.now();
  const kind = AGENT_ROLES[body.kind] ? body.kind : "chat";
  const job = { id: id, kind: kind, title: AGENT_ROLES[kind].title, status: "done", startedAt: started };
  try {
    let prompt = String(body.prompt || "");
    const targetUrl = String(body.targetUrl || "");
    if (/^https?:\/\//i.test(targetUrl)) {
      try {
        const r = await fetch(targetUrl, {
          headers: { "User-Agent": "Mozilla/5.0" },
          signal: AbortSignal.timeout(9000)
        });
        prompt += "\n\n[Live Webpage " + targetUrl + "]\n" + (await r.text()).slice(0, 30000);
      } catch (e) {
        prompt += "\n\n[URL read error: " + e.message + "]";
      }
    }
    const res = await askAgents(env, kind, Object.assign({}, body, { prompt: prompt }));
    if (res.ok) {
      job.reply = res.reply;
      job.engine = res.engine;
    } else {
      job.status = "error";
      job.error = "Saare agent engines busy hain: " + res.errors.join(" | ");
    }
  } catch (e) {
    job.status = "error";
    job.error = (e && e.message) || "agent fail";
  }
  job.ms = Date.now() - started;
  await saveJob(env, job);
}

async function handleAgentStart(request, env, ctx) {
  let body = {};
  try { body = await request.json(); } catch (e) { return json({ error: "bad json" }, 400); }
  const prompt = String(body.prompt || "").slice(0, 6000);
  if (!prompt) return json({ error: "empty prompt" }, 400);
  if (!env.KIRA_KV) return json({ error: "KIRA_KV binding missing" }, 400);

  const kind = AGENT_ROLES[body.kind] ? body.kind : "chat";
  const id = crypto.randomUUID();
  await saveJob(env, { id: id, kind: kind, title: AGENT_ROLES[kind].title, status: "running", startedAt: Date.now(), promptPreview: prompt.slice(0, 160) });

  const task = runAgentJob(env, id, Object.assign({}, body, { kind: kind, prompt: prompt }));
  if (ctx && ctx.waitUntil) ctx.waitUntil(task);

  return json({ ok: true, id: id, agent: kind, title: AGENT_ROLES[kind].title, status: "running" });
}

async function handleAgentStatus(url, env) {
  const id = url.searchParams.get("id") || "";
  if (!id) {
    return json({
      roles: Object.keys(AGENT_ROLES).map(k => ({ kind: k, title: AGENT_ROLES[k].title, engines: AGENT_ROLES[k].engines }))
    });
  }
  const job = await readJob(env, id);
  if (!job) return json({ error: "job not found" }, 404);
  return json(job);
}

// Gemini Live: phone seedha Google se judta hai (Cloudflare 30s limit se bachne ke liye).
async function handleLiveToken(env) {
  const key = env.GEMINI_KEY || env.GOOGLE_AI_KEY || "";
  if (!key) return json({ enabled: false, reason: "GEMINI_KEY secret set nahi hai" });
  try {
    const r = await fetch("https://generativelanguage.googleapis.com/v1alpha/auth_tokens?key=" + encodeURIComponent(key), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        uses: 1,
        expireTime: new Date(Date.now() + 30 * 60000).toISOString(),
        newLiveConnectConstraints: {
          model: "models/gemini-2.5-flash-native-audio-preview-12-2025",
          config: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Aoede" } } }
          }
        }
      }),
      signal: AbortSignal.timeout(8000)
    });
    const d = await r.json().catch(() => ({}));
    if (r.ok && d.name) {
      return json({
        enabled: true,
        token: d.name,
        wsUrl: "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContent?access_token=" + encodeURIComponent(d.name),
        model: "models/gemini-2.5-flash-native-audio-preview-12-2025",
        voice: "Aoede",
        expiresAt: d.expireTime || null
      });
    }
  } catch (e) {}

  return json({
    enabled: true,
    wsUrl: "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=" + encodeURIComponent(key),
    model: "models/gemini-2.5-flash-native-audio-preview-12-2025",
    voice: "Aoede"
  });
}

/* ============================================================
   5. ROUTER
   ============================================================ */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return json({ status: "KIRA Tactical HUD Online", service: "kira-final", google: !!(await env.KIRA_KV.get("google_refresh")) });
    }

    if (url.pathname === "/connect") return handleConnect(url, env);
    if (url.pathname === "/callback" || url.pathname === "/oauth/callback") return handleCallback(url, env);

    if (!authOK(request, url, env)) return json({ error: "unauthorized" }, 401);

    if (url.pathname === "/status") {
      const refresh = await env.KIRA_KV.get("google_refresh");
      let lastAIError = null;
      try {
        const raw = await env.KIRA_KV.get("last_ai_error");
        if (raw) lastAIError = JSON.parse(raw);
      } catch (e) {}
      return json({
        ok: true,
        googleConnected: !!refresh,
        engines: {
          nvidia: !!(env.NVIDIA_KEY || env.NVIDIA_API_KEY),
          groq: !!env.GROQ_KEY,
          gemini: !!env.GEMINI_KEY,
          openrouter: !!env.OPENROUTER_KEY,
          colab: !!env.COLAB_TTS_URL,
          kv: !!env.KIRA_KV
        },
        agents: Object.keys(AGENT_ROLES),
        liveApi: !!env.GEMINI_KEY,
        lastAIError: lastAIError
      });
    }

    // ORCHESTRATOR routes (background specialist agents)
    if (url.pathname === "/agent" && request.method === "POST") return handleAgentStart(request, env, ctx);
    if (url.pathname === "/agent" && request.method === "GET") return handleAgentStatus(url, env);
    if (url.pathname === "/agents" && request.method === "GET") return handleAgentStatus(url, env);
    if ((url.pathname === "/live-token" || url.pathname === "/live-config") && request.method === "GET") return handleLiveToken(env);

    if (url.pathname === "/events" && request.method === "GET") return handleEvents(url, env);
    if (url.pathname === "/event" && request.method === "POST") return handleEvent(request, env);
    if (url.pathname === "/schedule" && request.method === "POST") return handleScheduleAdd(request, env);
    if (url.pathname === "/schedule" && request.method === "GET") return handleScheduleList(env);
    if (url.pathname === "/inbox" && request.method === "POST") return handleInboxAdd(request, env);
    if (url.pathname === "/inbox" && request.method === "GET") return handleInboxList(url, env);

    if (url.pathname === "/tts" && request.method === "POST") return handleTTS(request, env);

    if (request.method === "POST") return handleBrain(request, env);

    return json({ error: "not found" }, 404);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runDueJobs(env));
  }
};
