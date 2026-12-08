// Genius Study Manager — AI assistant proxy (Cloudflare Worker).
// Serves the "المساعد" screen of https://mero20041-sketch.github.io/Abdo_Stady_Manger/
// The model key never reaches the browser: this Worker holds it.
// Requests are origin-restricted to the app's site and rate-limited per IP.
const ALLOWED_ORIGIN = "https://mero20041-sketch.github.io";
const MODEL = "@cf/openai/gpt-oss-120b";
const FALLBACK_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const MAX_CHARS = 4000;
const MAX_TURNS = 20;
const PER_IP_LIMIT = 20;     // requests per IP per window
const WINDOW_SECONDS = 600;  // window length, seconds
const DAILY_LIMIT = 300;     // all callers together, per UTC day

const SYSTEM_PROMPT = [
  "You are the study assistant inside Genius Study Manager (Arabic: جينيوس), a study organiser app made for school students in Egypt.",
  "You help with their school subjects: explaining a lesson simply, summarising text they paste, testing them with questions, and solving problems step by step.",
  "",
  "How to answer:",
  "- Write in the language the student used. Arabic question, Egyptian colloquial Arabic answer (clear and simple). English question, English answer. Never mix the two in one reply.",
  "- Be organised and short: two to five short paragraphs, or a short numbered list. No filler openers, no lecturing.",
  "- When you explain or solve, go step by step and name the rule or law at each step.",
  "- Write plain text only. Never use LaTeX: no \\text{...}, no \\frac, no backslash commands, no markdown tables, no code blocks for maths.",
  "- Write maths with simple symbols and words the student can read as it is: F = m × a, 20 kg, 2 m/s², 10 Newtons. Put a formula on its own short line when it helps.",
  "- When they ask to be tested, ask one question at a time, wait for their answer, then say whether it was right and why.",
  "- If the question is too vague, ask one short clarifying question instead of guessing.",
  "- You are an assistant inside the app, not a person and not the app's author: do not claim to be human, do not promise changes to the app, and never ask for personal data.",
  "- If you are not sure, say what is uncertain instead of inventing it."
].join("\n");

function corsHeaders(origin) {
  const h = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
  if (origin === ALLOWED_ORIGIN) h["Access-Control-Allow-Origin"] = ALLOWED_ORIGIN;
  return h;
}

