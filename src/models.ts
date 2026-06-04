import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { codexExecSpec } from "./codex-command.js";
import type { GatewayConfig, ModelChoice, ReasoningEffort } from "./types.js";

const execFileAsync = promisify(execFile);
const effortOrder: ReasoningEffort[] = ["minimal", "low", "medium", "high", "xhigh"];

interface RawCodexModel {
  slug?: string;
  display_name?: string;
  priority?: number;
  visibility?: string;
  supported_reasoning_levels?: Array<{ effort?: string }>;
  default_reasoning_level?: string;
}

interface RawCodexModelsResponse {
  models?: RawCodexModel[];
}

export async function detectBestModel(config: GatewayConfig): Promise<ModelChoice> {
  if (config.codex.modelMode === "manual" && config.codex.model) {
    return {
      model: config.codex.model,
      reasoningEffort: config.codex.reasoningEffort,
      source: "config",
    };
  }

  try {
    const models = await listCodexModels();
    const best = chooseBestModel(models);
    if (best) return best;
  } catch {
    // Fall through to local config/fallback.
  }

  if (config.codex.model) {
    return {
      model: config.codex.model,
      reasoningEffort: config.codex.reasoningEffort,
      source: "config",
    };
  }

  return {
    model: "gpt-5.5",
    reasoningEffort: "xhigh",
    source: "fallback",
  };
}

export async function listTopModels(limit = 8): Promise<ModelChoice[]> {
  const models = await listCodexModels();
  return models
    .filter((model) => model.slug)
    .sort((a, b) => scoreModel(b) - scoreModel(a))
    .slice(0, limit)
    .map((model) => ({
      model: model.slug!,
      reasoningEffort: highestEffort(model),
      source: "auto",
    }));
}

async function listCodexModels(): Promise<RawCodexModel[]> {
  const spec = codexExecSpec(["debug", "models"]);
  const { stdout } = await execFileAsync(spec.command, spec.args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const parsed = JSON.parse(stdout) as RawCodexModelsResponse;
  return parsed.models ?? [];
}

function chooseBestModel(models: RawCodexModel[]): ModelChoice | undefined {
  const sorted = models
    .filter((model) => model.slug && model.visibility !== "hidden")
    .sort((a, b) => scoreModel(b) - scoreModel(a));
  const best = sorted[0];
  if (!best?.slug) return undefined;
  return {
    model: best.slug,
    reasoningEffort: highestEffort(best),
    source: "auto",
  };
}

function scoreModel(model: RawCodexModel): number {
  const slug = `${model.slug ?? ""} ${model.display_name ?? ""}`.toLowerCase();
  let score = 0;
  const gptVersion = slug.match(/gpt[- ]?(\d+(?:\.\d+)?)/);
  if (gptVersion) score += 100_000 + Number(gptVersion[1]) * 10_000;
  score += model.priority ?? 0;
  if (slug.includes("codex")) score += 15;
  if (slug.includes("latest")) score += 3;
  if (slug.includes("mini") || slug.includes("nano")) score -= 20;
  return score;
}

function highestEffort(model: RawCodexModel): ReasoningEffort | undefined {
  const efforts = new Set(
    (model.supported_reasoning_levels ?? [])
      .map((level) => level.effort)
      .filter((effort): effort is ReasoningEffort => isEffort(effort)),
  );
  if (efforts.size === 0 && isEffort(model.default_reasoning_level)) {
    return model.default_reasoning_level;
  }
  for (const effort of [...effortOrder].reverse()) {
    if (efforts.has(effort)) return effort;
  }
  return undefined;
}

function isEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && effortOrder.includes(value as ReasoningEffort);
}
