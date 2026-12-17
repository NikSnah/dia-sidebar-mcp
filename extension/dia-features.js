export const SKILLS_STORAGE_KEY = "diaAgentSkills";
export const MEMORY_STORAGE_KEY = "diaAgentMemory";
export const THREADS_STORAGE_KEY = "diaAgentThreads";
export const PENDING_PROMPT_KEY = "diaAgentPendingPrompt";

export const MAX_THREADS = 20;
export const MAX_THREAD_MESSAGES = 40;
export const MAX_MEMORY_ABOUT_CHARS = 1500;
export const MAX_MEMORY_FACTS = 30;
export const MAX_MEMORY_FACT_CHARS = 200;

export const DEFAULT_SKILLS = [
  {
    slug: "summarize",
    label: "/summarize",
    description: "Concise executive summary of the page",
    prompt: "Summarize this page concisely: key thesis first, then 3-5 tight bullet points.",
    builtin: true,
  },
  {
    slug: "takeaways",
    label: "/takeaways",
    description: "Key insights & concrete action items",
    prompt: "Extract the most important takeaways, numbers/dates, and concrete next action items from this page.",
    builtin: true,
  },
  {
    slug: "explain",
    label: "/explain",
    description: "Explain highlighted text or complex page parts",
    prompt: "Explain this clearly in plain language. Focus first on any highlighted selection, plus essential context from the page.",
    builtin: true,
  },
  {
    slug: "compare",
    label: "/compare",
    description: "Compare attached @tabs side-by-side",
    prompt: "Compare the attached tabs or options across key criteria, trade-offs, and a clear recommendation.",
    builtin: true,
  },
  {
    slug: "critique",
    label: "/critique",
    description: "Spot gaps, risks, and counter-arguments",
    prompt: "Critically review this page or draft: call out weak assumptions, missing evidence, edge cases, and blind spots.",
    builtin: true,
  },
  {
    slug: "reply",
    label: "/reply",
    description: "Draft a crisp reply matching context",
    prompt: "Draft a concise, thoughtful reply appropriate to the thread or page context. Keep it natural and direct.",
    builtin: true,
  },
  {
    slug: "organize",
    label: "/organize",
    description: "URL-driven sidebar hierarchy, subgroups & cleanup",
    prompt:
      "Inspect filesystemSkeleton first like a directory tree (`ls -R`), and audit every tab by its actual URL (host, path, query, and intendedUrl — never group or close by title alone). Optimize my active Dia profile like a clean filesystem taxonomy (up to 5 folder levels, \"Domain > Area > Subtopic\", printable ASCII): (1) file all loose ungrouped live tabs and rescue live tabs trapped inside auto-named Group N shells (`priorityUnpinnedIds`, live or sleeping), (2) split overcrowded flat folders into crisp nested subfolders for kept live tabs (up to 120 total), leaving already well-filed leaf tabs untouched, (3) treat authBounce tabs as real workspaces via intendedUrl/host, and (4) close URL-verified duplicates, 30d+ stale low-visit tabs, and finished search or internal chrome:// / dia:// clutter across the entire profile.",
    organizeMode: true,
    builtin: true,
  },
];

