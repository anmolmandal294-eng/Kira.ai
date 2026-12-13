/**
 * KIRA — FINAL WORKER (TTS + 4-Engine AI Brain + Live WS Config + Google Calendar + Scheduler + Inbox)
 * Engines: Groq + NVIDIA NIM + Gemini 2.5 Flash + OpenRouter
 * All original routes and actions preserved 100%.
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
   1. TTS — female voice (Colab XTTS -> Google Hindi -> Groq Celeste)
   ============================================================ */

function cleanSpaces(str) {
  return String(str || "").split(/\s+/).join(" ").trim();
}

function sanitizeTTSText(str) {
  const badChars = ["<", ">", "&", "\"", "'", "#", "*", "`"];
  let s = String(str || "");
  for (let i = 0; i < badChars.length; i++) {
    s = s.split(badChars[i]).join(" ");
  }
  return cleanSpaces(s).slice(0, 320);
}

function splitForTTS(text, size) {
  const clean = cleanSpaces(text);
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
    const cleanText = sanitizeTTSText(body.text);
    if (!cleanText) throw new Error("Empty text");

    let colabUrl = String(body.colabUrl || env.COLAB_TTS_URL || "").trim();
    while (colabUrl.endsWith("/")) colabUrl = colabUrl.slice(0, -1);
    const colabKey = body.colabKey || env.COLAB_TTS_KEY || "";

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
          signal: AbortSignal.timeout(9000)
        });
        if (cRes.ok) {
          return new Response(cRes.body, {
            headers: { ...CORS, "Content-Type": "audio/wav", "X-Voice-Source": "Colab-XTTS-Clone", "Cache-Control": "no-store" }
          });
        }
      } catch (e) {}
    }

    try {
      const audio = await googleTTS(cleanText);
      if (audio) {
        return new Response(audio, {
          headers: { ...CORS, "Content-Type": "audio/mpeg", "X-Voice-Source": "Hindi-Female-Neural", "Cache-Control": "no-store" }
        });
      }
    } catch (e) {}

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
  if (!env.KIRA_KV) return null;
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
  if (!env.KIRA_KV) return html("KIRA_KV binding missing hai.");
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
  if (!env.KIRA_KV) return html("KIRA_KV binding missing hai.");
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
  if (!env.KIRA_KV) return [];
  const raw = await env.KIRA_KV.get(key);
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}

