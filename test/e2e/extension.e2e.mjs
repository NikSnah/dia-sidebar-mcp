import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EXT_DIR = path.join(ROOT_DIR, "extension");

function findChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const cacheDir = path.join(os.homedir(), "Library/Caches/ms-playwright");
  if (fs.existsSync(cacheDir)) {
    const dirs = fs
      .readdirSync(cacheDir)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
    for (const dir of dirs) {
      const candidates = [
        path.join(cacheDir, dir, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
        path.join(cacheDir, dir, "chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
        path.join(cacheDir, dir, "chrome-linux/chrome"),
      ];
      for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return chromium.executablePath();
}

function sendSse(res, events) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    "Access-Control-Allow-Origin": "*",
  });
  for (const ev of events) {
    res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
  }
  res.end();
}

function extractMessageText(msg) {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((b) => b?.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

function createFixtureAndMockServer() {
  const apiRequests = [];

  const htmlPages = {
    "/vast/pricing": "<!doctype html><html><head><title>Pricing</title></head><body><main><h1>Vast GPU Cloud</h1><p>H100 pricing $2.10/hr on Vast clusters.</p></main></body></html>",
    "/runpod/pricing": "<!doctype html><html><head><title>Pricing</title></head><body><main><h1>RunPod Serverless</h1><p>Serverless GPU endpoints on RunPod.</p></main></body></html>",
    "/acme/EmployeeStats": "<!doctype html><html><head><title>mcp.acme.example</title></head><body><main><h1>Staffing Roster</h1><p>Wednesday staffing ops board.</p></main></body></html>",
    "/amd/program": "<!doctype html><html><head><title>AMD AI Program</title></head><body><main><h1>AMD Developer Program</h1><p>AI developer cloud grants and ROCm docs.</p></main></body></html>",
    "/docs/mcp": "<!doctype html><html><head><title>MCP Guide</title></head><body><main><h1>Model Context Protocol</h1><p>MCP specification and server tools overview.</p></main></body></html>",
    "/dashboard/sign-in": "<!doctype html><html><head><title>Sign in | Dashboard</title></head><body><main><h1>Sign in</h1><p>Session expired</p></main></body></html>",
    "/idp/profile/SAML2/Redirect/SSO": "<!doctype html><html><head><title>weblogin idp | University of Toronto</title></head><body><main><h1>Weblogin</h1><p>SAML SSO</p></main></body></html>",
    "/app/login": "<!doctype html><html><head><title>Login</title></head><body><main><h1>Sign in to continue</h1></main></body></html>",
  };

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "*",
        "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
      });
      res.end();
      return;
    }

    if (req.method === "GET" && htmlPages[reqUrl.pathname]) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(htmlPages[reqUrl.pathname]);
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/v1/messages") {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      apiRequests.push({ headers: req.headers, body });

      if (body.stream === false) {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
        });
        res.end(
          JSON.stringify({
            id: "msg_ping",
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 10, output_tokens: 1 },
          }),
        );
        return;
      }

      const lastMsg = body.messages?.[body.messages.length - 1];
      const hasToolResult =
        lastMsg?.role === "user" &&
        Array.isArray(lastMsg.content) &&
        lastMsg.content.some((b) => b?.type === "tool_result");

      // Find the latest user prompt message containing text (not pure tool_result)
      let latestUserText = "";
      for (let i = (body.messages?.length || 0) - 1; i >= 0; i -= 1) {
        const m = body.messages[i];
        if (m.role !== "user") continue;
        const txt = extractMessageText(m);
        if (txt.trim()) {
          latestUserText = txt;
          break;
        }
      }

      const sidebarMatch = latestUserText.match(/<prefetched_sidebar>\s*([\s\S]*?)\s*<\/prefetched_sidebar>/);

      if (sidebarMatch) {
        if (hasToolResult) {
          sendSse(res, [
            { type: "message_start", message: { usage: { input_tokens: 500, output_tokens: 1 } } },
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            {
              type: "content_block_delta",
              index: 0,
              delta: {
                type: "text_delta",
                text: "## Sidebar Plan\n- **AI Tools > GPU Pricing**: grouped both `Pricing` tabs (`/vast/pricing` & `/runpod/pricing`) by actual link.\n- **Pinned**: `/docs/mcp`.\n- **Closed**: exact duplicate `/amd/program`.",
              },
            },
            { type: "content_block_stop", index: 0 },
            { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 65 } },
            { type: "message_stop" },
          ]);
          return;
        }

        const sidebar = JSON.parse(sidebarMatch[1]);
        const tabs = sidebar.tabs || [];
        const vastTab = tabs.find((t) => String(t.url || "").includes("/vast/pricing"));
        const runpodTab = tabs.find((t) => String(t.url || "").includes("/runpod/pricing"));
        const mcpTab = tabs.find((t) => String(t.url || "").includes("/docs/mcp"));
        const dupEntry = (sidebar.duplicates || []).find((d) =>
          String(d.normalizedUrl || "").includes("/amd/program"),
        );

        const planInput = {
          summary: "Group same-title GPU pricing tabs by URL into nested subgroup, pin MCP guide, close exact duplicate.",
          groups:
            vastTab && runpodTab
              ? [{ title: "AI Tools > GPU Pricing", tabIds: [vastTab.id, runpodTab.id] }]
              : [],
          pin: mcpTab ? [mcpTab.id] : [],
          close: dupEntry?.closeIds?.[0]
            ? [{ tabId: dupEntry.closeIds[0], reason: "Exact duplicate URL" }]
            : [],
        };

        sendSse(res, [
          { type: "message_start", message: { usage: { input_tokens: 700, output_tokens: 1 } } },
          {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "tu_plan_1",
              name: "propose_sidebar_plan",
              input: {},
            },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(planInput) },
          },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 90 } },
          { type: "message_stop" },
        ]);
        return;
      }

      // Chat turn with @mention + web_search + remember_fact + overflowing answer
      if (hasToolResult) {
        const longBullets = Array.from(
          { length: 22 },
          (_, i) => `- **Point ${i + 1}**: Vast H100 ($2.10/hr) vs RunPod serverless latency & cold-start notes.`,
        ).join("\n");
        sendSse(res, [
          { type: "message_start", message: { usage: { input_tokens: 450, output_tokens: 1 } } },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "text_delta",
              text: `## GPU Brief\nCompared attached tab and web sources:\n\n${longBullets}`,
            },
          },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 180 } },
          { type: "message_stop" },
        ]);
        return;
      }

      sendSse(res, [
        { type: "message_start", message: { usage: { input_tokens: 420, output_tokens: 1 } } },
        {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "server_tool_use",
            id: "srv_ws_1",
            name: "web_search",
            input: { query: "GPU pricing benchmark" },
          },
        },
        {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "web_search_tool_result",
            tool_use_id: "srv_ws_1",
            content: [
              {
                type: "web_search_result",
                title: "GPU Benchmark Guide",
                url: "https://docs.example.com/gpu-guide",
              },
            ],
          },
        },
        {
          type: "content_block_start",
          index: 2,
          content_block: {
            type: "tool_use",
            id: "tu_mem_1",
            name: "remember_fact",
            input: {},
          },
        },
        {
          type: "content_block_delta",
          index: 2,
          delta: {
            type: "input_json_delta",
            partial_json: JSON.stringify({ fact: "Prefers concise bullet summaries" }),
          },
        },
        { type: "content_block_stop", index: 2 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 55 } },
        { type: "message_stop" },
      ]);
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  return { server, apiRequests };
}

