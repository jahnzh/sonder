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
const tokens = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
const isTimeout = (cause: unknown) => cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError");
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

/** URL overrides are bases for the LLM APIs and the complete /v1/systemone URL for Jev. */
export function createGuideProvider(options: { llmUrl?: string; jevUrl?: string } = {}): GuideProvider {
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
      answer = await post(`${base}/chat/completions`, { authorization: `Bearer ${apiKey}` }, {
        model, messages: [{ role: "user", content: prompt }],
        ...(json ? { response_format: { type: "json_object" } } : {}),
        ...(maxOutputTokens ? { max_tokens: maxOutputTokens } : {}),
        ...(openRouter ? { reasoning: { effort: "low" } } : {}),
      }, timeoutMs);
      text = answer.choices?.[0]?.message?.content;
      input = answer.usage?.prompt_tokens;
      output = answer.usage?.completion_tokens;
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
    if (typeof text !== "string" || !text.trim()) throw new Error("The provider returned no text.");
    const finalText = json ? unwrapJson(text) : text;
    if (json) {
      try {
        const parsed = JSON.parse(finalText);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Non-object JSON.");
      } catch (cause) { throw new Error("The provider returned invalid JSON.", { cause }); }
    }
    return { text: finalText, inputTokens: tokens(input), outputTokens: tokens(output), model: answer.modelVersion || answer.model || model };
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