async function handleScheduleAdd(request, env) {
  if (!env.KIRA_KV) return json({ error: "KIRA_KV missing" }, 500);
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
  if (!env.KIRA_KV) return;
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
   4. AI BRAIN (4-Engine Pipeline: Groq + NVIDIA NIM + Gemini 2.5 + OpenRouter)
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

function stripBase64Header(b64) {
  const s = String(b64 || "");
  const idx = s.indexOf("base64,");
  return idx !== -1 ? s.slice(idx + 7) : s;
}

function buildSystemPrompt(localTime, telemetry, projects, calendar, inbox, contacts, memory, tasks) {
  const rules = [
    "Tum KIRA ho - Arvind Boss ki professional, sharp aur intelligent personal female executive assistant.",
    "Current Local Time (India): " + localTime,
    "Live HUD Telemetry: " + telemetry,
    "Active Project Progress: " + projects,
    "Upcoming Google Calendar Events:\n" + buildCalendarBlock(calendar),
    "Calls & Messages Inbox:\n" + buildInboxBlock(inbox),
    "Mandatory Rules:",
    "1. Har jawab ki shuruat Yes Boss ya Haan Boss se karo.",
    "2. Natural, composed female assistant ki tarah baat karo. Normal sawal ka jawab 1-2 chhote sentences mein do.",
    "3. Self-learning insight ke liye end mein likho: [LEARN: insight]",
    "4. Project progress ke liye end mein likho: [PROJECT:{\"name\":\"ProjectName\",\"percent\":95}]",
    "5. Phone & Camera Actions (sirf jab Boss bolein):",
    "- Rear Camera On: [ACTION:{\"type\":\"camera_on\",\"facing\":\"environment\"}]",
    "- Front Camera On: [ACTION:{\"type\":\"camera_on\",\"facing\":\"user\"}]",
    "- Camera Off: [ACTION:{\"type\":\"camera_off\"}]",
    "- Camera Scan: [ACTION:{\"type\":\"camera_scan\"}]",
    "- WhatsApp: [ACTION:{\"type\":\"whatsapp\",\"to\":\"Name_or_Number\",\"text\":\"Message\"}]",
    "- SMS: [ACTION:{\"type\":\"sms\",\"to\":\"Name_or_Number\",\"text\":\"Message\"}]",
    "- Call: [ACTION:{\"type\":\"call_make\",\"to\":\"Name_or_Number\"}]",
    "- Call Answer: [ACTION:{\"type\":\"call_answer\"}]",
    "- Call End: [ACTION:{\"type\":\"call_end\"}]",
    "- Alarm: [ACTION:{\"type\":\"alarm\",\"time\":\"06:00\",\"label\":\"Boss Alarm\"}]",
    "- Open URL: [ACTION:{\"type\":\"open_url\",\"url\":\"https://...\"}]",
    "- Task Reminder: [TASK: Task description]",
    "6. Calendar & Scheduler Actions (ISO 8601 +05:30):",
    "- Create: [ACTION:{\"type\":\"calendar_create\",\"title\":\"Meeting\",\"start\":\"2026-12-14T17:00:00+05:30\",\"end\":\"2026-12-14T18:00:00+05:30\",\"description\":\"notes\"}]",
    "- Update: [ACTION:{\"type\":\"calendar_update\",\"match\":\"meeting\",\"start\":\"2026-12-14T18:00:00+05:30\",\"end\":\"2026-12-14T19:00:00+05:30\"}]",
    "- Delete: [ACTION:{\"type\":\"calendar_delete\",\"match\":\"meeting\"}]",
    "- Show: [ACTION:{\"type\":\"calendar_show\"}]",
    "- Schedule Msg: [ACTION:{\"type\":\"schedule_message\",\"to\":\"Name_or_Number\",\"text\":\"Message\",\"at\":\"2026-12-13T12:00:00+05:30\",\"channel\":\"whatsapp\"}]",
    "- Read Inbox: [ACTION:{\"type\":\"read_inbox\"}]",
    "- Open App: [ACTION:{\"type\":\"open_app\",\"app\":\"instagram\"}]",
    "- Instagram DM: [ACTION:{\"type\":\"instagram_dm\",\"to\":\"username\",\"text\":\"Message\"}]",
    "Saved Contacts: " + (contacts || "None"),
    "Memory Bank: " + (memory || "Empty"),
    "Active Tasks: " + (tasks || "None")
  ];
  return rules.join("\n");
}

async function handleBrain(request, env) {
  let payload = {};
  try { payload = await request.json(); } catch (e) { return json({ error: "bad json" }, 400); }

  const prompt = String(payload.prompt || "").slice(0, 4000);
  if (!prompt) return json({ error: "empty prompt" }, 400);

  const history = Array.isArray(payload.history) ? payload.history.slice(-8) : [];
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
  const liveWords = ["news", "aaj", "today", "weather", "mausam", "score", "price", "latest", "kaun hai", "kya hai", "who is", "what is", "2026"];
  const needsLiveInfo = liveWords.some(w => promptLower.includes(w));
  if (needsLiveInfo && !imageBase64) {
    try {
      const q = encodeURIComponent(prompt.slice(0, 120));
      const sRes = await fetch("https://api.duckduckgo.com/?q=" + q + "&format=json&no_html=1&skip_disambig=1", {
        signal: AbortSignal.timeout(7000)
      });
      const sData = await sRes.json();
      const snippet = sData.AbstractText || (sData.RelatedTopics && sData.RelatedTopics[0] && sData.RelatedTopics[0].Text) || "";
      if (snippet) liveSearchContext = "\n\n[Live Web Fact]: " + snippet;
    } catch (e) {}
  }

  const sys = buildSystemPrompt(
    localTime,
    telemetry,
    projects,
    payload.calendar,
    payload.inbox,
    contacts,
    memory,
    tasks
  );

  const messages = [
    { role: "system", content: sys },
    ...history,
    { role: "user", content: prompt + siteContext + liveSearchContext }
  ];

  // Engine 1: Groq (Ultra-fast action & short voice responses)
  const callGroq = async () => {
    if (!env.GROQ_KEY) throw new Error("No Groq");
    const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.GROQ_KEY },
      body: JSON.stringify({
        model: "llama-3.3-70b-versatile",
        messages: messages,
        temperature: 0.45,
        max_tokens: 650
      }),
      signal: AbortSignal.timeout(15000)
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((d.error && d.error.message) || "Groq Err");
    const out = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
    if (!out) throw new Error("Groq empty");
    return out;
  };

  // Engine 2: NVIDIA NIM (Heavy coding, review & logic specialist)
  const callNvidia = async () => {
    if (!env.NVIDIA_KEY) throw new Error("No NVIDIA");
    const r = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.NVIDIA_KEY },
      body: JSON.stringify({
        model: "meta/llama-3.3-70b-instruct",
        messages: messages,
        temperature: 0.4,
        max_tokens: 1200
      }),
      signal: AbortSignal.timeout(18000)
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((d.error && d.error.message) || "NVIDIA Err");
    const out = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
    if (!out) throw new Error("NVIDIA empty");
    return out;
  };

  // Engine 3: Google Gemini 2.5 Flash (Vision, multimodal & complex reasoning)
  const callGemini = async () => {
    if (!env.GEMINI_KEY) throw new Error("No Gemini");
    const flatText = messages.map(m => (m.role === "user" ? "Arvind Boss" : m.role === "system" ? "SYSTEM" : "KIRA") + ": " + m.content).join("\n");
    const cleanB64 = stripBase64Header(imageBase64);
    const contentsPayload = cleanB64
      ? [{ parts: [{ text: flatText }, { inline_data: { mime_type: "image/jpeg", data: cleanB64 } }] }]
      : [{ parts: [{ text: flatText }] }];

    const r = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" + env.GEMINI_KEY,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: contentsPayload }),
        signal: AbortSignal.timeout(20000)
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

  // Engine 4: OpenRouter (Universal reserve backup)
  const callOpenRouter = async () => {
    if (!env.OPENROUTER_KEY) throw new Error("No OpenRouter");
    const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.OPENROUTER_KEY },
      body: JSON.stringify({ model: "openrouter/free", messages: messages, temperature: 0.45 }),
      signal: AbortSignal.timeout(20000)
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((d.error && d.error.message) || "OR Err");
    const out = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
    if (!out) throw new Error("OR empty");
    return out;
  };

  // Smart Role Routing:
  // - Vision/Camera -> Gemini 2.5 first
  // - Coding/Review/URL -> NVIDIA NIM & Gemini 2.5 first
  // - Fast Voice & Phone Actions -> Groq first, then NVIDIA NIM
  const codeWords = ["code", "program", "bug", "error", "fix", "review", "html", "css", "js", "script", "function", "api"];
  const isVision = Boolean(imageBase64);
  const isCodeOrWeb = Boolean(targetUrl || codeWords.some(w => promptLower.includes(w)));

  let pipeline;
  if (isVision) {
    pipeline = [
      { n: "Gemini 2.5 Vision", f: callGemini },
      { n: "Groq Fast", f: callGroq },
      { n: "NVIDIA NIM", f: callNvidia },
      { n: "OpenRouter", f: callOpenRouter }
    ];
  } else if (isCodeOrWeb) {
    pipeline = [
      { n: "NVIDIA NIM Code", f: callNvidia },
      { n: "Gemini 2.5", f: callGemini },
      { n: "Groq Fast", f: callGroq },
      { n: "OpenRouter", f: callOpenRouter }
    ];
  } else {
    pipeline = [
      { n: "Groq Fast", f: callGroq },
      { n: "NVIDIA NIM", f: callNvidia },
      { n: "Gemini 2.5", f: callGemini },
      { n: "OpenRouter", f: callOpenRouter }
    ];
  }

  for (const engine of pipeline) {
    try {
      const reply = await engine.f();
      return json({ reply: reply, engine: engine.n });
    } catch (e) {}
  }
  return json({ error: "Yes Boss, saare AI engines abhi busy hain." }, 500);
}

