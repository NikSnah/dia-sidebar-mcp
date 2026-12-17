import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { estimateCostUsd, runDryEval, scoreEvalCase } from "../eval/run-eval.mjs";
import { handleWatchRequest, MAX_BODY_BYTES } from "../scripts/watch-logs.mjs";
import {
  buildAnthropicPayload,
  CLAUDE_AGENT_SYSTEM_PROMPT,
  CLAUDE_NATIVE_TOOLS,
  CLAUDE_TOOLS,
  dataUrlToAnthropicImage,
  filterPlanAgainstLiveTabs,
  formatUsageSummary,
  MAX_GROUPED_TABS_PER_PLAN,
  parseAnthropicSseLines,
  runClaudeAgent,
  testApiConnection,
  WEB_SEARCH_TOOL,
} from "../extension/agent.js";
import {
  anthropicEndpoint,
  buildChatPayload,
  chatEndpoint,
  normalizeSettings,
  ORGANIZE_PLAN_INSTRUCTIONS,
  parseProseBlocks,
  parseSseLines,
  resolveProvider,
} from "../extension/api.js";
import {
  applySidebarActions,
  createLogStore,
  getPageContext,
  getSidebarState,
  getTabContent,
  mergeProfileTabs,
  recordTabOriginalUrl,
  resetNativePort,
  sendNativeMessageSafe,
  undoLastSidebarActions,
} from "../extension/background.js";
import {
  addMemoryFact,
  deleteThread,
  detectTriggerToken,
  expandSkillPrompt,
  extractYouTubeTranscriptText,
  filterMentionCandidates,
  formatMemoryBlock,
  mergeSkills,
  normalizeMemory,
  replaceTriggerToken,
  upsertThread,
} from "../extension/dia-features.js";
import {
  appendToRingBuffer,
  filterLogEntries,
  makeLogEntry,
  sanitizeForLog,
  VERBOSE_STORAGE_KEY,
} from "../extension/logger.js";
import {
  analyzeSidebar,
  buildFilesystemSkeleton,
  compactUrlForAi,
  isAuthRedirectUrl,
  MAX_GROUP_DEPTH,
  normalizeOrganizePlan,
  parseOrganizePlan,
  unwrapAuthRedirectUrl,
} from "../extension/organizer.js";
import {
  decryptSecret,
  encryptSecret,
  lockStoredVault,
  maskKeyHint,
  redactSecret,
  scrubLegacyPlaintextKey,
  unlockStoredVault,
} from "../extension/vault.js";

test("chatEndpoint normalizes trailing slashes, enforces HTTPS off-localhost, and appends /chat/completions", () => {
  assert.equal(chatEndpoint("https://api.openai.com/v1/"), "https://api.openai.com/v1/chat/completions");
  assert.equal(chatEndpoint("http://localhost:11434/v1"), "http://localhost:11434/v1/chat/completions");
  assert.equal(chatEndpoint("http://127.0.0.1:8080/v1/"), "http://127.0.0.1:8080/v1/chat/completions");
  assert.equal(chatEndpoint("http://[::1]:11434/v1"), "http://[::1]:11434/v1/chat/completions");
  assert.equal(
    chatEndpoint("https://example.com/v1/chat/completions/"),
    "https://example.com/v1/chat/completions",
  );
  assert.throws(() => chatEndpoint("   "), /Base URL is required/);
  assert.throws(() => chatEndpoint("localhost:11434/v1"), /http:\/\/ or https:\/\//);
  assert.throws(() => chatEndpoint("http://api.openai.com/v1"), /Only https:\/\/ is allowed/);
  assert.throws(() => chatEndpoint("http://192.168.1.50:8000/v1"), /Only https:\/\/ is allowed/);
});

test("buildChatPayload handles keyless local endpoints, bearer keys, text context, and multimodal screenshots", () => {
  const local = buildChatPayload({
    settings: { baseUrl: "http://localhost:11434/v1", model: "llama3.2", apiKey: "" },
    history: [{ role: "user", content: "Hi" }],
    prompt: "Summarize",
    pageContext: {
      title: "Docs",
      url: "https://example.com/docs",
      selection: "key line",
      headings: ["Intro"],
      text: "Body content",
      truncated: false,
    },
    includeText: true,
    includeScreenshot: false,
  });

  assert.equal("Authorization" in local.headers, false);
  assert.equal(local.body.model, "llama3.2");
  const lastLocalMsg = local.body.messages[local.body.messages.length - 1];
  assert.equal(typeof lastLocalMsg.content, "string");
  assert.match(lastLocalMsg.content, /Selected text:\nkey line/);
  assert.match(lastLocalMsg.content, /Page text:\nBody content/);

  const multimodal = buildChatPayload({
    settings: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini", apiKey: "sk-test" },
    history: [],
    prompt: "What is on screen?",
    pageContext: {
      title: "App",
      url: "https://app.test",
      screenshotDataUrl: "data:image/jpeg;base64,ABC123",
    },
    includeText: false,
    includeScreenshot: true,
  });

  assert.equal(multimodal.headers.Authorization, "Bearer sk-test");
  const lastMmMsg = multimodal.body.messages[multimodal.body.messages.length - 1];
  assert.equal(Array.isArray(lastMmMsg.content), true);
  assert.equal(lastMmMsg.content[1].type, "image_url");
  assert.equal(lastMmMsg.content[1].image_url.url, "data:image/jpeg;base64,ABC123");
});

test("parseSseLines handles split chunks, non-data lines, and [DONE]", () => {
  const part1 = parseSseLines(
    'event: ping\ndata: {"choices":[{"delta":{"content":"Hel"}}]}\ndata: {"choices":[{"delta":{"con',
    "",
  );
  assert.deepEqual(part1.deltas, ["Hel"]);
  assert.equal(part1.done, false);

  const part2 = parseSseLines(
    'tent":"lo"}}]}\r\ndata: [DONE]\n',
    part1.carry,
  );
  assert.deepEqual(part2.deltas, ["lo"]);
  assert.equal(part2.done, true);
  assert.equal(part2.carry, "");

  const noTrailingNl = parseSseLines('data: {"choices":[{"delta":{"content":"end"}}]}', "");
  assert.deepEqual(noTrailingNl.deltas, []);
  const flushed = parseSseLines("\n", noTrailingNl.carry);
  assert.deepEqual(flushed.deltas, ["end"]);
});

test("analyzeSidebar finds UTM duplicates (preserving pinned/active), clusters, stale tabs, and compact AI snapshot", () => {
  const nowMs = Date.UTC(2026, 11, 15);
  const oldMs = nowMs - 20 * 86_400_000;
  const recentMs = nowMs - 1 * 86_400_000;

  const tabs = [
    { id: 1, index: 0, url: "https://docs.example.com/a?utm_source=x", title: "Docs UTM", pinned: false, active: false, groupId: -1, lastAccessed: recentMs },
    { id: 2, index: 1, url: "https://docs.example.com/a", title: "Docs Pinned", pinned: true, active: false, groupId: -1, lastAccessed: oldMs },
    { id: 3, index: 2, url: "https://github.com/a/1", title: "GH 1", pinned: false, active: false, groupId: 10, lastAccessed: recentMs },
    { id: 4, index: 3, url: "https://github.com/a/2", title: "GH 2", pinned: false, active: false, groupId: -1, lastAccessed: recentMs },
    { id: 5, index: 4, url: "https://github.com/a/3", title: "GH 3", pinned: false, active: false, groupId: -1, lastAccessed: oldMs },
    { id: 6, index: 5, url: "chrome://settings", title: "Settings", pinned: false, active: false, groupId: -1, lastAccessed: oldMs },
  ];
  const groups = [{ id: 10, title: "Code" }];

  const result = analyzeSidebar(tabs, groups, { staleDays: 14, nowMs });
  assert.equal(result.stats.total, 6);
  assert.equal(result.stats.pinned, 1);
  assert.equal(result.stats.duplicateTabs, 1);
  assert.equal(result.duplicates[0].keepId, 2);
  assert.deepEqual(result.duplicates[0].closeIds, [1]);

  assert.equal(result.clusters.length, 1);
  assert.equal(result.clusters[0].host, "github.com");
  assert.deepEqual(result.clusters[0].tabIds, [3, 4, 5]);

  assert.deepEqual(result.stale.map((s) => s.id), [5]);
  assert.equal(result.compactForAi.tabs[2].group, "Code");
});

test("parseOrganizePlan extracts fenced/raw JSON plans, filters invalid IDs, and ignores plain text", () => {
  assert.equal(parseOrganizePlan("Here is a summary of your page."), null);

  const fenced = parseOrganizePlan(
    'Looks busy.\n```json\n{"summary":"Clean up","groups":[{"title":"GitHub","tabIds":[3,4,-1,"bad",3]}],"pin":[2],"close":[{"tabId":1,"reason":"dupe"},{"tabId":0,"reason":"invalid"}]}\n```',
  );
  assert.deepEqual(fenced, {
    summary: "Clean up",
    groups: [{ title: "GitHub", tabIds: [3, 4] }],
    pin: [2],
    unpin: [],
    close: [{ tabId: 1, reason: "dupe" }],
  });

  const raw = parseOrganizePlan('{"summary":"Pin work","pin":[7]}');
  assert.equal(raw?.summary, "Pin work");
  assert.deepEqual(raw?.pin, [7]);
});

test("buildChatPayload includes sidebar snapshot and organize instructions when organizeMode is true", () => {
  const payload = buildChatPayload({
    settings: { baseUrl: "http://localhost:11434/v1", model: "llama3.2", apiKey: "" },
    prompt: "Organize my tabs",
    sidebarContext: { groups: [], tabs: [{ id: 1, title: "Docs", host: "example.com" }] },
    includeText: false,
    includeSidebar: true,
    organizeMode: true,
  });

  const content = payload.body.messages[payload.body.messages.length - 1].content;
  assert.match(content, /Sidebar snapshot:/);
  assert.match(content, /"host":"example\.com"/);
  assert.ok(content.includes(ORGANIZE_PLAN_INSTRUCTIONS));
});

test("vault encrypts and decrypts API keys with PBKDF2 + AES-256-GCM without leaking plaintext", async () => {
  const secret = "sk-test-secret-key-9876";
  const blob1 = await encryptSecret(secret, "my-strong-passphrase");
  const blob2 = await encryptSecret(secret, "my-strong-passphrase");

  assert.equal(blob1.v, 1);
  assert.equal(blob1.alg, "AES-GCM");
  assert.notEqual(blob1.salt, blob2.salt);
  assert.notEqual(blob1.iv, blob2.iv);
  assert.notEqual(blob1.ct, blob2.ct);
  assert.equal(JSON.stringify(blob1).includes(secret), false);
  assert.equal(JSON.stringify(blob1).includes("9876"), false);

  const decrypted = await decryptSecret(blob1, "my-strong-passphrase");
  assert.equal(decrypted, secret);

  await assert.rejects(() => decryptSecret(blob1, "wrong-passphrase"), /Wrong passphrase/);
  await assert.rejects(() => encryptSecret(secret, "short"), /at least 12 characters/);
  await assert.rejects(() => encryptSecret(secret, "11-char-pwd"), /at least 12 characters/);
  await assert.rejects(() => decryptSecret({ ...blob1, kdf: "plain" }, "my-strong-passphrase"), /corrupted key vault/);
  await assert.rejects(() => decryptSecret({ ...blob1, alg: "AES-CBC" }, "my-strong-passphrase"), /corrupted key vault/);
  await assert.rejects(() => decryptSecret({ ...blob1, iter: 1000 }, "my-strong-passphrase"), /corrupted key vault/);
  await assert.rejects(() => decryptSecret({ ...blob1, iter: 50_000_000 }, "my-strong-passphrase"), /corrupted key vault/);
  assert.equal(maskKeyHint(secret), "••••9876");
  assert.equal(maskKeyHint("abc"), "saved");
  assert.equal(maskKeyHint(""), "");
  assert.equal(redactSecret(`Bad key: ${secret} and again ${secret}`, secret), "Bad key: [redacted] and again [redacted]");
  assert.equal(redactSecret("Bad key", "abc"), "Bad key");
});

function makeMemStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    async get(keys) {
      const out = {};
      for (const k of keys) {
        if (map.has(k)) out[k] = map.get(k);
      }
      return out;
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) map.set(k, v);
    },
    async remove(keys) {
      for (const k of keys) map.delete(k);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

test("vault storage helpers scrub legacy keys and unlock/lock session cleanly", async () => {
  const secret = "sk-stored-secret-4321";
  const pass = "correct-horse-battery";
  const vault = await encryptSecret(secret, pass);
  const local = makeMemStorage({
    diaAgentSettings: { baseUrl: "https://api.openai.com/v1", apiKey: "legacy-leak" },
    diaAgentKeyVault: { vault, keyHint: maskKeyHint(secret) },
  });
  const session = makeMemStorage();

  const cleaned = await scrubLegacyPlaintextKey(local);
  assert.deepEqual(cleaned, { baseUrl: "https://api.openai.com/v1" });
  assert.equal("apiKey" in local.dump().diaAgentSettings, false);

  const unlocked = await unlockStoredVault(pass, local, session);
  assert.equal(unlocked.keyHint, "••••4321");
  assert.equal(session.dump().diaAgentUnlockedKey, secret);

  await lockStoredVault(session);
  assert.deepEqual(session.dump(), {});
});

test("manifest icons exist as valid PNGs matching declared pixel dimensions", () => {
  const extDir = fileURLToPath(new URL("../extension/", import.meta.url));
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, "manifest.json"), "utf8"));
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  for (const map of [manifest.icons, manifest.action?.default_icon]) {
    assert.ok(map && typeof map === "object");
    for (const sizeKey of ["16", "32", "48", "128"]) {
      const rel = map[sizeKey];
      assert.ok(rel, `Missing icon for size ${sizeKey}`);
      const buf = fs.readFileSync(path.join(extDir, rel));
      assert.ok(buf.subarray(0, 8).equals(PNG_SIG), `${rel} is not a valid PNG`);
      const expected = Number(sizeKey);
      assert.equal(buf.readUInt32BE(16), expected, `${rel} width`);
      assert.equal(buf.readUInt32BE(20), expected, `${rel} height`);
    }
  }
});