export function normalizeSkill(raw) {
  if (!raw || typeof raw !== "object") return null;
  const slug = String(raw.slug || "")
    .trim()
    .toLowerCase()
    .replace(/^\/+/, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const prompt = String(raw.prompt || "").trim().slice(0, 4000);
  if (!slug || !prompt) return null;
  const label = String(raw.label || `/${slug}`).trim() || `/${slug}`;
  const description = String(raw.description || "").trim().slice(0, 120) || "Custom skill";
  return {
    slug,
    label: label.startsWith("/") ? label : `/${label}`,
    description,
    prompt,
    ...(raw.organizeMode ? { organizeMode: true } : {}),
    builtin: false,
  };
}

export function mergeSkills(customSkills = []) {
  const bySlug = new Map(DEFAULT_SKILLS.map((s) => [s.slug, { ...s }]));
  for (const raw of Array.isArray(customSkills) ? customSkills : []) {
    const clean = normalizeSkill(raw);
    if (!clean) continue;
    bySlug.set(clean.slug, clean);
  }
  return [...bySlug.values()];
}

export function expandSkillPrompt(input, skills = DEFAULT_SKILLS) {
  const raw = String(input || "").trim();
  const m = raw.match(/^\/([a-z0-9-]+)(?:\s+([\s\S]*))?$/i);
  if (!m) {
    return { expandedPrompt: raw, skill: null, organizeMode: false, argText: "" };
  }
  const slug = m[1].toLowerCase();
  const argText = (m[2] || "").trim();
  const skill = (Array.isArray(skills) ? skills : DEFAULT_SKILLS).find((s) => s.slug === slug);
  if (!skill) {
    return { expandedPrompt: raw, skill: null, organizeMode: false, argText };
  }
  let expandedPrompt;
  if (skill.prompt.includes("{{input}}")) {
    expandedPrompt = skill.prompt.replace(/\{\{input\}\}/g, argText).trim();
  } else if (argText) {
    expandedPrompt = `${skill.prompt}\n\nFocus: ${argText}`;
  } else {
    expandedPrompt = skill.prompt;
  }
  return {
    expandedPrompt,
    skill,
    organizeMode: Boolean(skill.organizeMode),
    argText,
  };
}

export function detectTriggerToken(text, cursorPos) {
  const str = String(text || "");
  const pos = Number.isInteger(cursorPos) ? Math.max(0, Math.min(cursorPos, str.length)) : str.length;
  const before = str.slice(0, pos);
  const m = before.match(/(^|\s)([@/])([^\s]*)$/);
  if (!m) return null;
  const start = before.length - m[2].length - m[3].length;
  return {
    kind: m[2],
    query: m[3],
    start,
    end: pos,
  };
}

export function replaceTriggerToken(text, start, end, replacement) {
  const str = String(text || "");
  let left = str.slice(0, start);
  let right = str.slice(end);
  if (!replacement) {
    if (/\s$/.test(left) && /^\s/.test(right)) {
      right = right.replace(/^\s+/, "");
    } else if (/\s$/.test(left) && !right) {
      left = left.replace(/\s+$/, "");
    }
    return {
      text: `${left}${right}`,
      cursorPos: left.length,
    };
  }
  const needsSpace = !/\s$/.test(replacement) && !/^\s/.test(right);
  const insert = needsSpace ? `${replacement} ` : replacement;
  return {
    text: `${left}${insert}${right}`,
    cursorPos: left.length + insert.length,
  };
}

export function filterMentionCandidates(tabs = [], query = "", nativeHostAvailable = false) {
  const needle = String(query || "").trim().toLowerCase();
  const specials = nativeHostAvailable
    ? [
        { kind: "source", id: "history", title: "History", label: "@History", detail: "Search browsing history" },
        { kind: "source", id: "bookmarks", title: "Bookmarks", label: "@Bookmarks", detail: "Search Dia bookmarks" },
      ].filter((s) => !needle || s.title.toLowerCase().includes(needle) || s.detail.toLowerCase().includes(needle))
    : [];

  const matchedTabs = (Array.isArray(tabs) ? tabs : [])
    .filter((t) => t && Number.isInteger(t.id) && /^https?:\/\//i.test(t.url || ""))
    .filter((t) => {
      if (!needle) return true;
      return `${t.title || ""} ${t.url || ""}`.toLowerCase().includes(needle);
    })
    .sort((a, b) => {
      const aLive = Number(Boolean(a.liveInWindow ?? !a.nativeOnly));
      const bLive = Number(Boolean(b.liveInWindow ?? !b.nativeOnly));
      if (bLive !== aLive) return bLive - aLive;
      return Number(Boolean(b.active)) - Number(Boolean(a.active));
    })
    .slice(0, 8)
    .map((t) => {
      let host = "";
      try {
        host = new URL(t.url).hostname.replace(/^www\./, "");
      } catch {
        host = "";
      }
      return {
        kind: "tab",
        id: t.id,
        title: t.title || t.url || `Tab #${t.id}`,
        url: t.url,
        nativeOnly: Boolean(t.nativeOnly),
        detail: `${host}${t.nativeOnly ? " · folder" : ""}`,
      };
    });

  return [...specials, ...matchedTabs];
}

export function filterSkillCandidates(skills = DEFAULT_SKILLS, query = "") {
  const needle = String(query || "").trim().toLowerCase();
  return (Array.isArray(skills) ? skills : DEFAULT_SKILLS)
    .filter((s) => {
      if (!needle) return true;
      return `${s.slug} ${s.label} ${s.description}`.toLowerCase().includes(needle);
    })
    .slice(0, 8);
}

export function normalizeMemory(raw) {
  const aboutMe = String(raw?.aboutMe || "").trim().slice(0, MAX_MEMORY_ABOUT_CHARS);
  const seen = new Set();
  const facts = [];
  for (const item of Array.isArray(raw?.facts) ? raw.facts : []) {
    const clean = String(item || "").replace(/\s+/g, " ").trim().slice(0, MAX_MEMORY_FACT_CHARS);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    facts.push(clean);
    if (facts.length >= MAX_MEMORY_FACTS) break;
  }
  return { aboutMe, facts };
}

export function addMemoryFact(memory, fact) {
  const cur = normalizeMemory(memory);
  const clean = String(fact || "").replace(/\s+/g, " ").trim().slice(0, MAX_MEMORY_FACT_CHARS);
  if (!clean) return cur;
  return normalizeMemory({
    aboutMe: cur.aboutMe,
    facts: [...cur.facts, clean],
  });
}

export function formatMemoryBlock(memory) {
  const clean = normalizeMemory(memory);
  if (!clean.aboutMe && clean.facts.length === 0) return "";
  const parts = ["<user_memory>"];
  if (clean.aboutMe) parts.push(`Profile & preferences:\n${clean.aboutMe}`);
  if (clean.facts.length > 0) {
    parts.push(`Remembered facts:\n${clean.facts.map((f) => `- ${f}`).join("\n")}`);
  }
  parts.push("</user_memory>");
  return parts.join("\n");
}

function redactInlineSecrets(text) {
  return String(text || "")
    .replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, "[redacted-key]")
    .replace(/sk-[A-Za-z0-9_-]{12,}/g, "[redacted-key]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]");
}

export function deriveThreadTitle(prompt) {
  const firstLine = String(prompt || "")
    .split(/\r?\n/)[0]
    .replace(/\s+/g, " ")
    .trim();
  if (!firstLine) return "New chat";
  return firstLine.length > 44 ? `${firstLine.slice(0, 43)}…` : firstLine;
}

export function upsertThread(threads = [], thread) {
  if (!thread || !thread.id) return Array.isArray(threads) ? threads.slice(0, MAX_THREADS) : [];
  const rawMsgs = Array.isArray(thread.messages) ? thread.messages : [];
  const cleanMsgs = rawMsgs
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .slice(-MAX_THREAD_MESSAGES)
    .map((m) => ({
      role: m.role,
      content: redactInlineSecrets(m.content),
      ...(Array.isArray(m.webSources) && m.webSources.length > 0 ? { webSources: m.webSources.slice(0, 12) } : {}),
    }));

  const normalized = {
    id: String(thread.id),
    title: deriveThreadTitle(thread.title || cleanMsgs.find((m) => m.role === "user")?.content || ""),
    updatedAt: Number.isFinite(thread.updatedAt) ? thread.updatedAt : Date.now(),
    messages: cleanMsgs,
  };

  const rest = (Array.isArray(threads) ? threads : []).filter((t) => t && t.id !== normalized.id);
  return [normalized, ...rest].slice(0, MAX_THREADS);
}

export function deleteThread(threads = [], id) {
  return (Array.isArray(threads) ? threads : []).filter((t) => t && t.id !== id);
}

function decodeHtmlEntities(text) {
  return String(text || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)));
}

export function extractYouTubeTranscriptText(raw, maxChars = 12000) {
  const text = String(raw || "").trim();
  const limit = Math.min(Math.max(Number(maxChars) || 12000, 200), 100000);
  if (!text) return "";

  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      const chunks = [];
      for (const ev of Array.isArray(parsed?.events) ? parsed.events : []) {
        if (!Array.isArray(ev?.segs)) continue;
        const line = ev.segs.map((s) => String(s?.utf8 || "")).join("").replace(/\s+/g, " ").trim();
        if (line) chunks.push(line);
      }
      return chunks.join(" ").replace(/\s+/g, " ").trim().slice(0, limit);
    } catch {
      // Fall through to XML parsing.
    }
  }

  const lines = [];
  const re = /<text\b[^>]*>([\s\S]*?)<\/text>/gi;
  let match;
  while ((match = re.exec(text)) !== null) {
    const clean = decodeHtmlEntities(match[1].replace(/<[^>]+>/g, ""))
      .replace(/\s+/g, " ")
      .trim();
    if (clean) lines.push(clean);
  }
  return lines.join(" ").replace(/\s+/g, " ").trim().slice(0, limit);
}
