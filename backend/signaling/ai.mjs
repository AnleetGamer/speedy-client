/**
 * Speedy Client — AI Assistant & Unlimited Crash Helper
 *
 * Supports:
 *   - GROQ_API_KEY (default model: qwen/qwen3.8-27b)
 *   - GEMINI_API_KEY (default model: gemini-2.5-flash)
 *   - OPENAI_API_KEY (OpenAI-compatible /v1/chat/completions)
 *
 * Token-based daily rate limiting (free-API friendly):
 *   - mode === 'chat'  : Subject to daily per-device/IP token budget (AI_DAILY_TOKEN_LIMIT, default 18,000 tokens/day UTC)
 *   - mode === 'crash' : Unlimited (never checks or increments the daily token quota)
 *
 * Safe Tool Calling:
 *   - Only 4 read-only / navigation tools are exposed; executed client-side with strict allowlists.
 */

const DAILY_TOKEN_LIMIT = Math.max(1000, Number(process.env.AI_DAILY_TOKEN_LIMIT || 18000));
const usageByDay = new Map(); // key -> { day: 'YYYY-MM-DD', tokens: number }

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function getUsageKey(deviceId, req) {
  const dev = typeof deviceId === 'string' ? deviceId.trim().slice(0, 64) : '';
  if (dev) return `dev:${dev}`;
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = fwd || req.socket?.remoteAddress || 'anon';
  return `ip:${ip}`;
}

function getUsage(key) {
  const day = todayUtc();
  const entry = usageByDay.get(key);
  if (!entry || entry.day !== day) {
    return { day, usedTokens: 0, remainingTokens: DAILY_TOKEN_LIMIT, tokenLimit: DAILY_TOKEN_LIMIT };
  }
  const remainingTokens = Math.max(0, DAILY_TOKEN_LIMIT - entry.tokens);
  return { day, usedTokens: entry.tokens, remainingTokens, tokenLimit: DAILY_TOKEN_LIMIT };
}

function addTokenUsage(key, tokensUsed) {
  const day = todayUtc();
  const cur = usageByDay.get(key);
  const add = Math.max(1, Math.round(Number(tokensUsed) || 0));
  const nextTokens = (!cur || cur.day !== day) ? add : cur.tokens + add;
  usageByDay.set(key, { day, tokens: nextTokens });
  if (usageByDay.size > 10000) {
    for (const [k, v] of usageByDay.entries()) {
      if (v.day !== day) usageByDay.delete(k);
    }
  }
  return {
    usedTokens: nextTokens,
    remainingTokens: Math.max(0, DAILY_TOKEN_LIMIT - nextTokens),
    tokenLimit: DAILY_TOKEN_LIMIT,
  };
}

function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text || '').length / 4));
}

function isConfigured() {
  return Boolean(
    (process.env.GROQ_API_KEY || '').trim() ||
    (process.env.GEMINI_API_KEY || '').trim() ||
    (process.env.OPENAI_API_KEY || '').trim()
  );
}