/* ============================================================
   5. LIVE AUDIO STREAM HELPER (Returns secure key for direct Gemini Live WS)
   ============================================================ */

function handleLiveConfig(env) {
  if (!env.GEMINI_KEY) {
    return json({ ok: false, error: "GEMINI_KEY missing" }, 400);
  }
  return json({
    ok: true,
    wsUrl: "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=" + env.GEMINI_KEY,
    model: "models/gemini-2.5-flash-native-audio-preview-12-2025",
    voice: "Aoede"
  });
}

/* ============================================================
   6. ROUTER
   ============================================================ */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      const hasGoogle = env.KIRA_KV ? !!(await env.KIRA_KV.get("google_refresh")) : false;
      return json({
        status: "KIRA Tactical HUD Online",
        service: "kira-final",
        engines: ["Groq", "NVIDIA-NIM", "Gemini-2.5", "OpenRouter"],
        liveAudioReady: !!env.GEMINI_KEY,
        google: hasGoogle
      });
    }

    if (url.pathname === "/connect") return handleConnect(url, env);
    if (url.pathname === "/callback" || url.pathname === "/oauth/callback") return handleCallback(url, env);

    if (!authOK(request, url, env)) return json({ error: "unauthorized" }, 401);

    if (url.pathname === "/live-config" && request.method === "GET") {
      return handleLiveConfig(env);
    }

    if (url.pathname === "/status") {
      const refresh = env.KIRA_KV ? await env.KIRA_KV.get("google_refresh") : null;
      return json({ ok: true, googleConnected: !!refresh });
    }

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
