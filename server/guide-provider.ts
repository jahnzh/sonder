/** The only outbound HTTP boundary for Guide's generative model and optional TypeSafe Jev. */
export type GuideModelProvider = "gemini" | "openai-compatible" | "anthropic";
export type GuideCompletion = { text: string; inputTokens: number; outputTokens: number; model: string };
export type GuideRequest = { provider: GuideModelProvider; apiKey: string; baseUrl?: string; model: string; prompt: string; maxOutputTokens?: number; timeoutMs?: number };
export type JevQuestion =
  | { type: "noul"; instructions: string }
  | { type: "score"; instructions: string; criteria: string[] }
  | { type: "choice"; instructions: string; criteria: Record<string, string> };
export type JevRequest = { apiKey: string; state: Record<string, unknown>; questions: Record<string, JevQuestion>; model?: string };
export type JevResult = { answers: Record<string, unknown>; inputTokens: number; outputTokens: number; model: string };
export type GuideProvider = {
  completeJson(request: GuideRequest): Promise<GuideCompletion>;
  completeText(request: GuideRequest): Promise<GuideCompletion>;
  assessJev(request: JevRequest): Promise<JevResult>;
};

const DEFAULT_URLS: Partial<Record<GuideModelProvider, string>> = {
  gemini: "https://generativelanguage.googleapis.com/v1beta",
  anthropic: "https://api.anthropic.com/v1",
};
const DEFAULT_LLM_TIMEOUT_MS = 120_000;
const MAX_RETRY_OUTPUT_TOKENS = 32_768;
const MAX_CACHED_MODES = 64;
type OpenRouterReasoningMode = "low" | "low_only" | "disabled" | "omit";
const tokens = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
const isTimeout = (cause: unknown) => cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError");
const isHttp400 = (cause: unknown) => cause instanceof Error && cause.message === "The provider returned HTTP 400.";
const isOpenRouter = (url: string) => {
  if (!URL.canParse(url)) return false;
  const host = new URL(url).hostname.toLowerCase();
  return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
};
const unwrapJson = (raw: string) => {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed);
  return fenced ? fenced[1].trim() : trimmed;
};
const reasoningField = (mode: OpenRouterReasoningMode) =>
  mode === "low" || mode === "low_only" ? { reasoning: { effort: "low" } } : mode === "disabled" ? { reasoning: { enabled: false } } : {};
const expandedMaxTokens = (maxOutputTokens?: number) =>
  maxOutputTokens ? Math.min(Math.max(maxOutputTokens * 2, 1024), MAX_RETRY_OUTPUT_TOKENS) : 16_384;

export type GuideUsageAttachment = { inputTokens: number; outputTokens: number; model: string };
export function readErrorUsage(error: unknown): GuideUsageAttachment | null {
  if (!(error instanceof Error)) return null;
  const attached = (error as Error & { guideUsage?: GuideUsageAttachment }).guideUsage;
  return attached && (attached.inputTokens > 0 || attached.outputTokens > 0) ? attached : null;
}
function withUsage(error: unknown, inputTokens: number, outputTokens: number, model: string): unknown {
  if (error instanceof Error && (inputTokens > 0 || outputTokens > 0)) {
    (error as Error & { guideUsage?: GuideUsageAttachment }).guideUsage = { inputTokens, outputTokens, model };
  }
  return error;
}

