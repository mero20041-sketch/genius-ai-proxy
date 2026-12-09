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

// ── Daily flashcard route (/card) ───────────────────────────────────────────
const CARD_SYSTEM = [
  "You write one study flashcard at a time for a secondary-school student in Egypt (Thanaweya Amma level).",
  "The card teaches one real scientific term, law, process or fact worth knowing: physics, chemistry, biology, geology or maths.",
  "",
  "Write the card in clear Modern Standard Arabic that a school student reads easily.",
  "Keep the scientific term in Arabic and put the English name or the formula in brackets when it helps, for example: قانون أوم (Ohm's law: V = I \u00d7 R).",
  "",
  "Return ONLY a JSON object. No code fences, no commentary, nothing before or after it. Exactly these five keys:",
  '{"term": "the term, law or process, short", "definition": "two or three short sentences explaining it simply and correctly", "question": "one short question that checks understanding", "answer": "the answer in one or two short sentences", "subject": "one of: \u0641\u064a\u0632\u064a\u0627\u0621\u060c \u0643\u064a\u0645\u064a\u0627\u0621\u060c \u0623\u062d\u064a\u0627\u0621\u060c \u0631\u064a\u0627\u0636\u064a\u0627\u062a\u060c \u062c\u064a\u0648\u0644\u0648\u062c\u064a\u0627\u060c \u0639\u0644\u0648\u0645"}',
  "",
  "Rules:",
  "- The definition must be correct, self-contained, and free of LaTeX or backslash commands. Write symbols plainly: V = I \u00d7 R.",
  "- The question must be answerable from the definition without giving the answer away.",
  "- Rotate between subjects; do not default to Ohm's law or photosynthesis every time.",
  "- Never ask for or mention personal data.",
  "- If the student names a term, the card must be about that term."
].join("\n");

function cleanField(v, max) {
  return typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

function parseCard(text) {
  if (!text) return null;
  let s = String(text).trim();
  s = s.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  let obj;
  try { obj = JSON.parse(s.slice(a, b + 1)); } catch (e) { return null; }
  const card = {
    term: cleanField(obj.term, 120),
    definition: cleanField(obj.definition, 900),
    question: cleanField(obj.question, 300),
    answer: cleanField(obj.answer, 600),
    subject: cleanField(obj.subject, 40)
  };
  if (!card.term || !card.definition) return null;
  return card;
}

async function callModel(env, messages, maxTokens, temperature) {
  let lastError = "";
  for (const model of [MODEL, FALLBACK_MODEL]) {
    try {
      const data = await env.AI.run(model, { messages: messages, max_tokens: maxTokens, temperature: temperature });
      const text = pickAnswer(data);
      if (text && text.trim()) return { text: text.trim(), model: model, error: "" };
      lastError = "empty_response";
    } catch (e) {
      lastError = String((e && e.message) || e).slice(0, 300);
    }
  }
  return { text: "", model: MODEL, error: lastError };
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

    if (url.pathname === "/card" || url.pathname === "/card/") {
      const cardIp = request.headers.get("CF-Connecting-IP") || "unknown";
      const cardNow = Date.now();
      const cardDay = new Date(cardNow).toISOString().slice(0, 10);
      let ipCount = 1, dayCount = 1;
      try {
        ipCount = await bump(env, "ip:" + cardIp + ":" + Math.floor(cardNow / (WINDOW_SECONDS * 1000)), WINDOW_SECONDS * 2);
        dayCount = await bump(env, "day:" + cardDay, 90000);
      } catch (e) {}
      if (ipCount > PER_IP_LIMIT) {
        return json({ error: "rate_limited", message: "Too many requests from this connection. Try again in a few minutes." }, 429, origin, { "Retry-After": String(WINDOW_SECONDS) });
      }
      if (dayCount > DAILY_LIMIT) {
        return json({ error: "daily_limit", message: "The free quota for today is used up. Try again tomorrow." }, 429, origin, { "Retry-After": "3600" });
      }
      const term = typeof body.term === "string" ? body.term.trim().slice(0, 120) : "";
      const avoid = Array.isArray(body.avoid)
        ? body.avoid.slice(0, 40).map(function (v) { return cleanField(v, 80); }).filter(Boolean)
        : [];
      let cardSystem = CARD_SYSTEM;
      if (avoid.length) {
        cardSystem += "\n\nThe student has already seen these terms, so do not repeat any of them: " + avoid.join("\u060c ") + ".";
      }
      const cardAsk = term
        ? "\u0627\u0639\u0645\u0644 \u0643\u0627\u0631\u062a \u0639\u0646 \u0627\u0644\u0645\u0635\u0637\u0644\u062d \u062f\u0647 \u0628\u0627\u0644\u0638\u0628\u0637: " + term
        : "\u0627\u0639\u0645\u0644 \u0643\u0627\u0631\u062a \u062c\u062f\u064a\u062f \u0627\u0644\u0646\u0647\u0627\u0631\u062f\u0647.";
      const cardOut = await callModel(env, [{ role: "system", content: cardSystem }, { role: "user", content: cardAsk }], 700, 0.8);
      const card = parseCard(cardOut.text);
      if (!card) {
        return json({ error: "no_card", detail: cardOut.error }, 502, origin);
      }
      return json({ card: card, model: cardOut.model }, 200, origin);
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
