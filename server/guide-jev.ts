/** Optional Jev calls share the provider boundary and the Guide's spend ledger. */
import { sqlite } from "./db.ts";
import { getSecret } from "./services.ts";
import { estimateCostUsd, guideSpendCap } from "./guide-jobs.ts";
import { monthSpend } from "./guide-store.ts";
import type { GuideProvider, JevQuestion } from "./guide-provider.ts";

export async function optionalJev(provider: GuideProvider, editionId: string, state: Record<string, unknown>, questions: Record<string, JevQuestion>, now = Date.now()) {
  const apiKey = getSecret("jevKey");
  const cap = guideSpendCap();
  if (!apiKey || (cap !== null && monthSpend(now) >= cap)) return null;
  let result;
  try {
    result = await provider.assessJev({ apiKey, state, questions });
  } catch (error) {
    // Jev is optional: the caller uses its deterministic fallback when it cannot be reached or returns invalid data.
    if (error instanceof Error) return null;
    throw error;
  }
  sqlite.prepare("INSERT INTO guide_spend_log(kind,ebook_edition_id,model_id,input_tokens,output_tokens,estimated_cost_usd,created_at) VALUES('jev',?,?,?,?,?,?)")
    .run(editionId, result.model, result.inputTokens, result.outputTokens, estimateCostUsd(result.model, result.inputTokens, result.outputTokens), now);
  return result.answers;
}

/** A lookup need not wait for Jev: a late successful call still records its spend in optionalJev. */
export async function withinJevBudget<T>(work: Promise<T>, milliseconds: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), milliseconds); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Probability of the selected choice: TypeSafe returns a probabilities map. */
export function choiceProbability(answer: { choice?: unknown; prob?: unknown; probabilities?: unknown }): number {
  const probabilities = answer.probabilities;
  const selected = typeof answer.choice === "string" && probabilities && typeof probabilities === "object"
    ? (probabilities as Record<string, unknown>)[answer.choice] : answer.prob;
  return typeof selected === "number" && Number.isFinite(selected) && selected >= 0 && selected <= 1 ? selected : 0;
}