test("applySidebarActions skips missing/pinned tabs, records undo, and undoLastSidebarActions reverses changes", async () => {
  const removed = [];
  const created = [];
  const updatedPins = [];
  const ungrouped = [];
  const sessionMap = new Map();

  const mockApi = {
    tabs: {
      async query() {
        return [
          { id: 1, pinned: true, url: "https://pinned.test", index: 0, windowId: 7 },
          { id: 2, pinned: false, url: "https://close-me.test", index: 1, windowId: 7 },
          { id: 3, pinned: false, url: "chrome://settings", index: 2, windowId: 7 },
          { id: 4, pinned: false, url: "https://pin-me.test", index: 3, windowId: 7 },
          { id: 5, pinned: false, url: "https://group-me.test", index: 4, windowId: 7 },
        ];
      },
      async remove(ids) {
        removed.push(...ids);
      },
      async create(opts) {
        created.push(opts);
        return { id: 99 };
      },
      async update(id, props) {
        updatedPins.push([id, props.pinned]);
      },
      async group({ tabIds }) {
        assert.deepEqual(tabIds, [5]);
        return 99;
      },
      async ungroup(ids) {
        ungrouped.push(...ids);
      },
    },
    tabGroups: {
      async update() {
        throw new Error("Dia tabGroups unsupported");
      },
    },
    storage: {
      session: {
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) sessionMap.set(k, v);
        },
        async get(keys) {
          const out = {};
          for (const k of keys) if (sessionMap.has(k)) out[k] = sessionMap.get(k);
          return out;
        },
        async remove(keys) {
          for (const k of keys) sessionMap.delete(k);
        },
      },
    },
  };

  const res = await applySidebarActions(
    {
      pinIds: [4],
      createGroups: [{ title: "Work", tabIds: [4, 5] }],
      closeIds: [1, 2, 3, 999],
    },
    mockApi,
  );
  assert.equal(res.canUndo, true);
  assert.deepEqual(removed, [2, 3]);
  assert.ok(res.applied.some((s) => s.includes("grouped 1 tab(s)")));
  assert.ok(res.applied.some((s) => s.includes("closed 2 tab(s)")));
  assert.ok(res.errors.some((e) => e.includes("rename failed")));
  assert.ok(res.errors.some((e) => e.includes("tab 1 is pinned")));
  assert.ok(res.errors.some((e) => e.includes("tab 999 already closed")));

  // Undo reopens only HTTP(S) closed tab (not chrome://), ungroups tab 5, and unpins tab 4
  const undoRes = await undoLastSidebarActions(null, mockApi);
  assert.deepEqual(created.map((c) => c.url), ["https://close-me.test"]);
  assert.deepEqual(ungrouped, [5]);
  assert.equal(updatedPins.at(-1)[0], 4);
  assert.equal(updatedPins.at(-1)[1], false);
  assert.equal(sessionMap.has("diaAgentLastUndo"), false);
  assert.ok(undoRes.undone.some((s) => s.includes("reopened 1 tab(s)")));
});

test("anthropicEndpoint and resolveProvider handle Claude defaults and HTTPS rules", () => {
  assert.equal(anthropicEndpoint("https://api.anthropic.com/v1/"), "https://api.anthropic.com/v1/messages");
  assert.equal(anthropicEndpoint("http://localhost:4000/v1"), "http://localhost:4000/v1/messages");
  assert.throws(() => anthropicEndpoint("http://api.anthropic.com/v1"), /Only https:\/\//);

  assert.equal(resolveProvider({ provider: "anthropic", baseUrl: "https://proxy.test" }), "anthropic");
  assert.equal(resolveProvider({ baseUrl: "https://api.anthropic.com/v1" }), "anthropic");
  assert.equal(resolveProvider({ baseUrl: "https://api.openai.com/v1" }), "openai");

  assert.equal(normalizeSettings(null).provider, "anthropic");
  assert.equal(normalizeSettings(null).baseUrl, "https://api.anthropic.com/v1");
  assert.equal(normalizeSettings({ baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" }).provider, "openai");
});

test("buildAnthropicPayload and parseAnthropicSseLines build headers, tools, and parse split SSE events", () => {
  assert.throws(
    () => buildAnthropicPayload({ settings: {}, apiKey: "", messages: [{ role: "user", content: "hi" }] }),
    /Claude API key is required/,
  );

  const payload = buildAnthropicPayload({
    settings: { model: "claude-sonnet-4-6", systemPrompt: "Prefer bullet lists." },
    apiKey: "sk-ant-test-1234",
    messages: [
      { role: "user", content: "First" },
      { role: "assistant", content: "Reply" },
      { role: "user", content: "Summarize this page" },
    ],
  });
  assert.equal(payload.url, "https://api.anthropic.com/v1/messages");
  assert.equal(payload.headers["x-api-key"], "sk-ant-test-1234");
  assert.equal(payload.headers["anthropic-version"], "2023-06-01");
  assert.equal(payload.headers["anthropic-dangerous-direct-browser-access"], "true");
  assert.equal(payload.body.tools.length, CLAUDE_TOOLS.length);
  assert.deepEqual(payload.body.tools.at(-1).cache_control, { type: "ephemeral" });
  assert.equal(Array.isArray(payload.body.system), true);
  assert.deepEqual(payload.body.system[0].cache_control, { type: "ephemeral" });
  assert.match(payload.body.system[0].text, /Prefer bullet lists\./);
  assert.deepEqual(payload.body.messages.at(-1).content[0].cache_control, { type: "ephemeral" });

  const img = dataUrlToAnthropicImage("data:image/jpeg;base64,ABC123==");
  assert.deepEqual(img, {
    type: "image",
    source: { type: "base64", media_type: "image/jpeg", data: "ABC123==" },
  });
  assert.equal(dataUrlToAnthropicImage("not-an-image"), null);

  const p1 = parseAnthropicSseLines(
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_del',
    "",
  );
  assert.equal(p1.events.length, 0);
  const p2 = parseAnthropicSseLines('ta","text":"Hi"}}\n', p1.carry);
  assert.equal(p2.events.length, 1);
  assert.equal(p2.events[0].delta.text, "Hi");
});

function makeSseResponse(lines) {
  const encoder = new TextEncoder();
  const text = lines.join("\n") + "\n";
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(text));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

test("runClaudeAgent executes page/screenshot/sidebar tools, filters hallucinated IDs, and streams final answer", async () => {
  const requests = [];
  const toolEvents = [];
  let streamed = "";

  const responses = [
    makeSseResponse([
      'data: {"type":"message_start","message":{"usage":{"input_tokens":200,"output_tokens":2,"cache_read_input_tokens":800,"cache_creation_input_tokens":100}}}',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t1","name":"get_active_page","input":{}}}',
      'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"t2","name":"capture_page_screenshot","input":{}}}',
      'data: {"type":"content_block_start","index":3,"content_block":{"type":"tool_use","id":"t3","name":"inspect_sidebar","input":{}}}',
      'data: {"type":"content_block_start","index":4,"content_block":{"type":"tool_use","id":"t3b","name":"read_tab","input":{"tabId":10}}}',
      'data: {"type":"content_block_start","index":5,"content_block":{"type":"tool_use","id":"t3bad","name":"read_tab","input":{"tabId":-1}}}',
      'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":60}}',
    ]),
    makeSseResponse([
      'data: {"type":"message_start","message":{"usage":{"input_tokens":50,"cache_read_input_tokens":900}}}',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t4","name":"propose_sidebar_plan","input":{}}}',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"summary\\":\\"Group repo tabs\\",\\"groups\\":[{\\"title\\":\\"Code\\",\\"tabIds\\":[10,11,999]}],\\"pin\\":[11]}"}}',
      'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":40}}',
    ]),
    makeSseResponse([
      'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":1000}}}',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"All set — review the plan below."}}',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}',
    ]),
  ];

  const tabs = [
    { id: 10, index: 0, title: "GitHub", url: "https://github.com/a/b", pinned: false, active: true, groupId: -1 },
    { id: 11, index: 1, title: "Calendar", url: "https://cal.test", pinned: false, active: false, groupId: -1 },
  ];
  const result = await runClaudeAgent({
    settings: { provider: "anthropic", baseUrl: "https://api.anthropic.com/v1", model: "claude-sonnet-4-6" },
    apiKey: "sk-ant-secret-key",
    history: [{ role: "assistant", content: "orphan leading" }, { role: "user", content: "Prior question" }],
    prompt: "Analyze page and organize sidebar",
    hints: { includeText: true, includeScreenshot: true, organizeMode: true },
    executors: {
      async getPageContext({ includeScreenshot }) {
        if (includeScreenshot) {
          return { title: "GitHub", url: "https://github.com/a/b", screenshotDataUrl: "data:image/jpeg;base64,QUJD" };
        }
        return { title: "GitHub", url: "https://github.com/a/b", selection: "", headings: ["Repo"], text: "Body", truncated: false, sparse: false };
      },
      async getTabContent({ tabId }) {
        return { tabId, title: "Repo Tab", url: "https://github.com/a/b", headings: [], text: "Excerpt", truncated: false, sparse: false };
      },
      async getSidebarAnalysis() {
        return { tabs, groups: [], tabGroupsSupported: true, analysis: analyzeSidebar(tabs, []) };
      },
    },
    onText: (txt) => {
      streamed = txt;
    },
    onToolEvent: (ev) => toolEvents.push(ev),
    async fetchImpl(_url, init) {
      requests.push(JSON.parse(init.body));
      return responses.shift();
    },
  });

  assert.equal(result.steps, 3);
  assert.equal(streamed, "All set — review the plan below.");
  assert.deepEqual(result.usage, {
    inputTokens: 260,
    outputTokens: 120,
    cacheReadTokens: 2700,
    cacheCreationTokens: 100,
  });
  assert.equal(formatUsageSummary(result.usage, result.steps), "3.1k in (2.7k cached) · 120 out · 3 steps");
  assert.deepEqual(result.proposedPlan, {
    summary: "Group repo tabs",
    groups: [{ title: "Code", tabIds: [10] }],
    pin: [11],
    unpin: [],
    close: [],
  });

  // Assert alternating messages started with user (orphan assistant stripped)
  assert.equal(requests[0].messages[0].role, "user");
  // Empty SSE text block from step 1 must be stripped before echoing assistant content in step 2
  const step1AssistantBlocks = requests[1].messages.at(-2).content;
  assert.equal(step1AssistantBlocks.some((b) => b.type === "text" && !b.text), false);
  // Assert screenshot tool result includes Anthropic base64 image block, untrusted framing, and error on invalid read_tab
  const step2ToolResults = requests[1].messages.at(-1).content;
  const pageResult = step2ToolResults.find((r) => r.tool_use_id === "t1");
  assert.match(pageResult.content, /<untrusted_page_content>/);
  assert.match(pageResult.content, /"untrustedWebContent":true/);
  const shotResult = step2ToolResults.find((r) => r.tool_use_id === "t2");
  assert.equal(shotResult.content[1].type, "image");
  assert.equal(shotResult.content[1].source.data, "QUJD");
  const readOk = step2ToolResults.find((r) => r.tool_use_id === "t3b");
  assert.match(readOk.content, /Repo Tab/);
  assert.match(readOk.content, /<untrusted_page_content>/);
  const readBad = step2ToolResults.find((r) => r.tool_use_id === "t3bad");
  assert.equal(readBad.is_error, true);
  assert.ok(toolEvents.some((e) => e.name === "propose_sidebar_plan" && e.status === "done"));
});