type CheckedContent = { ok: true; text: string } | { ok: false; kind: "empty" | "invalid_json"; cause?: unknown };
function checkContent(text: unknown, json: boolean): CheckedContent {
  if (typeof text !== "string" || !text.trim()) return { ok: false, kind: "empty" };
  const finalText = json ? unwrapJson(text) : text;
  if (json) {
    try {
      const parsed = JSON.parse(finalText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Non-object JSON.");
    } catch (cause) {
      return { ok: false, kind: "invalid_json", cause };
    }
  }
  return { ok: true, text: finalText };
}

/** URL overrides are bases for the LLM APIs and the complete /v1/systemone URL for Jev. */
export function createGuideProvider(options: { llmUrl?: string; jevUrl?: string } = {}): GuideProvider {
  const openRouterModes = new Map<string, OpenRouterReasoningMode>();
  const rememberMode = (key: string, mode: OpenRouterReasoningMode) => {
    openRouterModes.delete(key);
    openRouterModes.set(key, mode);
    if (openRouterModes.size > MAX_CACHED_MODES) {
      const oldest = openRouterModes.keys().next().value;
      if (oldest !== undefined) openRouterModes.delete(oldest);
    }
  };

  const post = async (url: string, headers: Record<string, string>, body: unknown, timeoutMs = DEFAULT_LLM_TIMEOUT_MS): Promise<any> => {
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST", headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs), redirect: "error",
      });
    } catch (cause) {
      throw new Error(isTimeout(cause) ? "The provider timed out." : "The provider could not be reached.", { cause });
    }
    if (!response.ok) throw new Error(`The provider returned HTTP ${response.status}.`);
    let result: any;
    try {
      result = await response.json();
    } catch (cause) {
      throw new Error(isTimeout(cause) ? "The provider timed out." : "The provider returned an invalid response.", { cause });
    }
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("The provider returned an invalid response.");
    if ("error" in result && result.error) {
      const code = typeof result.error === "object" && typeof result.error.code === "number" ? result.error.code : null;
      throw new Error(code ? `The provider returned HTTP ${code}.` : "The provider returned an error.");
    }
    return result;
  };

  const complete = async (request: GuideRequest, json: boolean): Promise<GuideCompletion> => {
    const { provider, apiKey, model, prompt, maxOutputTokens, timeoutMs } = request;
    const base = (options.llmUrl || process.env.SONDER_GUIDE_LLM_URL || request.baseUrl || DEFAULT_URLS[provider] || "").replace(/\/+$/, "");
    if (!base || !apiKey || !model) throw new Error("Enter the provider address, API key and model first.");
    let answer: any;
    let text: unknown;
    let input: unknown;
    let output: unknown;
    if (provider === "gemini") {
      answer = await post(`${base}/models/${encodeURIComponent(model.replace(/^models\//, ""))}:generateContent`, { "x-goog-api-key": apiKey }, {
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        ...((json || maxOutputTokens) ? { generationConfig: { ...(json ? { responseMimeType: "application/json" } : {}), ...(maxOutputTokens ? { maxOutputTokens } : {}) } } : {}),
      }, timeoutMs);
      text = answer.candidates?.[0]?.content?.parts?.map((part: { text?: string }) => part.text || "").join("");
      input = answer.usageMetadata?.promptTokenCount;
      output = answer.usageMetadata?.candidatesTokenCount;
    } else if (provider === "openai-compatible") {
      const openRouter = isOpenRouter(base) || (request.baseUrl ? isOpenRouter(request.baseUrl) : false);
      const modeKey = `${request.baseUrl || base}|${model}`;
      let currentMode: OpenRouterReasoningMode = openRouter ? (openRouterModes.get(modeKey) ?? "low") : "omit";
      let totalInput = 0;
      let totalOutput = 0;
      let lastModel = model;
      const deadline = Date.now() + (timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS);

      const send = async (mode: OpenRouterReasoningMode, maxTokens?: number) => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("The provider timed out.");
        const res = await post(`${base}/chat/completions`, { authorization: `Bearer ${apiKey}` }, {
          model, messages: [{ role: "user", content: prompt }],
          ...(json ? { response_format: { type: "json_object" } } : {}),
          ...(maxTokens ? { max_tokens: maxTokens } : {}),
          ...reasoningField(mode),
        }, remaining);
        totalInput += tokens(res.usage?.prompt_tokens);
        totalOutput += tokens(res.usage?.completion_tokens);
        if (typeof (res.modelVersion || res.model) === "string") lastModel = res.modelVersion || res.model;
        const choice = res.choices?.[0];
        return {
          res,
          finishReason: typeof choice?.finish_reason === "string" ? choice.finish_reason : null,
          reasoningTokens: tokens(res.usage?.completion_tokens_details?.reasoning_tokens),
          checked: checkContent(choice?.message?.content, json),
        };
      };

      const expandOnce = async (mode: OpenRouterReasoningMode, largerMax: number, fallback: Awaited<ReturnType<typeof send>>) => {
        try {
          return await send(mode, largerMax);
        } catch (error) {
          if (isHttp400(error)) return fallback;
          throw error;
        }
      };

      try {
        let attempt: Awaited<ReturnType<typeof send>>;
        let fellBackToOmit = false;
        try {
          attempt = await send(currentMode, maxOutputTokens);
        } catch (error) {
          if (!openRouter || !isHttp400(error)) throw error;
          if (currentMode === "disabled") {
            openRouterModes.delete(modeKey);
            currentMode = "low";
            try {
              attempt = await send(currentMode, maxOutputTokens);
            } catch (retryError) {
              if (!isHttp400(retryError)) throw retryError;
              currentMode = "omit";
              fellBackToOmit = true;
              attempt = await send(currentMode, maxOutputTokens);
            }
          } else if (currentMode === "low" || currentMode === "low_only") {
            currentMode = "omit";
            fellBackToOmit = true;
            attempt = await send(currentMode, maxOutputTokens);
          } else {
            throw error;
          }
        }

        if (!attempt.checked.ok && attempt.finishReason === "length") {
          const largerMax = expandedMaxTokens(maxOutputTokens);
          const canExpand = !maxOutputTokens || largerMax > maxOutputTokens;
          if (openRouter && currentMode === "low") {
            const firstAttempt = attempt;
            let disabledRejected = false;
            try {
              attempt = await send("disabled", maxOutputTokens);
              if (attempt.checked.ok) rememberMode(modeKey, "disabled");
            } catch (error) {
              if (!isHttp400(error)) throw error;
              disabledRejected = true;
              rememberMode(modeKey, "low_only");
            }
            if ((disabledRejected || (!attempt.checked.ok && attempt.finishReason === "length")) && canExpand) {
              attempt = await expandOnce(currentMode, largerMax, disabledRejected ? firstAttempt : attempt);
            }
          } else if (canExpand) {
            attempt = await expandOnce(currentMode, largerMax, attempt);
          }
        }

        if (!attempt.checked.ok) {
          if (attempt.finishReason === "length") {
            if (attempt.checked.kind === "empty") {
              throw new Error(
                attempt.reasoningTokens > 0
                  ? "The model used its whole output budget on reasoning and returned no text."
                  : "The model hit its output limit before returning text.",
              );
            }
            throw new Error("The model hit its output limit before finishing JSON.", { cause: attempt.checked.cause });
          }
          if (attempt.checked.kind === "empty") throw new Error("The provider returned no text.");
          throw new Error("The provider returned invalid JSON.", { cause: attempt.checked.cause });
        }
        if (fellBackToOmit) rememberMode(modeKey, "omit");
        return { text: attempt.checked.text, inputTokens: totalInput, outputTokens: totalOutput, model: lastModel };
      } catch (error) {
        throw withUsage(error, totalInput, totalOutput, lastModel);
      }
    } else if (provider === "anthropic") {
      answer = await post(`${base}/messages`, { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }, {
        model, max_tokens: maxOutputTokens ?? 4096, messages: [{ role: "user", content: json ? `${prompt}\nRespond with only a JSON object.` : prompt }],
      }, timeoutMs);
      text = answer.content?.filter((part: { type?: string }) => part.type === "text").map((part: { text?: string }) => part.text || "").join("");
      input = answer.usage?.input_tokens;
      output = answer.usage?.output_tokens;
    } else {
      throw new Error("Unsupported Guide provider.");
    }
    const checked = checkContent(text, json);
    if (!checked.ok) {
      if (checked.kind === "empty") throw new Error("The provider returned no text.");
      throw new Error("The provider returned invalid JSON.", { cause: checked.cause });
    }
    return { text: checked.text, inputTokens: tokens(input), outputTokens: tokens(output), model: answer.modelVersion || answer.model || model };
  };

  return {
    completeJson: (request) => complete(request, true),
    completeText: (request) => complete(request, false),
    async assessJev({ apiKey, state, questions, model = "jev-1.14.0" }) {
      if (!apiKey) throw new Error("Enter the TypeSafe Jev key first.");
      const answer = await post(options.jevUrl || process.env.SONDER_GUIDE_JEV_URL || "https://api.typesafe.ai/v1/systemone", { authorization: `Bearer ${apiKey}` }, { model, state, questions }, 3_000);
      if (!answer.answers || typeof answer.answers !== "object" || Array.isArray(answer.answers) ||
          Object.entries(questions).some(([name, question]) => {
            const value = answer.answers[name];
            if (!value || value.type !== question.type) return true;
            if (question.type === "noul") return typeof value.noul !== "number" || !Number.isFinite(value.noul) || value.noul < 0 || value.noul > 1;
            if (question.type === "score") return typeof value.score !== "number" || !Number.isFinite(value.score);
            return typeof value.choice !== "string" || !Object.hasOwn(question.criteria, value.choice);
          }))
        throw new Error("Jev returned an invalid response.");
      return { answers: answer.answers, inputTokens: tokens(answer.usage?.input_tokens), outputTokens: tokens(answer.usage?.output_tokens), model: answer.model || model };
    },
  };
}
