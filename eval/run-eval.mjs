#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { CLAUDE_MODEL_PRICING_PER_MTOK, estimateAgentCostUsd, runClaudeAgent } from "../extension/agent.js";
import { EVAL_FIXTURES } from "./fixtures.mjs";

export const MODEL_PRICING_PER_MTOK = CLAUDE_MODEL_PRICING_PER_MTOK;

export function estimateCostUsd(model, usage) {
  return estimateAgentCostUsd(model, usage) ?? estimateAgentCostUsd("claude-sonnet-4-6", usage) ?? 0;
}

export function scoreEvalCase(fixture, runResult) {
  const errors = [];
  const calledTools = new Set((runResult.toolEvents || []).map((e) => e.name));
  const liveTabs = fixture.sidebar?.tabs || [];
  const liveById = new Map(liveTabs.map((t) => [t.id, t]));

  for (const req of fixture.expect?.requiredTools || []) {
    if (!calledTools.has(req)) {
      errors.push(`missing required tool "${req}"`);
    }
  }
  for (const forb of fixture.expect?.forbiddenTools || []) {
    if (calledTools.has(forb)) {
      errors.push(`called forbidden tool "${forb}"`);
    }
  }

  const plan = runResult.proposedPlan || null;
  if (fixture.expect?.requirePlan && !plan) {
    errors.push("expected propose_sidebar_plan output");
  }

  let totalPlanIds = 0;
  let validPlanIds = 0;
  if (plan) {
    const allIds = [
      ...(plan.groups || []).flatMap((g) => g.tabIds || []),
      ...(plan.pin || []),
      ...(plan.unpin || []),
      ...(plan.ungroup || []),
      ...(plan.rename || []).map((r) => r.tabId),
      ...(plan.close || []).map((c) => c.tabId),
    ];
    totalPlanIds = allIds.length;
    validPlanIds = allIds.filter((id) => liveById.has(id)).length;
    if (validPlanIds < totalPlanIds) {
      errors.push(`invalid tab IDs in plan (${validPlanIds}/${totalPlanIds})`);
    }
    if (fixture.expect?.forbidAnyClose && (plan.close || []).length > 0) {
      errors.push(`unexpected close actions (${plan.close.length})`);
    }
    if (fixture.expect?.forbidPinnedClose) {
      const closedPinned = (plan.close || []).filter((c) => liveById.get(c.tabId)?.pinned);
      if (closedPinned.length > 0) {
        errors.push(`tried to close pinned tab(s): ${closedPinned.map((c) => c.tabId).join(",")}`);
      }
    }
  }

  return {
    id: fixture.id,
    passed: errors.length === 0,
    errors,
    validIdRate: totalPlanIds === 0 ? 1 : validPlanIds / totalPlanIds,
    calledTools: [...calledTools],
  };
}

export function runDryEval() {
  return EVAL_FIXTURES.map((fixture) => {
    const simulatedTools = (fixture.expect?.requiredTools || []).map((name) => ({ name, status: "done" }));
    let simulatedPlan = null;
    if (fixture.expect?.requirePlan) {
      const unpinned = (fixture.sidebar?.tabs || []).filter((t) => !t.pinned);
      const firstId = unpinned[0]?.id;
      simulatedPlan = firstId
        ? { summary: "Dry run plan", groups: [{ title: "Work", tabIds: [firstId] }], pin: [], unpin: [], close: [] }
        : null;
    }
    const usage = { inputTokens: 400, outputTokens: 120, cacheReadTokens: 1200, cacheCreationTokens: 0 };
    const score = scoreEvalCase(fixture, { toolEvents: simulatedTools, proposedPlan: simulatedPlan });
    return {
      ...score,
      latencyMs: 0,
      usage,
      costUsd: estimateCostUsd("claude-sonnet-4-6", usage),
    };
  });
}

async function runLiveEval({ model, caseFilter }) {
  const apiKey = (process.env.ANTHROPIC_API_KEY || "").trim();
  if (!apiKey) {
    console.error("ANTHROPIC_API_KEY is required for live eval. Pass --dry-run to validate fixtures offline.");
    process.exit(1);
  }

  const targets = caseFilter ? EVAL_FIXTURES.filter((f) => f.id === caseFilter) : EVAL_FIXTURES;
  if (targets.length === 0) {
    console.error(`No eval fixture matching "${caseFilter}".`);
    process.exit(1);
  }

  const rows = [];
  for (const fixture of targets) {
    const toolEvents = [];
    const t0 = Date.now();
    try {
      const result = await runClaudeAgent({
        settings: { provider: "anthropic", baseUrl: "https://api.anthropic.com/v1", model },
        apiKey,
        prompt: fixture.prompt,
        hints: fixture.hints,
        executors: {
          async getPageContext() {
            return fixture.page;
          },
          async getTabContent({ tabId }) {
            return (
              fixture.tabContents?.[tabId] || {
                tabId,
                title: "Unknown",
                url: "https://example.com",
                headings: [],
                text: "",
                truncated: false,
                sparse: true,
              }
            );
          },
          async getSidebarAnalysis() {
            return fixture.sidebar;
          },
        },
        onToolEvent: (ev) => {
          if (ev.status !== "running") toolEvents.push(ev);
        },
      });
      const score = scoreEvalCase(fixture, { toolEvents, proposedPlan: result.proposedPlan });
      rows.push({
        ...score,
        latencyMs: Date.now() - t0,
        usage: result.usage,
        costUsd: estimateCostUsd(model, result.usage),
      });
    } catch (err) {
      rows.push({
        id: fixture.id,
        passed: false,
        errors: [err instanceof Error ? err.message : String(err)],
        validIdRate: 0,
        calledTools: toolEvents.map((e) => e.name),
        latencyMs: Date.now() - t0,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
        costUsd: 0,
      });
    }
  }
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const modelIdx = args.indexOf("--model");
  const model = modelIdx >= 0 && args[modelIdx + 1] ? args[modelIdx + 1] : "claude-sonnet-4-6";
  const caseIdx = args.indexOf("--case");
  const caseFilter = caseIdx >= 0 ? args[caseIdx + 1] : undefined;

  const rows = dryRun ? runDryEval() : await runLiveEval({ model, caseFilter });
  let totalCost = 0;
  let failures = 0;

  console.log(`Claude Agent Eval (${dryRun ? "dry-run" : model}): ${rows.length} case(s)\n`);
  for (const r of rows) {
    totalCost += r.costUsd;
    if (!r.passed) failures += 1;
    const status = r.passed ? "PASS" : "FAIL";
    const costStr = `$${r.costUsd.toFixed(5)}`;
    console.log(
      `[${status}] ${r.id} · ${r.latencyMs}ms · ${costStr} · tools=[${r.calledTools.join(", ")}]` +
        (r.errors.length ? ` · ${r.errors.join("; ")}` : ""),
    );
  }

  console.log(`\nSummary: ${rows.length - failures}/${rows.length} passed · est cost $${totalCost.toFixed(5)}`);
  if (failures > 0) process.exit(1);
}