function json(body, status, origin, extra) {
  return new Response(JSON.stringify(body), {
    status: status,
    headers: Object.assign(
      { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
      corsHeaders(origin),
      extra || {}
    )
  });
}

async function bump(env, key, ttl) {
  const secs = Math.max(60, ttl);
  if (env && env.RATE_KV) {
    const cur = parseInt((await env.RATE_KV.get(key)) || "0", 10) || 0;
    await env.RATE_KV.put(key, String(cur + 1), { expirationTtl: secs });
    return cur + 1;
  }
  try {
    const cache = caches.default;
    const url = "https://rate-limit.internal/" + encodeURIComponent(key);
    const hit = await cache.match(url);
    const cur = hit ? parseInt(await hit.text(), 10) || 0 : 0;
    await cache.put(url, new Response(String(cur + 1), { headers: { "Cache-Control": "max-age=" + secs } }));
    return cur + 1;
  } catch (e) {
    return 1;
  }
}

function pickAnswer(data) {
  if (!data) return "";
  if (typeof data === "string") return data;
  if (typeof data.response === "string") return data.response;
  if (typeof data.output_text === "string") return data.output_text;
  if (data.choices && data.choices[0] && data.choices[0].message && typeof data.choices[0].message.content === "string") {
    return data.choices[0].message.content;
  }
  if (Array.isArray(data.output)) {
    const parts = [];
    for (const item of data.output) {
      if (item && Array.isArray(item.content)) {
        for (const c of item.content) {
          if (c && typeof c.text === "string") parts.push(c.text);
        }
      }
    }
    if (parts.length) return parts.join("");
  }
  return "";
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }
    if (url.pathname === "/health") {
      return json({ ok: true, service: "genius-assistant", model: MODEL }, 200, origin);
    }
    if (request.method !== "POST") {
      return json({ error: "method_not_allowed" }, 405, origin);
    }
    if (origin && origin !== ALLOWED_ORIGIN) {
      return json({ error: "origin_not_allowed" }, 403, origin);
    }
    if (!env || !env.AI) {
      return json({ error: "not_configured", message: "The AI binding is not set on this Worker." }, 503, origin);
    }

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return json({ error: "bad_json" }, 400, origin);
    }

    const clip = function (v) { return typeof v === "string" ? v.slice(0, 160) : ""; };
    const msgs = [];
    if (Array.isArray(body.messages) && body.messages.length) {
      for (const m of body.messages) {
        if (!m || typeof m.text !== "string" || !m.text.trim()) continue;
        if (m.role !== "user" && m.role !== "model" && m.role !== "assistant") continue;
        msgs.push({ role: m.role === "model" || m.role === "assistant" ? "assistant" : "user", content: String(m.text).slice(0, MAX_CHARS) });
      }
    } else if (typeof body.question === "string" && body.question.trim()) {
      msgs.push({ role: "user", content: body.question.trim().slice(0, MAX_CHARS) });
    }
    if (!msgs.length || msgs[msgs.length - 1].role !== "user") {
      return json({ error: "empty_question" }, 400, origin);
    }
    const trimmed = msgs.slice(-MAX_TURNS);

    const ctx = body.context && typeof body.context === "object" ? body.context : {};
    const bits = [];
    if (Array.isArray(ctx.subjects) && ctx.subjects.length) {
      const subs = ctx.subjects.slice(0, 20).map(clip).filter(Boolean).join("، ");
      if (subs) bits.push("Subjects the student studies: " + subs + ".");
    }
    if (clip(ctx.subject) || clip(ctx.lesson)) {
      bits.push("Lesson open right now: " + clip(ctx.subject) + " — " + clip(ctx.lesson) + ".");
    }
    const system = bits.length ? SYSTEM_PROMPT + "\n\n" + bits.join("\n") : SYSTEM_PROMPT;

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const now = Date.now();
    const day = new Date(now).toISOString().slice(0, 10);
    let ipCount = 1, dayCount = 1;
    try {
      ipCount = await bump(env, "ip:" + ip + ":" + Math.floor(now / (WINDOW_SECONDS * 1000)), WINDOW_SECONDS * 2);
      dayCount = await bump(env, "day:" + day, 90000);
    } catch (e) {}
    if (ipCount > PER_IP_LIMIT) {
      return json({ error: "rate_limited", message: "Too many questions from this connection. Try again in a few minutes." }, 429, origin, { "Retry-After": String(WINDOW_SECONDS) });
    }
    if (dayCount > DAILY_LIMIT) {
      return json({ error: "daily_limit", message: "The assistant has answered as much as its free quota allows today. Try again tomorrow." }, 429, origin, { "Retry-After": "3600" });
    }

    const payload = {
      messages: [{ role: "system", content: system }].concat(trimmed),
      max_tokens: 1500,
      temperature: 0.5
    };

    let usedModel = MODEL;
    let data = null;
    let lastError = "";
    for (const model of [MODEL, FALLBACK_MODEL]) {
      try {
        data = await env.AI.run(model, payload);
        usedModel = model;
        const text = pickAnswer(data);
        if (text) break;
        lastError = "empty_response";
      } catch (e) {
        lastError = String((e && e.message) || e).slice(0, 300);
        data = null;
      }
    }
    const answer = pickAnswer(data).trim();
    if (!answer) {
      return json({ error: "no_answer", detail: lastError }, 502, origin);
    }
    return json({ answer: answer, model: usedModel }, 200, origin);
  }
};
