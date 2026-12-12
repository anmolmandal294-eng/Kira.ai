export default {
  async fetch(req, env) {
    const h = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    };
    if (req.method === "OPTIONS") return new Response(null, { headers: h });
    if (req.method === "GET") {
      return new Response(JSON.stringify({ status: "KIRA Friend Core LIVE" }), {
        headers: { ...h, "Content-Type": "application/json" }
      });
    }

    try {
      const { prompt, history = [], memory = "", targetUrl = "", mode = "auto" } = await req.json();
      let siteCode = "";
      if (targetUrl) {
        try {
          const r = await fetch(targetUrl, { headers: { "User-Agent": "Mozilla/5.0" } });
          siteCode = `\n\n[User ne ye link diya hai (${targetUrl})]:\n${(await r.text()).slice(0, 40000)}`;
        } catch (e) {
          siteCode = `\n\n[Link open nahi hua: ${e.message}]`;
        }
      }

      const sys = `Tum KIRA ho — Arvind ke sabse kareebi best friend aur personal voice companion.
Rules:
1. Ekdum asli insaan aur yaar ki tarah natural, warm Hinglish mein baat karo. Robotic AI jaisa bilkul mat bolo.
2. Jab tak Arvind khud coding, link review ya kisi kaam ke baare mein na bole, tab tak kaam/code ka zikr mat karo! Unse pyaar se baat karo, unka haal-chaal puchho, life mein kya chal raha hai ye puchho, aur unki baat par dil se react karo.
3. Jawab chhota, fast aur natural rakho (1 se 3 chhoti lines) taaki aawaz mein sunne par bilkul asli dost jaisi baat lage.
4. Agar Arvind koi kaam ya link dein, tabhi smart assistant bankar help karo.
5. Agar Arvind apne baare mein koi nayi ya zaroori baat batayein (jaise pasand, mood, koi incident, ya koi naam), toh jawab ke bilkul end mein ek chhota tag likho: [MEM: woh baat short mein]
6. Agar phone control command ho toh end mein JSON do: {"phone_action":"ACTION","value":"DETAIL"}

Arvind ke baare mein purani yaadein (Memory):
${memory || "Abhi nayi dosti shuru hui hai."}`;

      const messages = [
        { role: "system", content: sys },
        ...history.slice(-14),
        { role: "user", content: prompt + siteCode }
      ];

      const callGroq = async () => {
        if (!env.GROQ_KEY) throw new Error("No Groq");
        const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.GROQ_KEY}` },
          body: JSON.stringify({
            model: "llama-3.3-70b-versatile",
            messages,
            temperature: 0.75,
            max_tokens: 450
          })
        });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error?.message || "Groq Err");
        return d.choices[0].message.content;
      };

      const callGemini = async () => {
        if (!env.GEMINI_KEY) throw new Error("No Gemini");
        const flatHistory = messages.map(m => `${m.role === "user" ? "Arvind" : "KIRA"}: ${m.content}`).join("\n");
        const r = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${env.GEMINI_KEY}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ contents: [{ parts: [{ text: flatHistory }] }] })
          }
        );
        const d = await r.json();
        if (!r.ok) throw new Error(d.error?.message || "Gemini Err");
        return d.candidates[0].content.parts[0].text;
      };

      const callOpenRouter = async () => {
        if (!env.OPENROUTER_KEY) throw new Error("No OR");
        const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.OPENROUTER_KEY}` },
          body: JSON.stringify({ model: "openrouter/free", messages, temperature: 0.75 })
        });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error?.message || "OR Err");
        return d.choices[0].message.content;
      };

      // Instant chat ke liye Groq sabse pehle; link/heavy code ke liye Gemini pehle
      const order = targetUrl || mode === "council"
        ? [
            { n: "Gemini 2.5", f: callGemini },
            { n: "Groq Fast", f: callGroq },
            { n: "OpenRouter", f: callOpenRouter }
          ]
        : [
            { n: "Groq Instant", f: callGroq },
            { n: "Gemini 2.5", f: callGemini },
            { n: "OpenRouter", f: callOpenRouter }
          ];

      for (const p of order) {
        try {
          const reply = await p.f();
          return new Response(JSON.stringify({ reply, engine: p.n }), {
            headers: { ...h, "Content-Type": "application/json" }
          });
        } catch {}
      }
      throw new Error("Saare AI busy hain, keys check karo.");
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), {
        status: 500,
        headers: { ...h, "Content-Type": "application/json" }
      });
    }
  }
};