const SAFE_TOOLS_OPENAI = [
  {
    type: 'function',
    function: {
      name: 'get_launcher_status',
      description: 'Read-only: get the user\'s Minecraft instances, active account name, and RAM/Java settings.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_instance_mods',
      description: 'Read-only: list installed mods in a Minecraft instance to check compatibility or missing dependencies.',
      parameters: {
        type: 'object',
        properties: {
          instanceId: { type: 'string', description: 'Instance ID (optional; defaults to active/first instance).' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_modrinth',
      description: 'Read-only: search Modrinth for Fabric mods compatible with a Minecraft version.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Mod name or search query, e.g. "sodium" or "iris".' },
          mcVersion: { type: 'string', description: 'Optional Minecraft version, e.g. "1.21.11".' },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'open_launcher_tab',
      description: 'Navigate the launcher UI to a specific tab to help the user.',
      parameters: {
        type: 'object',
        properties: {
          tab: {
            type: 'string',
            enum: ['home', 'instances', 'mods', 'shaders', 'texturepacks', 'modpacks', 'performance', 'settings', 'account', 'social'],
          },
        },
        required: ['tab'],
        additionalProperties: false,
      },
    },
  },
];

const CHAT_SYSTEM_PROMPT = `You are Speedy AI, the built-in assistant for Speedy Client (Minecraft Fabric launcher).
Format responses cleanly using Markdown (short headings, bullet points, bold, inline \`code\`). Keep answers concise to save tokens.
You have 4 safe read-only/navigation tools:
- get_launcher_status: inspect instances, active account, RAM/Java settings.
- list_instance_mods: inspect installed mods in an instance.
- search_modrinth: find Fabric mods for a Minecraft version.
- open_launcher_tab: open a launcher tab for the user.
Only call a tool when it directly helps answer the user's question. Never claim to modify files or delete anything.`;

const CRASH_SYSTEM_PROMPT = `You are Speedy AI Crash Helper for Speedy Client (Minecraft Fabric launcher).
A user's Minecraft game just crashed. Reply in clean Markdown with:
1. **Cause:** 1-2 sentences in plain English explaining what went wrong.
2. **How to Fix:** Short numbered steps telling the user exactly what to click in Speedy Client (e.g. Mods tab, Instances -> Fabric Loader, Settings -> Java/Memory).
Keep it under 150 words.`;

function cleanModelText(raw) {
  return String(raw || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

async function callOpenAiCompatible({ url, apiKey, model, systemPrompt, messages, enableTools }) {
  const payload = {
    model,
    temperature: 0.35,
    max_tokens: 450,
    messages: [
      { role: 'system', content: systemPrompt },
      ...messages,
    ],
  };
  if (enableTools) {
    payload.tools = SAFE_TOOLS_OPENAI;
    payload.tool_choice = 'auto';
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error?.message || `AI HTTP ${res.status}`);
  }
  const msg = data?.choices?.[0]?.message || {};
  const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls.slice(0, 3) : [];
  const reply = cleanModelText(msg.content);
  const totalTokens = Number(data?.usage?.total_tokens) ||
    (estimateTokens(JSON.stringify(payload.messages)) + estimateTokens(reply));

  return { reply, toolCalls, assistantMessage: msg, totalTokens };
}

async function callLlm(systemPrompt, messages, enableTools) {
  const groqKey = (process.env.GROQ_API_KEY || '').trim();
  if (groqKey) {
    const model = (process.env.GROQ_MODEL || 'qwen/qwen3.8-27b').trim();
    return callOpenAiCompatible({
      url: 'https://api.groq.com/openai/v1/chat/completions',
      apiKey: groqKey,
      model,
      systemPrompt,
      messages,
      enableTools,
    });
  }

  const openaiKey = (process.env.OPENAI_API_KEY || '').trim();
  if (openaiKey) {
    const baseUrl = (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const model = (process.env.AI_MODEL || 'gpt-4o-mini').trim();
    return callOpenAiCompatible({
      url: `${baseUrl}/chat/completions`,
      apiKey: openaiKey,
      model,
      systemPrompt,
      messages,
      enableTools,
    });
  }

  const geminiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (geminiKey) {
    const model = (process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`;
    const contents = messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: String(m.content || '').slice(0, 4000) }],
      }));
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents,
        generationConfig: { temperature: 0.35, maxOutputTokens: 450 },
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error?.message || `Gemini HTTP ${res.status}`);
    }
    const reply = cleanModelText(data?.candidates?.[0]?.content?.parts?.map((p) => p?.text || '').join(''));
    const totalTokens = Number(data?.usageMetadata?.totalTokenCount) ||
      (estimateTokens(JSON.stringify(contents)) + estimateTokens(reply));
    return { reply, toolCalls: [], assistantMessage: { role: 'assistant', content: reply }, totalTokens };
  }

  throw new Error('AI is not configured on the server yet (set GROQ_API_KEY, GEMINI_API_KEY, or OPENAI_API_KEY).');
}

export function handleAiRoutes(req, res, url) {
  const json = (status, data) => {
    res.writeHead(status, {
      'content-type': 'application/json',
      'access-control-allow-origin': '*',
      'cache-control': 'no-cache',
    });
    res.end(JSON.stringify(data));
  };

  if (url.startsWith('/api/ai/status') && req.method === 'GET') {
    const parsedUrl = new URL(req.url || '/', 'http://localhost');
    const deviceId = parsedUrl.searchParams.get('deviceId') || '';
    const usage = getUsage(getUsageKey(deviceId, req));
    json(200, {
      ok: true,
      configured: isConfigured(),
      usedTokens: usage.usedTokens,
      remainingTokens: usage.remainingTokens,
      tokenLimit: usage.tokenLimit,
      crashUnlimited: true,
    });
    return true;
  }

  if (url === '/api/ai/chat' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => {
      if (body.length < 65536) body += c;
    });
    req.on('end', async () => {
      try {
        const parsed = JSON.parse(body || '{}');
        const mode = parsed?.mode === 'crash' ? 'crash' : 'chat';
        const usageKey = getUsageKey(parsed?.deviceId, req);

        if (mode === 'chat') {
          const cur = getUsage(usageKey);
          if (cur.remainingTokens <= 0) {
            return json(429, {
              ok: false,
              error: `Daily AI token limit reached (${cur.tokenLimit.toLocaleString()} tokens/day). Resets at midnight UTC. Crash help is always unlimited!`,
              usedTokens: cur.usedTokens,
              remainingTokens: 0,
              tokenLimit: cur.tokenLimit,
            });
          }
        }

        if (!isConfigured()) {
          const cur = getUsage(usageKey);
          return json(503, {
            ok: false,
            error: 'AI is not configured on the server yet. Add GROQ_API_KEY in Render Environment variables.',
            usedTokens: cur.usedTokens,
            remainingTokens: cur.remainingTokens,
            tokenLimit: cur.tokenLimit,
          });
        }

        let messages = [];
        let sysPrompt = CHAT_SYSTEM_PROMPT;
        let enableTools = false;

        if (mode === 'crash') {
          sysPrompt = CRASH_SYSTEM_PROMPT;
          const reason = String(parsed?.crashReason || 'Unknown crash').slice(0, 1200);
          const logTail = String(parsed?.crashLog || '').slice(-3000);
          const mcVer = String(parsed?.mcVersion || 'unknown');
          const loader = String(parsed?.fabricLoader || 'unknown');
          messages = [{
            role: 'user',
            content: `Minecraft Version: ${mcVer}\nFabric Loader: ${loader}\nCrash Summary: ${reason}\n\nLog Tail:\n${logTail}`,
          }];
        } else {
          enableTools = parsed?.enableTools !== false;
          // Support both initial user message and tool-continuation messages
          if (Array.isArray(parsed?.messages) && parsed.messages.length > 0) {
            for (const m of parsed.messages.slice(-10)) {
              if (!m || typeof m !== 'object') continue;
              if (m.role === 'tool') {
                messages.push({
                  role: 'tool',
                  tool_call_id: String(m.tool_call_id || '').slice(0, 64),
                  content: String(m.content || '').slice(0, 2500),
                });
              } else if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
                messages.push({
                  role: 'assistant',
                  content: m.content ? String(m.content).slice(0, 1500) : null,
                  tool_calls: m.tool_calls.slice(0, 3),
                });
              } else if ((m.role === 'user' || m.role === 'assistant') && m.content) {
                messages.push({ role: m.role, content: String(m.content).slice(0, 1500) });
              }
            }
          } else {
            const userMsg = String(parsed?.message || '').trim();
            if (!userMsg) {
              return json(400, { ok: false, error: 'Message is required.' });
            }
            const history = Array.isArray(parsed?.history) ? parsed.history.slice(-6) : [];
            for (const h of history) {
              if (h && (h.role === 'user' || h.role === 'assistant') && h.content) {
                messages.push({ role: h.role, content: String(h.content).slice(0, 1200) });
              }
            }
            messages.push({ role: 'user', content: userMsg.slice(0, 1500) });
          }
        }

        const result = await callLlm(sysPrompt, messages, enableTools);

        if (mode === 'crash') {
          const cur = getUsage(usageKey);
          return json(200, {
            ok: true,
            reply: result.reply,
            unlimited: true,
            usedTokens: cur.usedTokens,
            remainingTokens: cur.remainingTokens,
            tokenLimit: cur.tokenLimit,
          });
        } else {
          const updated = addTokenUsage(usageKey, result.totalTokens);
          return json(200, {
            ok: true,
            reply: result.reply,
            toolCalls: result.toolCalls,
            assistantMessage: result.assistantMessage,
            tokensUsedThisTurn: result.totalTokens,
            unlimited: false,
            usedTokens: updated.usedTokens,
            remainingTokens: updated.remainingTokens,
            tokenLimit: updated.tokenLimit,
          });
        }
      } catch (e) {
        return json(500, { ok: false, error: e?.message || 'AI request failed' });
      }
    });
    return true;
  }

  return false;
}