test("Playwright MV3 Chromium E2E: vault, skills, @mentions, web citations, auto-scroll, URL-first organize apply+undo, debugger", { timeout: 120_000 }, async () => {
  const executablePath = findChromiumExecutable();
  const { server, apiRequests } = createFixtureAndMockServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const baseFixtureUrl = `http://127.0.0.1:${port}`;

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dia-ext-e2e-"));
  const pageErrors = [];
  let context = null;

  try {
    const launchArgs = [
      `--disable-extensions-except=${EXT_DIR}`,
      `--load-extension=${EXT_DIR}`,
      "--no-first-run",
      "--no-default-browser-check",
    ];
    if (process.env.HEADED !== "1") {
      launchArgs.unshift("--headless=new");
    }

    context = await chromium.launchPersistentContext(userDataDir, {
      executablePath,
      headless: false,
      args: launchArgs,
    });

    const sw =
      context.serviceWorkers()[0] ||
      (await context.waitForEvent("serviceworker", { timeout: 15_000 }));
    const extensionId = new URL(sw.url()).host;

    const trackErrors = (page) => {
      page.on("pageerror", (err) => pageErrors.push(err.message));
    };

    // Open 6 fixture tabs in the isolated Chromium window (same-title Vast & RunPod + duplicate /amd/program)
    const firstTab = context.pages()[0] || (await context.newPage());
    trackErrors(firstTab);
    await firstTab.goto(`${baseFixtureUrl}/docs/mcp`, { waitUntil: "domcontentloaded" });

    let acmeTab = null;
    for (const route of [
      "/vast/pricing",
      "/runpod/pricing",
      "/acme/EmployeeStats",
      "/amd/program",
      "/amd/program",
      "/dashboard/sign-in?returnTo=/project/alpha",
      "/dashboard/sign-in?returnTo=/project/beta",
      "/idp/profile/SAML2/Redirect/SSO",
      "/idp/profile/SAML2/Redirect/SSO",
    ]) {
      const p = await context.newPage();
      trackErrors(p);
      await p.goto(`${baseFixtureUrl}${route}`, { waitUntil: "domcontentloaded" });
      if (route === "/acme/EmployeeStats") acmeTab = p;
    }

    // Wait for background onUpdated + debounced storage flush to record /acme/EmployeeStats before redirecting to /app/login
    await sw.evaluate(async (base) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const data = await chrome.storage.local.get(["diaAgentTabOriginals"]);
        const vals = Object.values(data?.diaAgentTabOriginals || {});
        if (vals.some((v) => String(v?.url || "").includes(`${base}/acme/EmployeeStats`))) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("Timed out waiting for diaAgentTabOriginals to record /acme/EmployeeStats");
    }, baseFixtureUrl);
    await acmeTab.goto(`${baseFixtureUrl}/app/login`, { waitUntil: "domcontentloaded" });

    // 1. Settings (options.html): Endpoint, AES-256-GCM lock/unlock, Test connection, Memory & Custom Skill
    const optionsPage = await context.newPage();
    trackErrors(optionsPage);
    await optionsPage.goto(`chrome-extension://${extensionId}/options.html`, { waitUntil: "domcontentloaded" });

    await optionsPage.selectOption("#providerSelect", "anthropic");
    await optionsPage.fill("#baseUrlInput", `${baseFixtureUrl}/v1`);
    await optionsPage.fill("#modelInput", "claude-sonnet-4-6");
    await optionsPage.click("#saveEndpointBtn");
    await optionsPage.waitForFunction(() =>
      document.querySelector("#endpointStatus")?.textContent?.includes("Endpoint saved."),
    );

    await optionsPage.fill("#apiKeyInput", "sk-ant-e2e-test-9999");
    await optionsPage.fill("#passphraseInput", "e2e-test-passphrase-1234");
    await optionsPage.click("#saveKeyBtn");
    await optionsPage.waitForFunction(() =>
      document.querySelector("#vaultBadge")?.textContent?.includes("Unlocked for session"),
    );
    assert.equal(await optionsPage.inputValue("#apiKeyInput"), "");

    await optionsPage.click("#lockBtn");
    await optionsPage.waitForFunction(() =>
      document.querySelector("#vaultBadge")?.textContent?.includes("Encrypted on disk (locked"),
    );

    await optionsPage.fill("#unlockPassInput", "e2e-test-passphrase-1234");
    await optionsPage.click("#unlockBtn");
    await optionsPage.waitForFunction(() =>
      document.querySelector("#vaultBadge")?.textContent?.includes("Unlocked for session"),
    );

    await optionsPage.click("#testEndpointBtn");
    await optionsPage.waitForFunction(() =>
      document.querySelector("#endpointStatus")?.textContent?.includes("Connected (anthropic"),
    );
    assert.equal(apiRequests[0].headers["x-api-key"], "sk-ant-e2e-test-9999");

    await optionsPage.fill("#aboutMeInput", "Systems engineer on macOS");
    await optionsPage.click("#saveMemoryBtn");
    await optionsPage.waitForFunction(() =>
      document.querySelector("#memoryStatus")?.textContent?.includes("Profile & memory saved."),
    );

    await optionsPage.fill("#skillSlugInput", "brief");
    await optionsPage.fill("#skillLabelInput", "Quick brief");
    await optionsPage.fill("#skillPromptInput", "Give a 2-bullet brief: {{input}}");
    await optionsPage.click("#addSkillBtn");
    await optionsPage.waitForFunction(() =>
      document.querySelector("#skillsStatus")?.textContent?.includes("Saved /brief."),
    );

    await optionsPage.close();

    // 2. Sidepanel Chat (sidepanel.html): /skill + @tab autocomplete, Web citations, remember_fact, scroll, persistence
    const sidePage = await context.newPage();
    trackErrors(sidePage);
    await sidePage.setViewportSize({ width: 420, height: 760 });
    await sidePage.goto(`chrome-extension://${extensionId}/sidepanel.html`, { waitUntil: "domcontentloaded" });

    await sidePage.waitForSelector("#emptyHero:not(.hidden)");

    // Test '/' skill autocomplete
    await sidePage.click("#promptInput");
    await sidePage.fill("#promptInput", "/bri");
    await sidePage.waitForSelector("#autocompletePopover:not(.hidden)");
    assert.ok((await sidePage.textContent("#autocompletePopover")).includes("/brief"));
    await sidePage.press("#promptInput", "Enter");
    assert.ok((await sidePage.inputValue("#promptInput")).startsWith("/brief"));

    // Test '@' tab mention autocomplete + blur dismissal check
    await sidePage.type("#promptInput", "@Vast");
    await sidePage.waitForSelector("#autocompletePopover:not(.hidden)");
    await sidePage.dispatchEvent("#promptInput", "blur");
    await sidePage.waitForSelector("#autocompletePopover", { state: "hidden" });

    await sidePage.click("#promptInput");
    await sidePage.press("#promptInput", "End");
    await sidePage.dispatchEvent("#promptInput", "input");
    await sidePage.waitForSelector("#autocompletePopover:not(.hidden)");
    await sidePage.press("#promptInput", "Enter");
    await sidePage.waitForSelector("#attachedPills .attach-pill");

    // Enable Web search via visible pill toggle and send
    await sidePage.click("#webSearchToggleWrap");
    assert.equal(await sidePage.isChecked("#includeWebSearch"), true);
    await sidePage.type("#promptInput", "compare GPUs");
    await sidePage.press("#promptInput", "Enter");

    await sidePage.waitForSelector('.citations a[href="https://docs.example.com/gpu-guide"]', { timeout: 15_000 });
    await sidePage.waitForFunction(() =>
      document.body.innerText.includes("Point 22"),
    );

    // Check mock Anthropic payloads from the chat turn
    const chatStep1 = apiRequests[1].body;
    const sysText = chatStep1.system?.[0]?.text || "";
    assert.match(sysText, /<user_memory>/);
    assert.match(sysText, /Systems engineer on macOS/);
    const userPayloadJson = JSON.stringify(chatStep1.messages);
    assert.match(userPayloadJson, /mentioned_tab/);
    assert.match(userPayloadJson, /H100 pricing \$2\.10\/hr/);
    const lastTool = chatStep1.tools[chatStep1.tools.length - 1];
    assert.equal(lastTool.type, "web_search_20250305");
    assert.equal(lastTool.cache_control, undefined);
    assert.deepEqual(chatStep1.tools[chatStep1.tools.length - 2].cache_control, { type: "ephemeral" });

    // Verify remember_fact saved to storage
    const storedMem = await sw.evaluate(() => chrome.storage.local.get("diaAgentMemory"));
    assert.ok(storedMem.diaAgentMemory.facts.includes("Prefers concise bullet summaries"));

    // Verify #chatScroll scrolled as long response streamed
    const scrollState = await sidePage.evaluate(() => {
      const el = document.getElementById("chatScroll");
      return { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
    });
    assert.ok(scrollState.scrollHeight > scrollState.clientHeight, "Expected messages to overflow #chatScroll");
    assert.ok(scrollState.scrollTop > 0, `Expected #chatScroll.scrollTop > 0, got ${scrollState.scrollTop}`);

    // Reload sidepanel and verify saved thread persists & restores
    await sidePage.reload({ waitUntil: "domcontentloaded" });
    await sidePage.waitForFunction(() => {
      const sel = document.querySelector("#threadSelect");
      return sel && Array.from(sel.options).some((o) => o.textContent.includes("/brief"));
    });
    const threadVal = await sidePage.evaluate(() => {
      const sel = document.querySelector("#threadSelect");
      const opt = Array.from(sel.options).find((o) => o.textContent.includes("/brief"));
      return opt?.value || "";
    });
    await sidePage.selectOption("#threadSelect", threadVal);
    await sidePage.waitForFunction(() => document.body.innerText.includes("Point 22"));

    // 3. /organize URL-first plan -> Real Chromium Apply -> Real Chromium Undo
    const reqCountBeforeOrg = apiRequests.length;
    await sidePage.click("#newChatBtn");
    await sidePage.click("#aiOrganizeChip");
    await sidePage.waitForSelector(".plan-card", { timeout: 15_000 });

    const orgStep1 = apiRequests[reqCountBeforeOrg].body;
    const orgMsgStr = JSON.stringify(orgStep1.messages);
    const orgMatch = orgMsgStr.match(/<prefetched_sidebar>\\n([\s\S]*?)\\n<\/prefetched_sidebar>/);
    assert.ok(orgMatch, "Expected <prefetched_sidebar> in organize request");
    const parsedPrefetch = JSON.parse(JSON.parse(`"${orgMatch[1]}"`));

    const pricingEntries = parsedPrefetch.tabs.filter((t) => t.title === "Pricing");
    assert.equal(pricingEntries.length, 2);
    assert.notEqual(pricingEntries[0].url, pricingEntries[1].url);
    assert.ok(pricingEntries.some((t) => t.url.includes("/vast/pricing")));
    assert.ok(pricingEntries.some((t) => t.url.includes("/runpod/pricing")));
    assert.ok(parsedPrefetch.duplicates.some((d) => d.normalizedUrl.includes("/amd/program")));
    assert.ok(!parsedPrefetch.duplicates.some((d) => d.normalizedUrl.includes("pricing")));
    assert.ok(!parsedPrefetch.duplicates.some((d) => d.normalizedUrl.includes("/dashboard/sign-in")));
    assert.ok(!parsedPrefetch.duplicates.some((d) => d.normalizedUrl.includes("/idp/profile/SAML2")));
    assert.ok(!parsedPrefetch.duplicates.some((d) => d.normalizedUrl.includes("/project/alpha") || d.normalizedUrl.includes("/project/beta")));
    assert.ok(!parsedPrefetch.duplicates.some((d) => d.normalizedUrl.includes("/app/login")));

    const signInEntries = parsedPrefetch.tabs.filter((t) => String(t.url || "").includes("/dashboard/sign-in"));
    assert.equal(signInEntries.length, 2);
    assert.ok(signInEntries.every((t) => t.authBounce === true));
    assert.ok(signInEntries.some((t) => String(t.intendedUrl || "").includes("/project/alpha")));
    assert.ok(signInEntries.some((t) => String(t.intendedUrl || "").includes("/project/beta")));

    const bouncedLoginEntry = parsedPrefetch.tabs.find((t) => String(t.url || "").includes("/app/login"));
    assert.equal(bouncedLoginEntry?.authBounce, true);
    assert.ok(String(bouncedLoginEntry?.intendedUrl || "").includes("/acme/EmployeeStats"));

    assert.ok(Array.isArray(parsedPrefetch.liveUnpinnedIds) && parsedPrefetch.liveUnpinnedIds.length >= 10);

    const cardText = await sidePage.textContent(".plan-card");
    assert.match(cardText, /Group "AI Tools > GPU Pricing"/);
    assert.match(cardText, /vast\/pricing/);
    assert.match(cardText, /runpod\/pricing/);
    assert.match(cardText, /amd\/program/);

    await sidePage.click(".plan-card .plan-footer .primary-btn");
    await sidePage.waitForFunction(() =>
      document.querySelector(".plan-card .plan-footer .status-text")?.textContent?.includes("Done:"),
    );

    const postApplyState = await sw.evaluate(async (base) => {
      const tabs = await chrome.tabs.query({});
      const groups = await chrome.tabGroups.query({});
      return {
        amdCount: tabs.filter((t) => t.url === `${base}/amd/program`).length,
        mcpPinned: Boolean(tabs.find((t) => t.url === `${base}/docs/mcp`)?.pinned),
        vastGroupId: tabs.find((t) => t.url === `${base}/vast/pricing`)?.groupId,
        runpodGroupId: tabs.find((t) => t.url === `${base}/runpod/pricing`)?.groupId,
        groups: groups.map((g) => ({ id: g.id, title: g.title })),
      };
    }, baseFixtureUrl);

    assert.equal(postApplyState.amdCount, 1);
    assert.equal(postApplyState.mcpPinned, true);
    assert.ok(postApplyState.vastGroupId >= 0);
    assert.equal(postApplyState.vastGroupId, postApplyState.runpodGroupId);
    const createdGroup = postApplyState.groups.find((g) => g.id === postApplyState.vastGroupId);
    assert.equal(createdGroup?.title, "AI Tools > GPU Pricing");

    // Click Undo on the plan card
    await sidePage.click('.plan-card .plan-footer button:has-text("Undo")');
    await sidePage.waitForFunction(() =>
      document.querySelector(".plan-card .plan-footer .status-text")?.textContent?.includes("Undone:"),
    );

    const postUndoState = await sw.evaluate(async (base) => {
      const tabs = await chrome.tabs.query({});
      return {
        amdCount: tabs.filter((t) => t.url === `${base}/amd/program`).length,
        mcpPinned: Boolean(tabs.find((t) => t.url === `${base}/docs/mcp`)?.pinned),
        vastGroupId: tabs.find((t) => t.url === `${base}/vast/pricing`)?.groupId,
        runpodGroupId: tabs.find((t) => t.url === `${base}/runpod/pricing`)?.groupId,
      };
    }, baseFixtureUrl);

    assert.equal(postUndoState.amdCount, 2);
    assert.equal(postUndoState.mcpPinned, false);
    assert.equal(postUndoState.vastGroupId, -1);
    assert.equal(postUndoState.runpodGroupId, -1);

    // 4. Organize Tab view & Debugger (debug.html)
    await sidePage.click("#organizeTabBtn");
    await sidePage.waitForFunction(() =>
      document.querySelector("#organizeBody")?.textContent?.includes("Duplicates (1)"),
    );
    const orgBodyText = await sidePage.textContent("#organizeBody");
    assert.match(orgBodyText, /amd\/program/);
    assert.match(orgBodyText, /Parent > Subfolder/);

    const debugPage = await context.newPage();
    trackErrors(debugPage);
    await debugPage.goto(`chrome-extension://${extensionId}/debug.html`, { waitUntil: "domcontentloaded" });
    await debugPage.click("#diagBtn");
    await debugPage.waitForFunction(() =>
      document.querySelector("#diagGrid")?.textContent?.includes("tabsGroup"),
    );
    const diagText = await debugPage.textContent("#diagGrid");
    assert.match(diagText, /✓ sidePanel/);
    assert.match(diagText, /✓ tabsQuery/);
    assert.match(diagText, /✓ tabsGroup/);
    assert.match(diagText, /✓ webCrypto/);

    const logText = await debugPage.textContent("#logList");
    assert.ok(!logText.includes("sk-ant-e2e-test-9999"), "API key leaked into debugger log view");
    assert.equal(pageErrors.length, 0, `Uncaught page errors: ${pageErrors.join("; ")}`);
  } finally {
    if (context) await context.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});