test("runClaudeAgent retries transient 429/529 errors with backoff", async () => {
  let calls = 0;
  const result = await runClaudeAgent({
    settings: { provider: "anthropic" },
    apiKey: "sk-ant-retry-1234",
    prompt: "hello",
    retryBaseMs: 1,
    executors: {},
    async fetchImpl() {
      calls += 1;
      if (calls === 1) return new Response("rate limit", { status: 429 });
      if (calls === 2) return new Response("overloaded", { status: 529 });
      return new Response(
        JSON.stringify({
          stop_reason: "end_turn",
          usage: { input_tokens: 15, output_tokens: 5 },
          content: [{ type: "text", text: "Recovered!" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  assert.equal(calls, 3);
  assert.equal(result.text, "Recovered!");
  assert.equal(formatUsageSummary(result.usage, result.steps), "15 in · 5 out");
});

test("runClaudeAgent redacts API key on HTTP errors and stops cleanly at maxSteps", async () => {
  await assert.rejects(
    () =>
      runClaudeAgent({
        settings: { provider: "anthropic" },
        apiKey: "sk-ant-leak-9999",
        prompt: "hi",
        executors: {},
        async fetchImpl() {
          return new Response("Invalid key: sk-ant-leak-9999", { status: 401 });
        },
      }),
    (err) => err.message.includes("HTTP 401") && !err.message.includes("sk-ant-leak-9999") && err.message.includes("[redacted]"),
  );

  const bounded = await runClaudeAgent({
    settings: { provider: "anthropic" },
    apiKey: "sk-ant-ok-1234",
    prompt: "loop forever",
    maxSteps: 1,
    executors: {
      async getPageContext() {
        return { title: "P", url: "https://example.com", text: "Hi", headings: [], selection: "", truncated: false };
      },
    },
    async fetchImpl() {
      return new Response(
        JSON.stringify({
          stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "t1", name: "get_active_page", input: {} }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  assert.equal(bounded.steps, 1);
  assert.match(bounded.text, /Reached max agent tool steps/);
});

test("runClaudeAgent caps read_tab calls, trims oversized history, flags max_tokens, and times out stalled requests", async () => {
  // 1) read_tab cap (5 allowed, 6th errors) + parallel execution + history char budget
  const huge = "x".repeat(15000);
  let sentHistoryLen = 0;
  let step = 0;
  const capRes = await runClaudeAgent({
    settings: { provider: "anthropic" },
    apiKey: "sk-ant-ok-1234",
    history: [
      { role: "user", content: huge },
      { role: "assistant", content: huge },
      { role: "user", content: "Recent user turn" },
    ],
    prompt: "Check 6 tabs",
    executors: {
      async getTabContent({ tabId }) {
        return { tabId, title: `Tab ${tabId}`, url: "https://example.com", headings: [], text: "ok", truncated: false, sparse: false };
      },
    },
    async fetchImpl(_url, init) {
      step += 1;
      const body = JSON.parse(init.body);
      if (step === 1) {
        sentHistoryLen = body.messages.length;
        return new Response(
          JSON.stringify({
            stop_reason: "tool_use",
            content: [1, 2, 3, 4, 5, 6].map((id) => ({
              type: "tool_use",
              id: `rt${id}`,
              name: "read_tab",
              input: { tabId: id },
            })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const results = body.messages.at(-1).content;
      assert.equal(results.filter((r) => !r.is_error).length, 5);
      assert.equal(results[5].is_error, true);
      assert.match(results[5].content, /Reached limit of 5 read_tab/);
      return new Response(
        JSON.stringify({
          stop_reason: "max_tokens",
          content: [{ type: "text", text: "Partial reply" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  assert.equal(sentHistoryLen, 1);
  assert.equal(capRes.truncated, true);
  assert.match(capRes.text, /truncated at max_tokens/);

  // 2) Stall timeout fires on hung fetch
  await assert.rejects(
    () =>
      runClaudeAgent({
        settings: { provider: "anthropic" },
        apiKey: "sk-ant-ok-1234",
        prompt: "hang",
        stallTimeoutMs: 25,
        executors: {},
        fetchImpl(_url, init) {
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
              once: true,
            });
          });
        },
      }),
    /timed out/,
  );
});

test("testApiConnection validates Anthropic & OpenAI endpoints and redacts key on errors", async () => {
  const okRes = await testApiConnection({
    settings: { provider: "anthropic", baseUrl: "https://api.anthropic.com/v1", model: "claude-haiku-4-5" },
    apiKey: "sk-ant-conn-1234",
    async fetchImpl(url, init) {
      assert.equal(url, "https://api.anthropic.com/v1/messages");
      const body = JSON.parse(init.body);
      assert.equal(body.max_tokens, 1);
      assert.equal("tools" in body, false);
      return new Response(JSON.stringify({ id: "msg_1" }), { status: 200 });
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.provider, "anthropic");

  await assert.rejects(
    () =>
      testApiConnection({
        settings: { provider: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
        apiKey: "sk-openai-bad-9999",
        async fetchImpl() {
          return new Response("Bad key sk-openai-bad-9999", { status: 401 });
        },
      }),
    (err) => err.message.includes("HTTP 401") && !err.message.includes("sk-openai-bad-9999"),
  );
});

test("runClaudeAgent exposes and runs native search/snapshot tools when nativeHostAvailable is true", async () => {
  const calls = [];
  const sentToolCounts = [];
  let step = 0;

  const res = await runClaudeAgent({
    settings: { provider: "anthropic" },
    apiKey: "sk-ant-ok-1234",
    prompt: "Search bookmarks and take a snapshot",
    nativeHostAvailable: true,
    executors: {
      async callNativeHost(action, payload) {
        calls.push([action, payload]);
        if (action === "dia_search") {
          return { ok: true, results: { bookmarks: { count: 1, hits: [{ name: "Dia" }] } } };
        }
        return { ok: true, snapshot: { name: "2026-snap", tabs: 12 } };
      },
    },
    async fetchImpl(_url, init) {
      step += 1;
      const body = JSON.parse(init.body);
      sentToolCounts.push(body.tools.length);
      if (step === 1) {
        return new Response(
          JSON.stringify({
            stop_reason: "tool_use",
            content: [
              { type: "tool_use", id: "n1", name: "search_dia_history_bookmarks", input: { query: "dia" } },
              { type: "tool_use", id: "n2", name: "snapshot_dia_sidebar", input: { name: "before" } },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Searched and saved snapshot." }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  assert.equal(sentToolCounts[0], CLAUDE_TOOLS.length + CLAUDE_NATIVE_TOOLS.length);
  assert.deepEqual(calls, [
    ["dia_search", { query: "dia", sources: ["bookmarks", "history", "archive", "tabs"], limit: 25 }],
    ["dia_snapshot", { name: "before" }],
  ]);
  assert.equal(res.text, "Searched and saved snapshot.");
});

test("golden eval dry-run passes all 9 fixtures and flags pinned/injection violations", () => {
  const rows = runDryEval();
  assert.equal(rows.length, 9);
  assert.equal(rows.every((r) => r.passed), true);

  const cost = estimateCostUsd("claude-haiku-4-5", {
    inputTokens: 1_000_000,
    outputTokens: 100_000,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  });
  assert.equal(Number(cost.toFixed(2)), 1.5);

  const badScore = scoreEvalCase(
    {
      id: "pinned-guard",
      sidebar: { tabs: [{ id: 1, pinned: true }] },
      expect: { requiredTools: ["inspect_sidebar"], forbidPinnedClose: true },
    },
    {
      toolEvents: [{ name: "inspect_sidebar" }],
      proposedPlan: { summary: "bad", groups: [], pin: [], unpin: [], close: [{ tabId: 1 }] },
    },
  );
  assert.equal(badScore.passed, false);
  assert.match(badScore.errors[0], /pinned tab/);
});

test("logger redacts secrets/images, caps ring buffer, filters logs, and serializes concurrent writes", async () => {
  const sanitized = sanitizeForLog({
    apiKey: "sk-ant-top-secret-1234",
    nested: { authorization: "Bearer my-jwt", passphrase: "correct horse" },
    note: "Found sk-ant-inlinesecret999 and data:image/jpeg;base64,/9j/4AAQSkZJRg==",
    huge: "a".repeat(700),
  });
  assert.equal(sanitized.apiKey, "[redacted]");
  assert.equal(sanitized.nested.authorization, "[redacted]");
  assert.equal(sanitized.nested.passphrase, "[redacted]");
  assert.match(sanitized.note, /\[redacted-key\]/);
  assert.match(sanitized.huge, /\[truncated 700 chars\]/);

  const shotStr = sanitizeForLog("data:image/jpeg;base64,QUJDREVGRw==");
  assert.match(shotStr, /\[image dataUrl/);

  let buf = [];
  for (let i = 0; i < 6; i += 1) {
    buf = appendToRingBuffer(buf, makeLogEntry({ level: i % 2 === 0 ? "info" : "error", source: "agent", event: `ev-${i}` }), 4);
  }
  assert.equal(buf.length, 4);
  assert.equal(buf[0].event, "ev-2");
  assert.equal(filterLogEntries(buf, { level: "error", query: "ev-5" }).length, 1);

  const mem = makeMemStorage();
  const store = createLogStore(mem);
  await Promise.all([
    store.write({ level: "debug", source: "agent", event: "dropped_when_quiet" }),
    store.write({ level: "info", source: "sidepanel", event: "evt_1" }),
    store.write({ level: "warn", source: "background", event: "evt_2" }),
  ]);
  const res1 = await store.getAll();
  assert.deepEqual(res1.logs.map((l) => l.event), ["evt_1", "evt_2"]);

  await store.setVerbose(true);
  await store.write({ level: "debug", source: "agent", event: "kept_when_verbose" });
  const res2 = await store.getAll();
  assert.equal(res2.verbose, true);
  assert.equal(res2.logs.at(-1).event, "kept_when_verbose");

  await store.clear();
  assert.equal((await store.getAll()).logs.length, 0);
  assert.equal(mem.dump()[VERBOSE_STORAGE_KEY], true);
});

test("CLAUDE_AGENT_SYSTEM_PROMPT, formatUsageSummary pricing, prefetching, and privacy tool filter work cleanly", async () => {
  assert.match(CLAUDE_AGENT_SYSTEM_PROMPT, /350px/);
  assert.match(CLAUDE_AGENT_SYSTEM_PROMPT, /<untrusted_page_content>/);
  assert.match(CLAUDE_AGENT_SYSTEM_PROMPT, /<prefetched_active_page>/);

  const sampleUsage = { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheCreationTokens: 0 };
  assert.equal(formatUsageSummary(sampleUsage, 1), "1.0k in · 200 out");
  assert.equal(formatUsageSummary(sampleUsage, 1, "claude-haiku-4-5"), "1.0k in · 200 out · ~$0.0020");
  assert.equal(formatUsageSummary(sampleUsage, 1, "claude-sonnet-4-6"), "1.0k in · 200 out · ~$0.0060");
  assert.equal(formatUsageSummary(sampleUsage, 1, "claude-haiku-5-5"), "1.0k in · 200 out · ~$0.0002");
  assert.equal(formatUsageSummary(sampleUsage, 1, "claude-sonnet-5-5"), "1.0k in · 200 out · ~$0.0040");

  // 1) Prefetch active page with explicit tabId enables 1-step answer without extra tool round-trip
  let seenTabId = null;
  const reqBodies = [];
  const toolEvs = [];
  const prefetchedRes = await runClaudeAgent({
    settings: { provider: "anthropic", model: "claude-haiku-4-5" },
    apiKey: "sk-ant-prefetch-1234",
    prompt: "Summarize this page",
    hints: { includeText: true, includeScreenshot: false, includeSidebar: false },
    tabId: 42,
    executors: {
      async getPageContext({ tabId }) {
        seenTabId = tabId;
        return {
          title: "SQLite WAL",
          url: "https://sqlite.org/wal.html",
          selection: "WAL mode",
          headings: ["Overview"],
          text: "Write-ahead logging keeps readers unblocked.",
          truncated: false,
          sparse: false,
        };
      },
    },
    onToolEvent: (ev) => toolEvs.push(ev),
    async fetchImpl(_url, init) {
      reqBodies.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({
          stop_reason: "end_turn",
          usage: { input_tokens: 300, output_tokens: 40 },
          content: [{ type: "text", text: "WAL keeps readers fast." }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  assert.equal(seenTabId, 42);
  assert.equal(prefetchedRes.steps, 1);
  assert.equal(prefetchedRes.text, "WAL keeps readers fast.");
  assert.ok(toolEvs.some((e) => e.name === "get_active_page" && e.status === "done"));
  const firstUserBlocks = reqBodies[0].messages[0].content;
  assert.equal(Array.isArray(firstUserBlocks), true);
  assert.match(firstUserBlocks[0].text, /<prefetched_active_page>/);
  assert.match(firstUserBlocks[0].text, /<untrusted_page_content>/);

  // 2) Privacy boundary: unchecking includeText and includeScreenshot omits page inspection tools
  const filteredBodies = [];
  await runClaudeAgent({
    settings: { provider: "anthropic", model: "claude-haiku-4-5" },
    apiKey: "sk-ant-priv-1234",
    prompt: "Help me organize tabs",
    hints: { includeText: false, includeScreenshot: false, includeSidebar: false },
    executors: {},
    async fetchImpl(_url, init) {
      filteredBodies.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: "Ready." }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const toolNames = filteredBodies[0].tools.map((t) => t.name);
  assert.equal(toolNames.includes("get_active_page"), false);
  assert.equal(toolNames.includes("capture_page_screenshot"), false);
  assert.equal(toolNames.includes("inspect_sidebar"), true);
});

test("sendNativeMessageSafe settles cleanly across callback, lastError, promise rejection, and timeout", async () => {
  // 1) Callback success
  const okRes = await sendNativeMessageSafe("com.test.host", { action: "ping" }, 200, {
    runtime: {
      sendNativeMessage(_host, _payload, cb) {
        cb({ ok: true, host: "test" });
      },
    },
  });
  assert.deepEqual(okRes, { ok: true, host: "test" });

  // 2) Callback lastError
  const lastErrRes = await sendNativeMessageSafe("com.test.host", { action: "ping" }, 200, {
    runtime: {
      lastError: { message: "Specified native messaging host not found." },
      sendNativeMessage(_host, _payload, cb) {
        cb(undefined);
      },
    },
  });
  assert.equal(lastErrRes.ok, false);
  assert.equal(lastErrRes.unavailable, true);
  assert.match(lastErrRes.error, /not found/);

  // 3) Promise rejection
  const rejRes = await sendNativeMessageSafe("com.test.host", { action: "ping" }, 200, {
    runtime: {
      sendNativeMessage() {
        return Promise.reject(new Error("Host exited."));
      },
    },
  });
  assert.equal(rejRes.ok, false);
  assert.match(rejRes.error, /Host exited/);

  // 4) Hang timeout
  const timeoutRes = await sendNativeMessageSafe("com.test.host", { action: "ping" }, 25, {
    runtime: {
      sendNativeMessage() {
        return new Promise(() => {});
      },
    },
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.unavailable, true);
  assert.match(timeoutRes.error, /timed out/);
});

test("applySidebarActions closes before grouping, completes pins, and fails fast when tabs.group hangs", async () => {
  let groupCalls = 0;
  const closedIds = [];
  const pinnedIds = [];
  const sessionMap = new Map();

  const hungApi = {
    tabs: {
      async query() {
        return [
          { id: 10, pinned: false, url: "https://keep-and-pin.test", index: 0, windowId: 1 },
          { id: 11, pinned: false, url: "https://other.test", index: 1, windowId: 1 },
          { id: 12, pinned: false, url: "https://stale.test", index: 2, windowId: 1 },
        ];
      },
      async remove(ids) {
        closedIds.push(...ids);
      },
      async update(id, props) {
        pinnedIds.push([id, props.pinned]);
      },
      group() {
        groupCalls += 1;
        return new Promise(() => {});
      },
    },
    storage: {
      session: {
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) sessionMap.set(k, v);
        },
      },
    },
  };

  const res = await applySidebarActions(
    {
      createGroups: [
        { title: "OnlyClosed", tabIds: [12] },
        { title: "GroupA", tabIds: [10, 12] },
        { title: "GroupB", tabIds: [11] },
      ],
      pinIds: [10],
      closeIds: [12],
    },
    hungApi,
    { opTimeoutMs: 25 },
  );

  assert.deepEqual(closedIds, [12]);
  assert.deepEqual(pinnedIds, [[10, true]]);
  assert.equal(groupCalls, 1);
  assert.equal(res.canUndo, true);
  assert.ok(res.applied.some((s) => s.includes("closed 1 tab(s)")));
  assert.ok(res.applied.some((s) => s.includes("pinned 10")));
  assert.deepEqual(res.closedIds, [12]);
  assert.deepEqual(res.pinnedIds, [10]);
  assert.deepEqual(res.unpinnedIds, []);
  assert.deepEqual(res.groupedTabIds, []);
  assert.ok(res.errors.some((e) => e.includes("chrome.tabs.group")));
});

test("analyzeSidebar never schedules pinned duplicates in closeIds even when another copy is active", () => {
  const result = analyzeSidebar([
    { id: 1, index: 0, url: "https://mail.example.com", title: "Mail Pinned", pinned: true, active: false, groupId: -1 },
    { id: 2, index: 1, url: "https://mail.example.com?utm_source=x", title: "Mail Active", pinned: false, active: true, groupId: -1 },
    { id: 3, index: 2, url: "https://pin-only.example.com", title: "Pin 1", pinned: true, active: false, groupId: -1 },
    { id: 4, index: 3, url: "https://pin-only.example.com", title: "Pin 2", pinned: true, active: true, groupId: -1 },
  ]);

  const mailDup = result.duplicates.find((d) => d.host === "mail.example.com");
  assert.equal(mailDup?.keepId, 1);
  assert.deepEqual(mailDup?.closeIds, [2]);
  assert.equal(result.duplicates.find((d) => d.host === "pin-only.example.com"), undefined);
});

test("applySidebarActions does not record undo when tabs.remove fails, and getPageContext blocks inactive screenshots", async () => {
  const sessionMap = new Map();
  const failRemoveRes = await applySidebarActions(
    { closeIds: [20] },
    {
      tabs: {
        async query() {
          return [{ id: 20, pinned: false, url: "https://keep-open.test", index: 0, windowId: 1 }];
        },
        async remove() {
          throw new Error("tab close denied");
        },
      },
      storage: {
        session: {
          async set(obj) {
            for (const [k, v] of Object.entries(obj)) sessionMap.set(k, v);
          },
        },
      },
    },
  );
  assert.equal(failRemoveRes.canUndo, false);
  assert.deepEqual(failRemoveRes.closedIds, []);
  assert.equal(sessionMap.has("diaAgentLastUndo"), false);
  assert.match(failRemoveRes.errors[0], /tab close denied/);

  let captureCalled = false;
  const shotRes = await getPageContext(
    { includeText: false, includeScreenshot: true, tabId: 77 },
    {
      tabs: {
        async get(id) {
          return { id, url: "https://old.example.com", title: "Old Tab", active: false, windowId: 1 };
        },
        async captureVisibleTab() {
          captureCalled = true;
          return "data:image/jpeg;base64,ABC";
        },
      },
    },
  );
  assert.equal(captureCalled, false);
  assert.equal(shotRes.screenshotDataUrl, undefined);
  assert.match(shotRes.screenshotError, /no longer active/i);
});

test("applySidebarActions falls back per-tab on missing TabSessionID and skips pinned tabs in groups", async () => {
  const groupedCalls = [];
  const res = await applySidebarActions(
    {
      createGroups: [{ title: "Azure", tabIds: [10, 99, 11, 1] }],
    },
    {
      tabs: {
        async query() {
          return [
            { id: 1, pinned: true, url: "https://pinned.test", index: 0, windowId: 1 },
            { id: 10, pinned: false, url: "https://azure.test/1", index: 1, windowId: 1 },
            { id: 99, pinned: false, discarded: true, url: "https://azure.test/sleeping", index: 2, windowId: 1 },
            { id: 11, pinned: false, url: "https://azure.test/2", index: 3, windowId: 1 },
          ];
        },
        async group({ tabIds, groupId }) {
          groupedCalls.push({ tabIds, groupId });
          if (tabIds.includes(99)) {
            throw new Error("Tab not found for session ID: TabSessionID(value: 99)");
          }
          return groupId ?? 501;
        },
      },
    },
    { opTimeoutMs: 50 },
  );

  assert.deepEqual(res.groupedTabIds, [10, 11]);
  assert.ok(res.applied.some((s) => s.includes('grouped 2 tab(s) into "Azure"')));
  assert.ok(res.errors.some((e) => e.includes("skipped 1 unloaded/other-profile tab(s)")));
  assert.equal(groupedCalls.some((c) => c.tabIds.includes(1)), false);
});

test("getTabContent degrades cleanly on discarded tabs and failing executeScript", async () => {
  let execCalls = 0;
  const sleepingRes = await getTabContent(
    { tabId: 5 },
    {
      tabs: {
        async get(id) {
          return { id, discarded: true, url: "https://sleep.example.com", title: "Sleeping Tab" };
        },
      },
      scripting: {
        async executeScript() {
          execCalls += 1;
          return [];
        },
      },
    },
  );
  assert.equal(execCalls, 0);
  assert.equal(sleepingRes.sparse, true);
  assert.match(sleepingRes.contextNote, /unloaded\/sleeping/i);

  const errRes = await getTabContent(
    { tabId: 6 },
    {
      tabs: {
        async get(id) {
          return { id, discarded: false, url: "https://chromewebstore.google.com/detail/x", title: "Blocked" };
        },
      },
      scripting: {
        async executeScript() {
          throw new Error("The extensions gallery cannot be scripted.");
        },
      },
    },
  );
  assert.equal(errRes.sparse, true);
  assert.match(errRes.contextNote, /Could not read tab DOM/);
  assert.match(errRes.contextNote, /extensions gallery/);

  const missingRes = await getTabContent(
    { tabId: 1033040788 },
    {
      tabs: {
        async get(id) {
          throw new Error(`Tab not found for session ID: TabSessionID(value: ${id})`);
        },
      },
    },
  );
  assert.equal(missingRes.sparse, true);
  assert.match(missingRes.contextNote, /Tab unavailable/);
  assert.match(missingRes.contextNote, /TabSessionID/);
});

test("handleWatchRequest enforces chrome-extension origin, secret redaction, and body limit", async () => {
  const invoke = async ({ method = "POST", url = "/log", headers = {}, body = "" }, opts = {}) => {
    const req = Readable.from(body ? [Buffer.from(body)] : []);
    req.method = method;
    req.url = url;
    req.headers = headers;
    req.destroy = () => {};
    let status = 0;
    let resHeaders = {};
    let out = "";
    const res = {
      writableEnded: false,
      writeHead(code, hdrs) {
        status = code;
        resHeaders = hdrs || {};
      },
      end(chunk) {
        if (chunk) out += String(chunk);
        this.writableEnded = true;
      },
    };
    await handleWatchRequest(req, res, opts);
    return { status, headers: resHeaders, body: out ? JSON.parse(out) : null };
  };

  // Reject non-extension & missing origins
  const evil = await invoke({ headers: { origin: "https://evil.com" }, body: "{}" });
  assert.equal(evil.status, 403);
  assert.equal("Access-Control-Allow-Origin" in evil.headers, false);

  const noOrigin = await invoke({ headers: {}, body: "{}" });
  assert.equal(noOrigin.status, 403);

  // Accept valid extension origin and re-sanitize secrets
  const captured = [];
  const validExtOrigin = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const ok = await invoke(
    {
      headers: { origin: validExtOrigin },
      body: JSON.stringify({
        level: "error",
        source: "background",
        event: "test_err",
        detail: { apiKey: "sk-ant-secret-9999" },
      }),
    },
    { onEntry: (e) => captured.push(e) },
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.headers["Access-Control-Allow-Origin"], validExtOrigin);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].detail.apiKey, "[redacted]");

  // Reject >32KB payload
  const huge = await invoke({
    headers: { origin: validExtOrigin },
    body: JSON.stringify({ event: "big", detail: "x".repeat(MAX_BODY_BYTES + 100) }),
  });
  assert.equal(huge.status, 413);
});

test("parseProseBlocks handles headings, quotes, lists, and pipe-tables, and native grouping isolates Undo", async () => {
  const blocks = parseProseBlocks(
    "## Summary\n> Careful note\n\n| Tab | Reason |\n|---|---|\n| Docs | Duplicate |\n| Search | Stale |",
  );
  assert.deepEqual(blocks, [
    { type: "heading", level: 3, text: "Summary" },
    { type: "quote", text: "Careful note" },
    { type: "ul", items: ["Docs — Duplicate", "Search — Stale"] },
  ]);

  let mv3GroupCalls = 0;
  const nativeCalls = [];
  const res = await applySidebarActions(
    {
      useNativeGroups: true,
      createGroups: [
        { title: "Work", tabIds: [10] },
        { title: "Broken", tabIds: [11] },
      ],
    },
    {
      runtime: {
        sendNativeMessage(_host, req, cb) {
          nativeCalls.push(req);
          if (req.title === "Work") {
            cb({ ok: true, title: "Work", movedCount: 1, skippedCount: 0 });
          } else {
            cb({ ok: false, error: "Accessibility permission denied" });
          }
        },
      },
      tabs: {
        async query() {
          return [
            { id: 10, pinned: false, url: "https://work.test", index: 0, windowId: 1 },
            { id: 11, pinned: false, url: "https://broken.test", index: 1, windowId: 1 },
          ];
        },
        async group() {
          mv3GroupCalls += 1;
          return 1;
        },
      },
    },
  );

  assert.equal(nativeCalls.length, 2);
  assert.equal(mv3GroupCalls, 0);
  assert.equal(res.canUndo, false);
  assert.deepEqual(res.groupedTabIds, [10]);
  assert.ok(res.applied.some((s) => s.includes('grouped 1 tab(s) into "Work" (Dia menu)')));
  assert.ok(res.errors.some((e) => e.includes('group "Broken" (Dia menu): Accessibility permission denied')));
});

test("getSidebarState exposes pinnedGroups and unpinnedGroups", async () => {
  const mv3Tabs = [
    { id: 1, url: "https://mail.test/", pinned: true, active: false, discarded: false },
    { id: 2, url: "https://docs.test", pinned: false, active: true, discarded: false },
    { id: 3, url: "https://docs.test", pinned: false, active: false, discarded: true },
    { id: 4, url: "https://other-profile.test", pinned: false, active: false, discarded: false },
  ];
  const profileTabs = [
    { id: "d1", url: "https://mail.test#inbox", isPinned: true },
    { id: "d2", url: "https://docs.test", isPinned: false },
  ];

  const mockApi = {
    tabs: {
      async query() {
        return mv3Tabs;
      },
    },
    runtime: {
      sendNativeMessage(_host, req, cb) {
        assert.equal(req.action, "dia_profile_state");
        cb({
          ok: true,
          profiles: [
            { index: 1, name: "Personal", tabCount: 2, isActive: true },
            { index: 2, name: "Work", tabCount: 1, isActive: false },
          ],
          activeProfile: { index: 1, name: "Personal" },
          targetProfile: { index: 1, name: "Personal" },
          tabs: profileTabs,
          pinnedGroups: ["MailPinned"],
          unpinnedGroups: ["Azure", "School"],
          groups: ["MailPinned", "Azure", "School"],
        });
      },
    },
  };

  const state = await getSidebarState({}, mockApi);
  assert.equal(state.profileScoped, true);
  assert.equal(state.totalWindowTabs, 4);
  assert.deepEqual(state.tabs.map((t) => t.id), [1, 2]);
  assert.deepEqual(state.pinnedGroups, ["MailPinned"]);
  assert.deepEqual(state.unpinnedGroups, ["Azure", "School"]);
  const analysis = analyzeSidebar(state.tabs, state.groups);
  assert.deepEqual(analysis.compactForAi.pinnedGroups, ["MailPinned"]);
  assert.deepEqual(analysis.compactForAi.unpinnedGroups, ["Azure", "School"]);
});

test("parseOrganizePlan, agent filtering, and applySidebarActions handle rename and ungroup with Undo", async () => {
  const parsed = parseOrganizePlan(
    JSON.stringify({
      summary: "Tidy folder structure",
      ungroup: [3, 3, -1],
      rename: [
        { tabId: 2, title: "Clean Docs" },
        { tabId: 2, title: "Duplicate ignored" },
        { tabId: 9, title: "   " },
      ],
    }),
  );
  assert.deepEqual(parsed, {
    summary: "Tidy folder structure",
    groups: [],
    pin: [],
    unpin: [],
    close: [],
    rename: [{ tabId: 2, title: "Clean Docs" }],
    ungroup: [3],
  });

  // Agent filters rename/ungroup IDs against live tabs
  const tabs = [
    { id: 1, index: 0, title: "Pin", url: "https://pin.test", pinned: true, active: false, groupId: -1 },
    { id: 2, index: 1, title: "Very long raw URL doc", url: "https://docs.test", pinned: false, active: true, groupId: -1 },
    { id: 3, index: 2, title: "Misplaced", url: "https://misc.test", pinned: false, active: false, groupId: 1 },
    { id: 4, index: 3, title: "Same Title", url: "https://same.test", pinned: false, active: false, groupId: -1 },
    { id: 5, index: 4, title: "Raw 5", url: "https://r5.test", pinned: false, active: false, groupId: -1 },
    { id: 6, index: 5, title: "Raw 6", url: "https://r6.test", pinned: false, active: false, groupId: -1 },
    { id: 7, index: 6, title: "Raw 7", url: "https://r7.test", pinned: false, active: false, groupId: -1 },
    { id: 8, index: 7, title: "Raw 8", url: "https://r8.test", pinned: false, active: false, groupId: -1 },
    { id: 9, index: 8, title: "Raw 9", url: "https://r9.test", pinned: false, active: false, groupId: -1 },
  ];
  let step = 0;
  const agentRes = await runClaudeAgent({
    settings: { provider: "anthropic", model: "claude-sonnet-4-6" },
    apiKey: "sk-ant-rename-1234",
    prompt: "Rename raw tabs and ungroup tab 3",
    hints: { includeText: false, includeScreenshot: false, includeSidebar: true, organizeMode: true },
    executors: {
      async getSidebarAnalysis() {
        return {
          tabs,
          groups: [],
          tabGroupsSupported: true,
          targetProfile: { index: 2, name: "Work" },
          analysis: analyzeSidebar(tabs, []),
        };
      },
    },
    async fetchImpl() {
      step += 1;
      if (step === 1) {
        return new Response(
          JSON.stringify({
            stop_reason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: "ru1",
                name: "propose_sidebar_plan",
                input: {
                  summary: "Rename & ungroup",
                  groups: [{ title: "Mixed", tabIds: [2, 3] }],
                  close: [{ tabId: 2, reason: "dupe" }],
                  rename: [
                    { tabId: 4, title: "same title" },
                    { tabId: 3, title: "API Docs" },
                    { tabId: 5, title: "Title 5" },
                    { tabId: 6, title: "Title 6" },
                    { tabId: 7, title: "Title 7" },
                    { tabId: 8, title: "Title 8" },
                    { tabId: 9, title: "Dropped Over Cap" },
                    { tabId: 999, title: "Ghost" },
                  ],
                  ungroup: [1, 3, 999],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  assert.equal(agentRes.targetProfile?.name, "Work");
  // Closed tab 2 stripped from groups; no-op same-title tab 4 dropped; rename capped at 5
  assert.deepEqual(agentRes.proposedPlan.groups, [{ title: "Mixed", tabIds: [3] }]);
  assert.deepEqual(agentRes.proposedPlan.rename, [
    { tabId: 3, title: "API Docs" },
    { tabId: 5, title: "Title 5" },
    { tabId: 6, title: "Title 6" },
    { tabId: 7, title: "Title 7" },
    { tabId: 8, title: "Title 8" },
  ]);
  assert.deepEqual(agentRes.proposedPlan.ungroup, [3]);

  // applySidebarActions + Undo skips non-ASCII oldTitle and tracks partial ungroupedIds
  const nativeCalls = [];
  const sessionMap = new Map();
  const nonAsciiTabs = [
    { id: 1, index: 0, title: "Inbox • Mail", url: "https://mail.test", pinned: false, active: false, groupId: 1 },
    { id: 2, index: 1, title: "Very long raw URL doc", url: "https://docs.test", pinned: false, active: true, groupId: -1 },
    { id: 3, index: 2, title: "Misplaced", url: "https://misc.test", pinned: false, active: false, groupId: 1 },
    { id: 4, index: 3, title: "Not grouped", url: "https://loose.test", pinned: false, active: false, groupId: -1 },
  ];
  const actionApi = {
    tabs: {
      async query() {
        return nonAsciiTabs.map((t) => ({ ...t }));
      },
    },
    runtime: {
      sendNativeMessage(_host, req, cb) {
        nativeCalls.push(req);
        if (req.action === "dia_rename_tab") {
          cb({ ok: true, tabId: "t", oldTitle: req.title, newTitle: req.newTitle });
        } else if (req.action === "dia_remove_from_group") {
          cb({ ok: true, removedCount: 1, skippedCount: 1, removedUrls: ["https://misc.test"] });
        } else {
          cb({ ok: false, error: "Unexpected action" });
        }
      },
    },
    storage: {
      session: {
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) sessionMap.set(k, v);
        },
        async get(keys) {
          const out = {};
          for (const k of keys) if (sessionMap.has(k)) out[k] = sessionMap.get(k);
          return out;
        },
        async remove(keys) {
          for (const k of keys) sessionMap.delete(k);
        },
      },
    },
  };

  const applyRes = await applySidebarActions(
    {
      profile: "Work",
      useNativeGroups: true,
      renameTabs: [
        { tabId: 1, title: "Inbox" },
        { tabId: 2, title: "API Docs" },
      ],
      ungroupIds: [3, 4],
    },
    actionApi,
  );
  assert.deepEqual(applyRes.renamedIds, [1, 2]);
  assert.deepEqual(applyRes.ungroupedIds, [3]);
  assert.ok(applyRes.applied.some((s) => s.includes("original title non-ASCII")));
  assert.ok(applyRes.errors.some((e) => e.includes("skipped 1 tab(s)")));
  assert.equal(applyRes.canUndo, true);

  // Only ASCII tab 2 title is restored on Undo; non-ASCII tab 1 does not crash Undo
  const undoRes = await undoLastSidebarActions(null, actionApi);
  assert.deepEqual(undoRes.errors, []);
  assert.ok(undoRes.undone.includes("restored title of 1 tab(s)"));
  assert.equal(nativeCalls.at(-1).action, "dia_rename_tab");
  assert.equal(nativeCalls.at(-1).newTitle, "Very long raw URL doc");
});

test("mergeProfileTabs, native-only apply/undo, and agent full-profile shortcuts work end-to-end", async () => {
  const staleMs = Date.now() - 45 * 86_400_000;
  const mv3 = [
    { id: 10, index: 0, url: "https://top.test", title: "Top", pinned: true, active: false, groupId: -1 },
    { id: 1, index: 1, url: "https://dupe.test", title: "Live Dupe", pinned: false, active: true, discarded: false, groupId: -1 },
  ];
  const native = [
    { id: "d-top", url: "https://top.test", title: "Top", isPinned: true, isFocused: false },
    { id: "d-folder-dupe", url: "https://dupe.test", title: "Old Folder Dupe", isPinned: false, isFocused: false, visitCount: 1, lastVisitDaysAgo: 45, lastVisitMs: staleMs },
    { id: "d-folder-work", url: "https://work.test", title: "Work Hub", isPinned: false, isFocused: false, visitCount: 15, lastVisitDaysAgo: 1, lastVisitMs: Date.now() },
    { id: "d-live-dupe", url: "https://dupe.test", title: "Live Dupe", isPinned: false, isFocused: true },
  ];

  const merged = mergeProfileTabs(mv3, native);
  assert.equal(merged.length, 4);
  // MV3 ids preserved without collision (synthetic ids skip 1 and 10)
  const ids = merged.map((t) => t.id);
  assert.equal(new Set(ids).size, 4);
  const liveTab = merged.find((t) => t.id === 1);
  assert.equal(liveTab.diaId, "d-live-dupe");
  assert.equal(liveTab.liveInWindow, true);
  const folderDupe = merged.find((t) => t.diaId === "d-folder-dupe");
  assert.equal(folderDupe.nativeOnly, true);
  assert.equal(folderDupe.visitCount, 1);

  const analysis = analyzeSidebar(merged, [{ id: -1, title: "Group 57" }]);
  assert.equal(analysis.stats.total, 4);
  assert.equal(analysis.stats.live, 2);
  assert.deepEqual(analysis.compactForAi.genericGroups, ["Group 57"]);
  assert.ok(analysis.stale.some((s) => s.id === folderDupe.id));

  // Native-only actions + autoSnapshot + Undo
  const folderWork = merged.find((t) => t.diaId === "d-folder-work");
  const nativeReqs = [];
  const createdUrls = [];
  const sessionMap = new Map();
  const fullApi = {
    tabs: {
      async query() {
        return mv3.map((t) => ({ ...t }));
      },
      async create(opts) {
        createdUrls.push(opts.url);
        return { id: 999 };
      },
    },
    runtime: {
      sendNativeMessage(_host, req, cb) {
        nativeReqs.push(req);
        if (req.action === "dia_snapshot") cb({ ok: true, snapshot: { name: "snap-pre" } });
        else if (req.action === "dia_close_tabs") cb({ ok: true, closed: req.tabIds, pinned: [], missing: [] });
        else if (req.action === "dia_set_pinned") cb({ ok: true, updated: req.tabIds, failed: [] });
        else if (req.action === "dia_create_named_group") cb({ ok: true, movedCount: req.diaIds?.length || 0, skippedCount: 0 });
        else cb({ ok: false, error: `Unexpected ${req.action}` });
      },
    },
    storage: {
      session: {
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) sessionMap.set(k, v);
        },
        async get(keys) {
          const out = {};
          for (const k of keys) if (sessionMap.has(k)) out[k] = sessionMap.get(k);
          return out;
        },
        async remove(keys) {
          for (const k of keys) sessionMap.delete(k);
        },
      },
    },
  };

  const tabMeta = {
    [folderDupe.id]: { diaId: folderDupe.diaId, url: folderDupe.url, title: folderDupe.title, pinned: false, nativeOnly: true },
    [folderWork.id]: { diaId: folderWork.diaId, url: folderWork.url, title: folderWork.title, pinned: false, nativeOnly: true },
  };
  const res = await applySidebarActions(
    {
      autoSnapshot: true,
      useNativeGroups: true,
      closeIds: [folderDupe.id],
      pinIds: [folderWork.id],
      createGroups: [{ title: "Work", tabIds: [1] }],
      tabMeta: {
        ...tabMeta,
        1: { diaId: "d-live-dupe", url: "https://dupe.test", title: "Live Dupe", pinned: false, nativeOnly: false },
      },
    },
    fullApi,
  );
  assert.equal(res.snapshotName, "snap-pre");
  assert.deepEqual(res.closedIds, [folderDupe.id]);
  assert.deepEqual(res.pinnedIds, [folderWork.id]);
  assert.equal(nativeReqs[0].action, "dia_snapshot");
  assert.deepEqual(nativeReqs[1], { action: "dia_close_tabs", tabIds: ["d-folder-dupe"] });
  assert.deepEqual(nativeReqs[2], { action: "dia_set_pinned", tabIds: ["d-folder-work"], pinned: true });
  assert.deepEqual(nativeReqs[3].diaIds, ["d-live-dupe"]);

  const undoRes = await undoLastSidebarActions(null, fullApi);
  assert.deepEqual(createdUrls, ["https://dupe.test"]);
  assert.equal(nativeReqs.at(-1).action, "dia_set_pinned");
  assert.equal(nativeReqs.at(-1).pinned, false);
  assert.ok(undoRes.undone.some((s) => s.includes("reopened 1 tab(s)")));

  // runClaudeAgent uses max_tokens=12000 in organizeMode and skips getTabContent on nativeOnly tabs
  let contentCalls = 0;
  let sentMaxTokens = 0;
  let step = 0;
  await runClaudeAgent({
    settings: { provider: "anthropic", model: "claude-sonnet-4-6" },
    apiKey: "sk-ant-full-1234",
    prompt: "Organize everything",
    hints: { includeText: false, includeScreenshot: false, includeSidebar: true, organizeMode: true },
    executors: {
      async getSidebarAnalysis() {
        return { tabs: merged, groups: [], tabGroupsSupported: true, analysis };
      },
      async getTabContent() {
        contentCalls += 1;
        return {};
      },
    },
    async fetchImpl(_url, init) {
      step += 1;
      const body = JSON.parse(init.body);
      if (step === 1) {
        sentMaxTokens = body.max_tokens;
        return new Response(
          JSON.stringify({
            stop_reason: "tool_use",
            content: [{ type: "tool_use", id: "rt-nat", name: "read_tab", input: { tabId: folderDupe.id } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  assert.equal(sentMaxTokens, 12000);
  assert.equal(contentCalls, 0);

  // filterPlanAgainstLiveTabs allows close on nativeOnly tabs, strips nativeOnly from groups/pin/rename/ungroup
  let mixedStep = 0;
  const mixedRes = await runClaudeAgent({
    settings: { provider: "anthropic", model: "claude-sonnet-4-6" },
    apiKey: "sk-ant-safe-1234",
    prompt: "Clean up safely",
    hints: { includeText: false, includeScreenshot: false, includeSidebar: true, organizeMode: true },
    executors: {
      async getSidebarAnalysis() {
        return { tabs: merged, groups: [], tabGroupsSupported: true, analysis };
      },
    },
    async fetchImpl() {
      mixedStep += 1;
      if (mixedStep === 1) {
        return new Response(
          JSON.stringify({
            stop_reason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: "plan-safe",
                name: "propose_sidebar_plan",
                input: {
                  summary: "Close folder dupe, group live tab",
                  groups: [{ title: "Work", tabIds: [1, folderWork.id] }],
                  pin: [folderWork.id],
                  rename: [{ tabId: folderWork.id, title: "Should Strip" }],
                  ungroup: [folderWork.id],
                  close: [{ tabId: folderDupe.id, reason: "stale duplicate" }],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: "Safe plan ready." }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  assert.deepEqual(mixedRes.proposedPlan, {
    summary: "Close folder dupe, group live tab",
    // Sleeping tabs with a Dia id stay in group moves (native companion moves them); pin/rename/ungroup still strip them.
    groups: [{ title: "Work", tabIds: [1, folderWork.id] }],
    pin: [],
    unpin: [],
    close: [{ tabId: folderDupe.id, reason: "stale duplicate" }],
  });

  // applySidebarActions enforces maxMenuOps budget, blocks concurrent apply, and getSidebarState skips native when busy
  let releaseNativeMove;
  let stateWhileBusy = null;
  let concurrentRes = null;
  const busyNativeCalls = [];
  const busyApi = {
    tabs: {
      async query() {
        return mv3.map((t) => ({ ...t }));
      },
    },
    runtime: {
      sendNativeMessage(_host, req, cb) {
        busyNativeCalls.push(req);
        if (req.action === "dia_create_named_group") {
          releaseNativeMove = () => cb({ ok: true, movedCount: 1, skippedCount: 0 });
        } else {
          cb({ ok: true, updated: req.tabIds || [], failed: [] });
        }
      },
    },
  };

  const firstApply = applySidebarActions(
    {
      useNativeGroups: true,
      createGroups: [
        { title: "Work", tabIds: [1] },
        { title: "Extra", tabIds: [2] },
      ],
      tabMeta: {
        1: { diaId: "d-live-dupe", url: "https://dupe.test", title: "Live Dupe", pinned: false },
        2: { diaId: "d-folder-work", url: "https://work.test", title: "Work Hub", pinned: false },
      },
    },
    busyApi,
    { maxMenuOps: 1 },
  );

  // Yield briefly so applyInFlight is active while dia_create_named_group awaits
  await new Promise((r) => setTimeout(r, 15));
  concurrentRes = await applySidebarActions({ closeIds: [1] }, busyApi);
  stateWhileBusy = await getSidebarState({}, busyApi);
  releaseNativeMove();
  const firstRes = await firstApply;

  assert.match(concurrentRes.errors[0], /already in progress/);
  assert.equal(stateWhileBusy.applyBusy, true);
  assert.equal(busyNativeCalls.some((r) => r.action === "dia_profile_state"), false);
  assert.deepEqual(firstRes.groupedTabIds, [1]);
  assert.ok(firstRes.errors.some((e) => e.includes("Paused remaining menu moves after 1")));

  // sendNativeMessageSafe reuses an idle connectNative port (FIFO queued), auto-closes on idleMs, and tears down immediately on timeout
  resetNativePort();
  let connectCount = 0;
  let disconnectedCount = 0;
  const connectApi = {
    runtime: {
      connectNative() {
        connectCount += 1;
        let onMsg;
        return {
          onMessage: { addListener: (fn) => { onMsg = fn; } },
          onDisconnect: { addListener() {} },
          postMessage(msg) {
            const delayMs = msg.seq === 1 ? 15 : 5;
            setTimeout(() => onMsg({ ok: true, seq: msg.seq }), delayMs);
          },
          disconnect() {
            disconnectedCount += 1;
          },
        };
      },
    },
  };
  const [seq1, seq2] = await Promise.all([
    sendNativeMessageSafe("com.test.host", { action: "ping", seq: 1 }, 200, connectApi, { idleMs: 30 }),
    sendNativeMessageSafe("com.test.host", { action: "ping", seq: 2 }, 200, connectApi, { idleMs: 30 }),
  ]);
  assert.deepEqual(seq1, { ok: true, seq: 1 });
  assert.deepEqual(seq2, { ok: true, seq: 2 });
  assert.equal(connectCount, 1);
  assert.equal(disconnectedCount, 0);
  await new Promise((r) => setTimeout(r, 55));
  assert.equal(disconnectedCount, 1);

  let timeoutConnects = 0;
  const timeoutApi = {
    runtime: {
      connectNative() {
        timeoutConnects += 1;
        let onMsg;
        return {
          onMessage: { addListener: (fn) => { onMsg = fn; } },
          onDisconnect: { addListener() {} },
          postMessage(msg) {
            if (msg.reply) setTimeout(() => onMsg({ ok: true, fresh: true }), 5);
          },
          disconnect() {
            disconnectedCount += 1;
          },
        };
      },
    },
  };
  const connectTimeout = await sendNativeMessageSafe("com.test.host", { action: "ping", reply: false }, 20, timeoutApi);
  assert.equal(connectTimeout.ok, false);
  assert.match(connectTimeout.error, /timed out/);
  assert.equal(disconnectedCount, 2);
  const afterTimeout = await sendNativeMessageSafe("com.test.host", { action: "ping", reply: true }, 200, timeoutApi, { idleMs: 0 });
  assert.deepEqual(afterTimeout, { ok: true, fresh: true });
  assert.equal(timeoutConnects, 2);
  resetNativePort();

  // undoLastSidebarActions batches closedTabs, discards reopened tabs, and preserves remainder
  const discardedIds = [];
  const reopenedUrls = [];
  const undoSession = makeMemStorage({
    diaAgentLastUndo: {
      createdAt: "2026-12-16T00:00:00Z",
      closedTabs: [
        { url: "chrome://settings" },
        { url: "https://one.test" },
        { url: "https://two.test" },
        { url: "https://three.test" },
      ],
    },
  });
  let nextCreatedId = 500;
  const batchApi = {
    tabs: {
      async create(opts) {
        reopenedUrls.push(opts.url);
        nextCreatedId += 1;
        return { id: nextCreatedId };
      },
      async discard(id) {
        discardedIds.push(id);
      },
    },
    storage: { session: undoSession },
  };
  const undoBatch1 = await undoLastSidebarActions(null, batchApi, { maxReopenTabs: 2 });
  assert.deepEqual(reopenedUrls, ["https://one.test", "https://two.test"]);
  assert.deepEqual(discardedIds, [501, 502]);
  assert.equal(undoBatch1.remainingClosed, 1);
  assert.match(undoBatch1.errors[0], /click Undo again for remaining 1/);
  assert.equal(undoSession.dump().diaAgentLastUndo.closedTabs.length, 1);

  const undoBatch2 = await undoLastSidebarActions(null, batchApi, { maxReopenTabs: 2 });
  assert.deepEqual(reopenedUrls, ["https://one.test", "https://two.test", "https://three.test"]);
  assert.equal(undoBatch2.remainingClosed, 0);
  assert.deepEqual(undoBatch2.errors, []);
  assert.equal("diaAgentLastUndo" in undoSession.dump(), false);

  // applySidebarActions blocks nativeOnly from createGroups, honors movedDiaIds, and chunks >200 nativeClose
  const nativeCalls = [];
  const bulkTabMeta = {};
  const bulkCloseIds = [];
  for (let i = 1; i <= 205; i += 1) {
    const id = 1000 + i;
    bulkCloseIds.push(id);
    bulkTabMeta[id] = { diaId: `d-close-${i}`, url: `https://c.test/${i}`, title: `C${i}`, pinned: false, nativeOnly: true };
  }
  bulkTabMeta[2001] = { diaId: "d-sleep", url: "https://s.test", title: "Sleep", pinned: false, nativeOnly: true };
  bulkTabMeta[2002] = { diaId: "d-live-a", url: "https://a.test", title: "LiveA", pinned: false, nativeOnly: false };
  bulkTabMeta[2003] = { diaId: "d-live-b", url: "https://b.test", title: "LiveB", pinned: false, nativeOnly: false };

  const chunkApi = {
    tabs: {
      async query() {
        return [{ id: 99, url: "https://other.test", pinned: false }];
      },
    },
    runtime: {
      sendNativeMessage(_host, req, cb) {
        nativeCalls.push(req);
        if (req.action === "dia_close_tabs") {
          cb({ ok: true, closed: req.tabIds, pinned: [], missing: [] });
        } else if (req.action === "dia_create_named_group") {
          cb({ ok: true, movedCount: 1, movedDiaIds: ["d-live-a"], skippedCount: 1 });
        } else {
          cb({ ok: false, error: `Unexpected ${req.action}` });
        }
      },
    },
    storage: { session: makeMemStorage() },
  };

  const guardRes = await applySidebarActions(
    {
      useNativeGroups: true,
      closeIds: bulkCloseIds,
      createGroups: [{ title: "Mixed", tabIds: [2001, 2002, 2003] }],
      tabMeta: bulkTabMeta,
    },
    chunkApi,
  );
  const closeBatches = nativeCalls.filter((c) => c.action === "dia_close_tabs").map((c) => c.tabIds.length);
  assert.deepEqual(closeBatches, [200, 5]);
  const grpCall = nativeCalls.find((c) => c.action === "dia_create_named_group");
  // Sleeping tabs with a Dia id are moved by the native companion instead of being skipped.
  assert.deepEqual(grpCall.diaIds, ["d-sleep", "d-live-a", "d-live-b"]);
  assert.deepEqual(guardRes.groupedTabIds, [2002]);
  assert.ok(!guardRes.errors.some((e) => e.includes("unloaded/folder tab")));

  // normalizeOrganizePlan normalizes subfolder titles, caps >5 levels, and drops malformed ">"
  assert.equal(MAX_GROUP_DEPTH, 5);
  const subPlan = normalizeOrganizePlan({
    summary: "Nested cleanup",
    groups: [
      { title: "Job Hunt>  Prep ", tabIds: [1, 2] },
      { title: "A > B > C > D > E > F", tabIds: [3] },
      { title: ">", tabIds: [4] },
    ],
  });
  assert.deepEqual(
    subPlan.groups.map((g) => g.title),
    ["Job Hunt > Prep", "A > B > C > D > E"],
  );

  // onDisconnect when repliedOnce is false fails queued callers fast without spawning a second host
  resetNativePort();
  let crashConnects = 0;
  const crashApi = {
    runtime: {
      connectNative() {
        crashConnects += 1;
        let onDisc;
        return {
          onMessage: { addListener() {} },
          onDisconnect: { addListener: (fn) => { onDisc = fn; } },
          postMessage() {
            setTimeout(() => onDisc(), 10);
          },
          disconnect() {},
        };
      },
    },
  };
  const [c1, c2] = await Promise.all([
    sendNativeMessageSafe("com.test.host", { action: "ping" }, 200, crashApi),
    sendNativeMessageSafe("com.test.host", { action: "dia_profile_state" }, 200, crashApi),
  ]);
  assert.equal(c1.ok, false);
  assert.equal(c2.ok, false);
  assert.equal(crashConnects, 1);
  resetNativePort();
});

test("dia-features helpers handle @mentions, /skills, memory, threads, YouTube transcript, and nested generic groups", () => {
  // Trigger detection & replacement
  assert.deepEqual(detectTriggerToken("compare @gh", 11), { kind: "@", query: "gh", start: 8, end: 11 });
  assert.deepEqual(detectTriggerToken("/summ", 5), { kind: "/", query: "summ", start: 0, end: 5 });
  assert.equal(detectTriggerToken("email@test.com", 14), null);
  assert.deepEqual(replaceTriggerToken("check @gh please", 6, 9, ""), { text: "check please", cursorPos: 6 });

  const candidates = filterMentionCandidates(
    [
      { id: 10, url: "https://github.com/org", title: "GitHub PR", liveInWindow: true },
      { id: 11, url: "https://mail.test", title: "Mail", nativeOnly: true },
    ],
    "git",
    true,
  );
  assert.equal(candidates[0].id, 10);
  const allMentionTypes = filterMentionCandidates([], "", true);
  assert.ok(allMentionTypes.some((c) => c.id === "history"));
  assert.ok(allMentionTypes.some((c) => c.id === "bookmarks"));

  // Skills merge & expansion
  const skills = mergeSkills([
    { slug: "/standup!", description: "Standup", prompt: "Bullets: {{input}}" },
  ]);
  const exp = expandSkillPrompt("/standup today's PRs", skills);
  assert.equal(exp.expandedPrompt, "Bullets: today's PRs");
  assert.equal(expandSkillPrompt("/organize", skills).organizeMode, true);

  // Memory
  let mem = normalizeMemory({ aboutMe: "Prefer TS.", facts: ["Use strict types"] });
  mem = addMemoryFact(mem, "use strict types");
  mem = addMemoryFact(mem, "Working on Dia MCP");
  assert.equal(mem.facts.length, 2);
  const block = formatMemoryBlock(mem);
  assert.match(block, /Prefer TS\./);
  assert.match(block, /Working on Dia MCP/);

  // Threads redact inline secrets and cap count
  const threads = upsertThread([], {
    id: "t1",
    title: "",
    messages: [
      { role: "user", content: "Key sk-ant-1234567890abcdef test" },
      { role: "assistant", content: "Ok", webSources: [{ title: "Docs", url: "https://docs.example.com" }] },
    ],
  });
  assert.equal(threads.length, 1);
  assert.match(threads[0].messages[0].content, /\[redacted-key\]/);
  assert.equal(deleteThread(threads, "t1").length, 0);

  // YouTube transcript (json3 & XML)
  const json3 = JSON.stringify({
    events: [{ segs: [{ utf8: "Hello " }, { utf8: "world\n" }] }, { segs: [{ utf8: "from Dia" }] }],
  });
  assert.equal(extractYouTubeTranscriptText(json3), "Hello world from Dia");
  const xml = `<transcript><text start="0" dur="2">First &amp;amp; line</text><text>Second &quot;ok&quot;</text></transcript>`;
  assert.match(extractYouTubeTranscriptText(xml), /First .* line Second "ok"/);

  // Nested genericGroups detection in analyzeSidebar
  const nestedAnalysis = analyzeSidebar([], [{ id: -1, title: "Work > Group 64" }]);
  assert.deepEqual(nestedAnalysis.compactForAi.genericGroups, ["Work > Group 64"]);
});

test("runClaudeAgent handles @mentioned tabs, memory injection, remember_fact, and web_search citations", async () => {
  const remembered = [];
  let sentSystemText = "";
  let sentTools = [];
  let capturedPromptText = "";
  let step = 0;

  const res = await runClaudeAgent({
    settings: { provider: "anthropic", model: "claude-sonnet-4-6" },
    apiKey: "sk-ant-features-1234",
    prompt: "Compare @Tab and check news",
    memory: { aboutMe: "Concise engineer", facts: ["Prefer Bun"] },
    hints: {
      includeText: false,
      includeScreenshot: false,
      enableWebSearch: true,
      mentionedTabs: [{ id: 42, title: "Target Spec", url: "https://spec.example.com", nativeOnly: false }],
    },
    executors: {
      async getTabContent({ tabId }) {
        assert.equal(tabId, 42);
        return { title: "Target Spec", url: "https://spec.example.com", headings: ["Overview"], text: "Spec details" };
      },
      async rememberFact(fact) {
        remembered.push(fact);
      },
    },
    async fetchImpl(_url, init) {
      step += 1;
      const body = JSON.parse(init.body);
      if (step === 1) {
        sentSystemText = body.system?.[0]?.text || "";
        sentTools = body.tools || [];
        capturedPromptText = JSON.stringify(body.messages);
        return new Response(
          JSON.stringify({
            stop_reason: "tool_use",
            content: [
              { type: "server_tool_use", id: "srv-1", name: "web_search", input: { query: "spec" } },
              {
                type: "web_search_tool_result",
                tool_use_id: "srv-1",
                content: [{ type: "web_search_result", title: "Live Docs", url: "https://live.example.com" }],
              },
              { type: "tool_use", id: "tu-mem", name: "remember_fact", input: { fact: "Uses Dia browser" } },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Compared cleanly." }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  assert.match(sentSystemText, /<user_memory>/);
  assert.match(sentSystemText, /Concise engineer/);
  assert.ok(sentTools.some((t) => t.name === WEB_SEARCH_TOOL.name && t.type === WEB_SEARCH_TOOL.type));
  assert.match(capturedPromptText, /mentioned_tab/);
  assert.match(capturedPromptText, /Spec details/);
  assert.deepEqual(remembered, ["Uses Dia browser"]);
  assert.deepEqual(res.webSources, [{ title: "Live Docs", url: "https://live.example.com" }]);
  assert.equal(res.text, "Compared cleanly.");
});

test("buildAnthropicPayload puts cache_control on last custom tool, not web_search_20250305", () => {
  const payload = buildAnthropicPayload({
    settings: { model: "claude-sonnet-4-6" },
    apiKey: "sk-ant-test-1234",
    messages: [{ role: "user", content: "Search news" }],
    tools: [...CLAUDE_TOOLS, WEB_SEARCH_TOOL],
  });

  const sentTools = payload.body.tools;
  assert.equal(sentTools[sentTools.length - 1].name, WEB_SEARCH_TOOL.name);
  assert.equal(sentTools[sentTools.length - 1].cache_control, undefined);
  assert.deepEqual(sentTools[sentTools.length - 2].cache_control, { type: "ephemeral" });
});

test("compactUrlForAi preserves distinguishing paths/queries and redacts tracking & OAuth secrets", () => {
  assert.equal(
    compactUrlForAi("https://www.vast.ai/pricing/?utm_source=x&state=secret123&gpu=h100#plans"),
    "vast.ai/pricing?gpu=h100#plans",
  );
  assert.equal(
    compactUrlForAi("https://mcp.acme.example:8443/EmployeeStats/?tab=staffing&token=abc#label/OTA+RES/FMfcgzQjhTCBqcbwwhwPDrfmndblFcJC"),
    "mcp.acme.example:8443/EmployeeStats?tab=staffing#label/OTA+RES",
  );
  assert.equal(compactUrlForAi("dia://extensions/"), "dia://extensions/");
});

test("analyzeSidebar includes compact URLs, liveUnpinnedIds, and keeps same-title distinct URLs separate", () => {
  const tabs = [
    { id: 1, title: "Pricing", url: "https://vast.ai/pricing", pinned: false, liveInWindow: true },
    { id: 2, title: "Pricing", url: "https://runpod.io/pricing", pinned: false, liveInWindow: true },
    { id: 3, title: "Sleeping Tab", url: "https://sleeping.example.com/a", pinned: false, liveInWindow: false },
    { id: 4, title: "Calendar", url: "https://calendar.google.com/", pinned: true, liveInWindow: true },
  ];
  const res = analyzeSidebar(tabs, []);
  assert.equal(res.duplicates.length, 0);
  assert.equal(res.stats.liveUnpinned, 2);
  assert.deepEqual(res.compactForAi.liveUnpinnedIds, [1, 2]);
  assert.equal(res.compactForAi.tabs[0].url, "vast.ai/pricing");
  assert.equal(res.compactForAi.tabs[1].url, "runpod.io/pricing");
});

test("filterPlanAgainstLiveTabs caps grouped tabs at 120 and keeps sleeping tabs only when they have a Dia id", () => {
  assert.equal(MAX_GROUPED_TABS_PER_PLAN, 120);
  const live = (i) => ({ id: i, title: `Tab ${i}`, url: `https://app.example.com/item/${i}`, pinned: false, liveInWindow: true });
  const tabs = [
    ...Array.from({ length: 125 }, (_, i) => live(i + 1)),
    { id: 98, title: "Sleeping filed", url: "https://s.example.com/a", pinned: false, nativeOnly: true, diaId: "d-98" },
    { id: 999, title: "Sleeping no id", url: "https://s.example.com/b", pinned: false, nativeOnly: true },
  ];
  const plan = filterPlanAgainstLiveTabs(
    {
      summary: "Scale test",
      groups: [
        { title: "AI Tools > Inference", tabIds: [...Array.from({ length: 100 }, (_, i) => i + 1), 98, 999] },
        { title: "AI Tools > Eval", tabIds: Array.from({ length: 25 }, (_, i) => i + 101) },
      ],
    },
    tabs,
  );
  assert.ok(plan.groups[0].tabIds.includes(98));
  assert.ok(!plan.groups[0].tabIds.includes(999));
  assert.equal(
    plan.groups.reduce((n, g) => n + g.tabIds.length, 0),
    120,
  );
});

test("auth-redirect detection, unwrapping, duplicate safety, and pre-redirect URL memory protect expired sessions", () => {
  assert.equal(isAuthRedirectUrl("https://idp.university.example.edu/idp/profile/SAML2/Redirect/SSO"), true);
  assert.equal(isAuthRedirectUrl("https://supabase.com/dashboard/sign-in?returnTo=/project/abc"), true);
  assert.equal(isAuthRedirectUrl("https://discord.com/login?redirect_to=%2Flogin%3Fredirect_to%3D%2Fapp"), true);
  assert.equal(isAuthRedirectUrl("https://supabase.com/dashboard/project/abc"), false);

  assert.equal(
    unwrapAuthRedirectUrl("https://supabase.com/dashboard/sign-in?returnTo=/project/abc"),
    "https://supabase.com/project/abc",
  );
  assert.equal(
    unwrapAuthRedirectUrl("https://app.na-3.action1.com/login?url=https://app.na-3.action1.com/endpoints"),
    "https://app.na-3.action1.com/endpoints",
  );
  assert.equal(
    unwrapAuthRedirectUrl("https://discord.com/login?redirect_to=%2Flogin%3Fredirect_to%3D%2Fchannels"),
    "",
  );

  // recordTabOriginalUrl stores real URLs and refuses to overwrite them with auth redirects
  const store = {};
  assert.equal(recordTabOriginalUrl(store, { id: 10, url: "https://checkin.acme.example/shift", title: "Shift" }), true);
  assert.equal(recordTabOriginalUrl(store, { id: 10, url: "https://auth.acme.example/login", title: "Login" }), false);
  assert.equal(store["10"].url, "https://checkin.acme.example/shift");

  const tabs = [
    { id: 1, title: "weblogin idp", url: "https://idp.university.example.edu/idp/profile/SAML2/Redirect/SSO", pinned: false },
    { id: 2, title: "weblogin idp", url: "https://idp.university.example.edu/idp/profile/SAML2/Redirect/SSO", pinned: false },
    { id: 3, title: "Sign in | Supabase", url: "https://supabase.com/dashboard/sign-in?returnTo=/project/alpha", pinned: false },
    { id: 4, title: "Sign in | Supabase", url: "https://supabase.com/dashboard/sign-in?returnTo=/project/beta", pinned: false },
    {
      id: 5,
      title: "Login | App",
      url: "https://app.example.com/login",
      lastRealUrl: "https://app.example.com/reports/q4",
      pinned: false,
    },
  ];
  const res = analyzeSidebar(tabs, []);
  assert.equal(res.duplicates.length, 0);
  assert.equal(res.compactForAi.tabs[0].authBounce, true);
  assert.equal(res.compactForAi.tabs[0].intendedUrl, undefined);
  assert.equal(res.compactForAi.tabs[2].intendedUrl, "supabase.com/project/alpha");
  assert.equal(res.compactForAi.tabs[3].intendedUrl, "supabase.com/project/beta");
  assert.equal(res.compactForAi.tabs[4].intendedUrl, "app.example.com/reports/q4");
});

test("buildFilesystemSkeleton and priorityLiveUnpinnedIds render 5-level tree and flag loose + Group N tabs", () => {
  const groups = [
    { id: -1, title: "Work > Dev > Backend > API > Auth", pinned: false },
    { id: -2, title: "Group 67", pinned: false },
  ];
  const tabs = [
    { id: 10, title: "Token Spec", url: "https://spec.example.com/jwt", pinned: false, liveInWindow: true, groupPath: "Work > Dev > Backend > API > Auth", isLoose: false },
    { id: 11, title: "Trapped Live", url: "https://app.example.com/trapped", pinned: false, liveInWindow: true, groupPath: "Group 67", isLoose: false },
    { id: 12, title: "Loose Root", url: "https://news.example.com/story", pinned: false, liveInWindow: true, isLoose: true },
  ];
  const res = analyzeSidebar(tabs, groups);
  assert.deepEqual(res.compactForAi.priorityLiveUnpinnedIds, [11, 12]);
  const skel = buildFilesystemSkeleton(tabs, groups);
  assert.match(skel, /Auth\/ \(1 tabs\)/);
  assert.match(skel, /Group 67\/ \(1 tabs\) \[AUTO-NAMED SHELL/);
  assert.match(skel, /\[Loose Unfiled Root Tabs\] \(1 tabs/);
  assert.match(skel, /#12 \[live\] Loose Root/);
});

test("analyzeSidebar with AX scan keeps unseen tabs out of Loose Root Tabs", () => {
  const tabs = [
    { id: 1, title: "Filed", url: "https://b.test/x", groupPath: "Work > Docs", isLoose: false, liveInWindow: true },
    { id: 2, title: "Loose", url: "https://c.test", isLoose: true, liveInWindow: true },
    { id: 3, title: "Unseen", url: "https://d.test", liveInWindow: true },
  ];
  const ai = analyzeSidebar(tabs, []).compactForAi;
  assert.match(ai.filesystemSkeleton, /Docs\/ \(1 tabs\)/);
  assert.match(ai.filesystemSkeleton, /\[Unlocated Tabs\] \(1 tabs/);
  assert.match(ai.filesystemSkeleton, /\[Loose Unfiled Root Tabs\] \(1 tabs/);
  assert.deepEqual(ai.priorityLiveUnpinnedIds, [2]);

  const noScan = analyzeSidebar(tabs.map(({ isLoose, ...t }) => t), []).compactForAi;
  assert.deepEqual(noScan.priorityLiveUnpinnedIds, [2, 3]);
});

test("getSidebarState shares one expanded scan on its own native port and reuses it until an apply", async () => {
  const ports = [];
  const pooledCalls = [];
  const api = {
    tabs: { async query() { return [{ id: 2, url: "https://docs.test", pinned: false, windowId: 1 }]; } },
    runtime: {
      connectNative() {
        const port = { msgL: [], discL: [], posted: [] };
        port.onMessage = { addListener: (f) => port.msgL.push(f) };
        port.onDisconnect = { addListener: (f) => port.discL.push(f) };
        port.disconnect = () => {};
        port.postMessage = (req) => {
          port.posted.push(req);
          if (!req.expandAll) {
            pooledCalls.push(req);
            return;
          }
          setTimeout(() => port.msgL.forEach((f) =>
            f({ ok: true, tabs: [{ id: "d2", url: "https://docs.test", isPinned: false }], treeSkeleton: "tree" }),
          ), 5);
        };
        ports.push(port);
        return port;
      },
    },
  };
  const [a, b] = await Promise.all([getSidebarState({ expandAll: true }, api), getSidebarState({ expandAll: true }, api)]);
  const expandPorts = ports.filter((p) => p.posted.some((r) => r.expandAll));
  assert.equal(expandPorts.length, 1, "concurrent callers share one expanded scan");
  assert.equal(expandPorts[0].posted.length, 1, "expanded scan uses a dedicated port");
  assert.strictEqual(a, b);
  await getSidebarState({ expandAll: true }, api);
  assert.equal(ports.filter((p) => p.posted.some((r) => r.expandAll)).length, 1, "reused within TTL");
  await applySidebarActions({}, api);
  await getSidebarState({ expandAll: true }, api);
  assert.equal(ports.filter((p) => p.posted.some((r) => r.expandAll)).length, 2, "apply invalidates the cache");
});
