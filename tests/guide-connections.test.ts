import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { JevQuestion } from "../server/guide-provider.ts";
import { guideSpendCapInput } from "../src/settings-server.ts";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";

const temp = tempDir("sonder-guide-connections-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "admin-password";
delete process.env.MEDIA_VOLUME_ID;

const calls: { url: string; headers: Record<string, string | string[] | undefined>; body: any }[] = [];
let stubStatus = 200;
let stubInvalid = false;
const stub = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString());
  calls.push({ url: req.url || "", headers: req.headers, body });
  res.writeHead(stubStatus, { "content-type": "application/json" });
  if (stubStatus !== 200) return res.end(JSON.stringify({ error: "sensitive upstream error guide-secret jev-secret" }));
  if (stubInvalid) return res.end(JSON.stringify({ unexpected: true }));
  if (req.url?.includes(":generateContent")) return res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3 }, modelVersion: "gemini-result" }));
  if (req.url?.endsWith("/chat/completions")) return res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }], usage: { prompt_tokens: 4, completion_tokens: 5 }, model: "openai-result" }));
  if (req.url?.endsWith("/messages")) return res.end(JSON.stringify({ content: [{ type: "text", text: '{"ok":true}' }], usage: { input_tokens: 6, output_tokens: 7 }, model: "anthropic-result" }));
  return res.end(JSON.stringify({ answers: Object.fromEntries(Object.entries(body.questions).map(([name, question]: [string, any]) => [name, question.type === "noul" ? { type: "noul", noul: 0.9 } : question.type === "score" ? { type: "score", score: 1, confidence: 0.9 } : { type: "choice", choice: "yes", confidence: 0.9 }])), usage: { input_tokens: 8, output_tokens: 9 }, model: "jev-1.14.0" }));
});
await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
const stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
process.env.SONDER_GUIDE_LLM_URL = `${stubUrl}/llm`;
process.env.SONDER_GUIDE_JEV_URL = `${stubUrl}/jev`;

const { createApp } = await import("../server/app.ts");
const { sqlite } = await import("../server/db.ts");
const app = await createApp();
after(async () => { await app.close(); sqlite.close(); await new Promise<void>((resolve, reject) => stub.close((error) => error ? reject(error) : resolve())); });

const login = async (username: string | undefined, password: string) => {
  const response = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password } });
  assert.equal(response.statusCode, 200, response.body);
  return response.cookies[0].value;
};
const admin = await login(undefined, "admin-password");
const request = (cookie: string, method: "GET" | "PATCH" | "POST", url: string, payload?: object) =>
  app.inject({ method, url, cookies: { sonder_session: cookie }, payload });

test("spend cap input clears only when empty and rejects invalid or nonpositive values", () => {
  assert.deepEqual(guideSpendCapInput(""), { value: null });
  assert.deepEqual(guideSpendCapInput("12.50"), { value: 12.5 });
  assert.deepEqual(guideSpendCapInput("0.00001"), { value: 0.00001 });
  for (const value of ["0", "-1", "abc", "NaN", "Infinity", "1e999", "0x10", " "]) {
    assert.deepEqual(guideSpendCapInput(value), { error: "Enter an amount greater than zero, or leave it empty." }, value);
  }
  // A number input can expose an empty value while an unfinished number is still being edited.
  assert.deepEqual(guideSpendCapInput("", true), { error: "Enter an amount greater than zero, or leave it empty." });
});

test("admin saves, updates and clears encrypted Guide and Jev keys and settings", async () => {
  let response = await request(admin, "GET", "/api/settings");
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().guideProvider, "gemini");
  assert.equal(response.json().guideModel, "gemini-4-hydrogen-low");
  assert.equal(response.json().guideLiveAiEnabled, false);
  assert.equal(response.json().guideMonthlySpendCap, null);
  assert.equal(response.json().guideConfigured, false);
  assert.equal(response.json().jevConfigured, false);

  for (const [guideKey, jevKey] of [["guide-secret-one", "jev-secret-one"], ["guide-secret-two", "jev-secret-two"]]) {
    response = await request(admin, "PATCH", "/api/settings", {
      guideProvider: "anthropic", guideBaseUrl: "https://example.test/v1", guideModel: "custom-model",
      guideMonthlySpendCap: 12.5, guideLiveAiEnabled: true, guideKey, jevKey,
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.doesNotMatch(response.body, /secret/);
    response = await request(admin, "GET", "/api/settings");
    assert.deepEqual(
      (({ guideProvider, guideBaseUrl, guideModel, guideMonthlySpendCap, guideLiveAiEnabled, guideConfigured, jevConfigured }) =>
        ({ guideProvider, guideBaseUrl, guideModel, guideMonthlySpendCap, guideLiveAiEnabled, guideConfigured, jevConfigured }))(response.json()),
      { guideProvider: "anthropic", guideBaseUrl: "https://example.test/v1", guideModel: "custom-model", guideMonthlySpendCap: 12.5, guideLiveAiEnabled: true, guideConfigured: true, jevConfigured: true },
    );
    assert.doesNotMatch(response.body, /secret|guideKey|jevKey/);
    for (const [key, secret] of [["guideKey", guideKey], ["jevKey", jevKey]]) {
      const stored = sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string };
      assert.ok(stored?.value);
      assert.notEqual(stored.value, secret);
      assert.ok(!stored.value.includes(secret));
    }
  }
  response = await request(admin, "PATCH", "/api/settings", { guideKey: "", jevKey: "", guideMonthlySpendCap: null, guideLiveAiEnabled: false });
  assert.equal(response.statusCode, 200, response.body);
  response = await request(admin, "GET", "/api/settings");
  assert.equal(response.json().guideConfigured, false);
  assert.equal(response.json().jevConfigured, false);
  assert.equal(response.json().guideMonthlySpendCap, null);
  assert.equal(response.json().guideLiveAiEnabled, false);
});

test("regular users cannot see or modify Guide or Jev settings or run their tests", async () => {
  const created = await request(admin, "POST", "/api/users", { username: "reader", password: "password1" });
  assert.equal(created.statusCode, 200, created.body);
  const reader = await login("reader", "password1");
  const settings = await request(reader, "GET", "/api/settings");
  assert.equal(settings.statusCode, 200);
  assert.doesNotMatch(settings.body, /guide|jev/i);
  for (const [field, value] of Object.entries({
    guideProvider: "gemini", guideBaseUrl: "", guideModel: "x", guideMonthlySpendCap: 1,
    guideLiveAiEnabled: true, guideKey: "secret", jevKey: "secret",
  })) {
    const response = await request(reader, "PATCH", "/api/settings", { [field]: value });
    assert.equal(response.statusCode, 403, `${field}: ${response.body}`);
  }
  for (const url of ["/api/settings/guide/test", "/api/settings/jev/test"]) {
    const response = await request(reader, "POST", url, {});
    assert.equal(response.statusCode, 403, `${url}: ${response.body}`);
  }
});

test("Guide connection test sends a minimal Gemini JSON request through the local HTTP boundary", async () => {
  const saved = await request(admin, "PATCH", "/api/settings", { guideProvider: "gemini", guideModel: "test-model", guideKey: "guide-secret" });
  assert.equal(saved.statusCode, 200, saved.body);
  const response = await request(admin, "POST", "/api/settings/guide/test");
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), { ok: true });
  assert.equal(calls.at(-1)?.url, "/llm/models/test-model:generateContent");
  assert.equal(calls.at(-1)?.headers["x-goog-api-key"], "guide-secret");
  assert.equal(calls.at(-1)?.body.generationConfig.responseMimeType, "application/json");
  assert.equal(calls.at(-1)?.body.generationConfig.maxOutputTokens, 512);
});

test("Guide connection test supports OpenAI-compatible and Anthropic request formats", async () => {
  for (const [provider, suffix, header] of [
    ["openai-compatible", "/llm/chat/completions", "authorization"],
    ["anthropic", "/llm/messages", "x-api-key"],
  ] as const) {
    const saved = await request(admin, "PATCH", "/api/settings", { guideProvider: provider, guideModel: "test-model", guideKey: "guide-secret" });
    assert.equal(saved.statusCode, 200, saved.body);
    const response = await request(admin, "POST", "/api/settings/guide/test", {});
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), { ok: true });
    const call = calls.at(-1)!;
    assert.equal(call.url, suffix);
    assert.equal(call.headers[header], provider === "anthropic" ? "guide-secret" : "Bearer guide-secret");
    assert.equal(call.body.model, "test-model");
    assert.equal(call.body.max_tokens, 512);
    if (provider === "openai-compatible") assert.equal(call.body.response_format.type, "json_object");
    else assert.equal(call.headers["anthropic-version"], "2023-06-01");
  }
});

test("Jev connection test sends a noul health question with the saved key", async () => {
  const saved = await request(admin, "PATCH", "/api/settings", { jevKey: "jev-secret" });
  assert.equal(saved.statusCode, 200, saved.body);
  const response = await request(admin, "POST", "/api/settings/jev/test");
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), { ok: true });
  const call = calls.at(-1)!;
  assert.equal(call.url, "/jev");
  assert.equal(call.headers.authorization, "Bearer jev-secret");
  assert.equal(call.body.model, "jev-1.14.0");
  assert.equal(call.body.questions.health.type, "noul");
});

test("provider seam reports text and usage for each model and batches Jev question types", async () => {
  const { createGuideProvider } = await import("../server/guide-provider.ts");
  const provider = createGuideProvider({ llmUrl: `${stubUrl}/injected`, jevUrl: `${stubUrl}/injected-jev` });
  for (const [kind, inputTokens, outputTokens, model] of [
    ["gemini", 2, 3, "gemini-result"],
    ["openai-compatible", 4, 5, "openai-result"],
    ["anthropic", 6, 7, "anthropic-result"],
  ] as const) {
    const result = await provider.completeText({ provider: kind, model: "test-model", apiKey: "guide-secret", prompt: "Hello" });
    assert.deepEqual(result, { text: '{"ok":true}', inputTokens, outputTokens, model });
    assert.ok(calls.at(-1)?.url.startsWith("/injected/"));
  }
  const questions = {
    changed: { type: "noul", instructions: "Has this changed?" },
    salience: { type: "score", instructions: "Score salience", criteria: ["low", "high"] },
    suggestion: { type: "choice", instructions: "Choose", criteria: { yes: "A match", none: "No match" } },
  } satisfies Record<string, JevQuestion>;
  const result = await provider.assessJev({ apiKey: "jev-secret", state: { text: "A short state" }, questions });
  assert.equal(calls.at(-1)?.url, "/injected-jev");
  assert.deepEqual(calls.at(-1)?.body.questions, questions);
  assert.deepEqual(result, { answers: { changed: { type: "noul", noul: 0.9 }, salience: { type: "score", score: 1, confidence: 0.9 }, suggestion: { type: "choice", choice: "yes", confidence: 0.9 } }, inputTokens: 8, outputTokens: 9, model: "jev-1.14.0" });
});

test("a saved custom base URL is used when no test override is set", async () => {
  const saved = await request(admin, "PATCH", "/api/settings", { guideProvider: "openai-compatible", guideBaseUrl: `${stubUrl}/custom/v1/`, guideModel: "custom", guideKey: "guide-secret" });
  assert.equal(saved.statusCode, 200, saved.body);
  const override = process.env.SONDER_GUIDE_LLM_URL;
  delete process.env.SONDER_GUIDE_LLM_URL;
  try {
    const response = await request(admin, "POST", "/api/settings/guide/test", {});
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(calls.at(-1)?.url, "/custom/v1/chat/completions");
  } finally { process.env.SONDER_GUIDE_LLM_URL = override; }
});

test("createApp accepts an injected provider and forwards both connection tests to its HTTP URLs", async () => {
  const { createGuideProvider } = await import("../server/guide-provider.ts");
  const other = await createApp({ guideProvider: createGuideProvider({ llmUrl: `${stubUrl}/injected`, jevUrl: `${stubUrl}/injected-jev` }) });
  try {
    for (const [url, expected] of [["/api/settings/guide/test", "/injected/chat/completions"], ["/api/settings/jev/test", "/injected-jev"]]) {
      const response = await other.inject({ method: "POST", url, cookies: { sonder_session: admin }, payload: {} });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(calls.at(-1)?.url, expected);
    }
  } finally { await other.close(); }
});

test("test routes handle provider errors and malformed replies without leaking secrets", async () => {
  try {
    for (const url of ["/api/settings/guide/test", "/api/settings/jev/test"]) {
      for (const kind of ["http", "malformed"] as const) {
        stubStatus = kind === "http" ? 403 : 200;
        stubInvalid = kind === "malformed";
        const response = await request(admin, "POST", url, {});
        assert.equal(response.statusCode, 400, response.body);
        assert.doesNotMatch(response.body, /guide-secret|jev-secret|sensitive upstream/);
      }
    }
  } finally {
    stubStatus = 200;
    stubInvalid = false;
  }
});

test("tests refuse missing keys without making an outbound request", async () => {
  const cleared = await request(admin, "PATCH", "/api/settings", { guideKey: "", jevKey: "" });
  assert.equal(cleared.statusCode, 200, cleared.body);
  const before = calls.length;
  for (const url of ["/api/settings/guide/test", "/api/settings/jev/test"]) {
    const response = await request(admin, "POST", url, {});
    assert.equal(response.statusCode, 400, response.body);
  }
  assert.equal(calls.length, before);
});

test("Guide settings reject invalid caps, provider names and credential-bearing URLs", async () => {
  for (const payload of [
    { guideMonthlySpendCap: 0 }, { guideMonthlySpendCap: -1 }, { guideMonthlySpendCap: "5" },
    { guideProvider: "unknown" }, { guideBaseUrl: "ftp://example.test" },
    { guideBaseUrl: "https://key:secret@example.test/v1" },
  ]) {
    const response = await request(admin, "PATCH", "/api/settings", payload);
    assert.equal(response.statusCode, 400, response.body);
    assert.doesNotMatch(response.body, /secret/);
  }
});

test("OpenRouter sends low reasoning effort, unwraps fenced JSON, reports body timeouts and HTTP-200 errors safely, and prices Hydrogen accurately", async () => {
  const { createGuideProvider } = await import("../server/guide-provider.ts");
  const { estimateCostUsd } = await import("../server/guide-jobs.ts");
  assert.ok(Math.abs(estimateCostUsd("google/gemini-4-hydrogen", 1_000_000, 1_000_000) - 9) < 1e-9);
  assert.ok(Math.abs(estimateCostUsd("google/gemini-2.5-flash-lite", 1_000_000, 1_000_000) - 0.5) < 1e-9);

  let mode: "fenced" | "stall-body" | "http200-error" = "fenced";
  const seen: any[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    seen.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { "content-type": "application/json" });
    if (mode === "stall-body") {
      res.write(" \n");
      setTimeout(() => { if (!res.writableEnded) res.end("{}"); }, 400);
      return;
    }
    if (mode === "http200-error") {
      return res.end(JSON.stringify({ error: { code: 502, message: "upstream secret-leak" } }));
    }
    res.end(JSON.stringify({ choices: [{ message: { content: '```json\n{"ok":true}\n```' } }], usage: { prompt_tokens: 10, completion_tokens: 20 }, model: "google/gemini-4-hydrogen" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const provider = createGuideProvider({ llmUrl: url });
    const openRouterResult = await provider.completeJson({
      provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", model: "google/gemini-4-hydrogen", apiKey: "key", prompt: "hi",
    });
    assert.equal(openRouterResult.text, '{"ok":true}');
    assert.deepEqual(seen.at(-1)?.reasoning, { effort: "low" });

    await provider.completeJson({
      provider: "openai-compatible", baseUrl: "https://api.example.test/v1", model: "other-model", apiKey: "key", prompt: "hi",
    });
    assert.equal(seen.at(-1)?.reasoning, undefined);

    mode = "stall-body";
    await assert.rejects(
      () => provider.completeJson({ provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", model: "google/gemini-4-hydrogen", apiKey: "key", prompt: "hi", timeoutMs: 60 }),
      /The provider timed out\./,
    );

    mode = "http200-error";
    await assert.rejects(
      () => provider.completeJson({ provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", model: "google/gemini-4-hydrogen", apiKey: "key", prompt: "hi" }),
      (error: unknown) => error instanceof Error && error.message === "The provider returned HTTP 502." && !error.message.includes("secret-leak"),
    );
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("OpenRouter automatically recovers when reasoning exhausts max_tokens or reasoning params are rejected (#953)", async () => {
  const { createGuideProvider } = await import("../server/guide-provider.ts");
  const seen: any[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    seen.push(body);

    // 1. Binary-thinking model (like deepseek-v4.1-flash): burns max_tokens when reasoning is on, succeeds with enabled:false.
    if (body.model === "deepseek/deepseek-v4.1-flash") {
      res.writeHead(200, { "content-type": "application/json" });
      if (body.reasoning?.enabled === false) {
        return res.end(JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: '{"mentions":[]}' } }],
          usage: { prompt_tokens: 100, completion_tokens: 40, completion_tokens_details: { reasoning_tokens: 0 } },
          model: body.model,
        }));
      }
      return res.end(JSON.stringify({
        choices: [{ finish_reason: "length", message: { content: null, reasoning: "thinking..." } }],
        usage: { prompt_tokens: 100, completion_tokens: 8192, completion_tokens_details: { reasoning_tokens: 8192 } },
        model: body.model,
      }));
    }

    // 2. Mandatory-reasoning model (like gemini-4-hydrogen): rejects enabled:false with 400, succeeds with expanded max_tokens.
    if (body.model === "google/gemini-4-hydrogen") {
      if (body.reasoning?.enabled === false) {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { code: 400, message: "Reasoning is mandatory" } }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      if ((body.max_tokens ?? 0) <= 8192) {
        return res.end(JSON.stringify({
          choices: [{ finish_reason: "length", message: { content: '{"mentions":[' } }],
          usage: { prompt_tokens: 200, completion_tokens: 8192, completion_tokens_details: { reasoning_tokens: 7900 } },
          model: body.model,
        }));
      }
      return res.end(JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content: '{"mentions":[{"surface":"Carl"}]}' } }],
        usage: { prompt_tokens: 200, completion_tokens: 9000, completion_tokens_details: { reasoning_tokens: 7900 } },
        model: body.model,
      }));
    }

    // 3. Model that rejects any reasoning parameter with 400.
    if (body.model === "vendor/no-reasoning-param") {
      if ("reasoning" in body) {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { code: 400, message: "Unknown field reasoning" } }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content: '{"ok":true}' } }],
        usage: { prompt_tokens: 50, completion_tokens: 10 },
        model: body.model,
      }));
    }

    // 4. Model that exhausts even expanded max_tokens on reasoning (and rejects >8192 max_tokens with 400).
    if (body.model === "vendor/always-exhausted") {
      if (body.reasoning?.enabled === false) {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { code: 400, message: "Reasoning is mandatory" } }));
      }
      if ((body.max_tokens ?? 0) > 8192) {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { code: 400, message: "max_tokens exceeds model limit" } }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({
        choices: [{ finish_reason: "length", message: { content: null } }],
        usage: { prompt_tokens: 50, completion_tokens: body.max_tokens ?? 8192, completion_tokens_details: { reasoning_tokens: body.max_tokens ?? 8192 } },
        model: body.model,
      }));
    }

    // 5. Model that ignores enabled:false (still hits length at 8192), then succeeds with original effort:low at 16384.
    if (body.model === "vendor/ignores-disabled") {
      res.writeHead(200, { "content-type": "application/json" });
      if ((body.max_tokens ?? 0) <= 8192) {
        return res.end(JSON.stringify({
          choices: [{ finish_reason: "length", message: { content: null } }],
          usage: { prompt_tokens: 40, completion_tokens: 8192, completion_tokens_details: { reasoning_tokens: 8192 } },
          model: body.model,
        }));
      }
      return res.end(JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content: '{"recovered":true}' } }],
        usage: { prompt_tokens: 40, completion_tokens: 9000, completion_tokens_details: { reasoning_tokens: 8000 } },
        model: body.model,
      }));
    }

    // 6. Non-OpenRouter endpoint hitting max_tokens once, succeeding when doubled.
    res.writeHead(200, { "content-type": "application/json" });
    if ((body.max_tokens ?? 0) <= 4096) {
      return res.end(JSON.stringify({
        choices: [{ finish_reason: "length", message: { content: '{"truncated":' } }],
        usage: { prompt_tokens: 30, completion_tokens: 4096 },
        model: body.model,
      }));
    }
    return res.end(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { content: '{"truncated":false}' } }],
      usage: { prompt_tokens: 30, completion_tokens: 5000 },
      model: body.model,
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const provider = createGuideProvider({ llmUrl: url });

    // Case 1: DeepSeek exhausts 8192 tokens -> retries with enabled:false, sums billed tokens, and caches mode for next chunk.
    const ds1 = await provider.completeJson({
      provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", model: "deepseek/deepseek-v4.1-flash", apiKey: "key", prompt: "chunk 1", maxOutputTokens: 8192,
    });
    assert.equal(ds1.text, '{"mentions":[]}');
    assert.equal(ds1.inputTokens, 200);
    assert.equal(ds1.outputTokens, 8192 + 40);
    assert.deepEqual(seen.slice(-2).map((b) => b.reasoning), [{ effort: "low" }, { enabled: false }]);

    const beforeDs2 = seen.length;
    const ds2 = await provider.completeJson({
      provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", model: "deepseek/deepseek-v4.1-flash", apiKey: "key", prompt: "chunk 2", maxOutputTokens: 8192,
    });
    assert.equal(ds2.text, '{"mentions":[]}');
    assert.equal(seen.length - beforeDs2, 1, "cached reasoning:disabled skips the failing first attempt");
    assert.deepEqual(seen.at(-1)?.reasoning, { enabled: false });

    // Case 2: Gemini Hydrogen hits length with truncated JSON -> enabled:false returns 400 (cached as low_only) -> expands max_tokens to 16384 with effort:low.
    const beforeH = seen.length;
    const h = await provider.completeJson({
      provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", model: "google/gemini-4-hydrogen", apiKey: "key", prompt: "dense chunk", maxOutputTokens: 8192,
    });
    assert.equal(h.text, '{"mentions":[{"surface":"Carl"}]}');
    assert.deepEqual(
      seen.slice(beforeH).map((b) => ({ reasoning: b.reasoning, max_tokens: b.max_tokens })),
      [
        { reasoning: { effort: "low" }, max_tokens: 8192 },
        { reasoning: { enabled: false }, max_tokens: 8192 },
        { reasoning: { effort: "low" }, max_tokens: 16384 },
      ],
    );
    // Second length-truncated call for Gemini Hydrogen skips the doomed enabled:false 400 and goes straight to 16384.
    const beforeH2 = seen.length;
    await provider.completeJson({
      provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", model: "google/gemini-4-hydrogen", apiKey: "key", prompt: "dense chunk 2", maxOutputTokens: 8192,
    });
    assert.deepEqual(
      seen.slice(beforeH2).map((b) => ({ reasoning: b.reasoning, max_tokens: b.max_tokens })),
      [
        { reasoning: { effort: "low" }, max_tokens: 8192 },
        { reasoning: { effort: "low" }, max_tokens: 16384 },
      ],
    );

    // Case 3: Model rejecting reasoning parameter retries without it and caches omit.
    const beforeNoR = seen.length;
    const nr1 = await provider.completeJson({
      provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", model: "vendor/no-reasoning-param", apiKey: "key", prompt: "hi",
    });
    assert.equal(nr1.text, '{"ok":true}');
    assert.equal(seen.length - beforeNoR, 2);
    assert.equal("reasoning" in seen.at(-1), false);
    const beforeNoR2 = seen.length;
    await provider.completeJson({
      provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", model: "vendor/no-reasoning-param", apiKey: "key", prompt: "hi 2",
    });
    assert.equal(seen.length - beforeNoR2, 1);
    assert.equal("reasoning" in seen.at(-1), false);

    // Case 4: Still exhausted (even when >8192 max_tokens is rejected with 400) preserves the reasoning-budget error and attaches partial usage.
    const { readErrorUsage } = await import("../server/guide-provider.ts");
    await assert.rejects(
      () => provider.completeJson({
        provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", model: "vendor/always-exhausted", apiKey: "key", prompt: "hi", maxOutputTokens: 8192,
      }),
      (error: unknown) =>
        error instanceof Error &&
        /used its whole output budget on reasoning/.test(error.message) &&
        readErrorUsage(error)?.outputTokens === 8192,
    );

    // Case 5: Model that ignores enabled:false retries with expanded max_tokens under the original effort:low mode.
    const beforeIgn = seen.length;
    const ign = await provider.completeJson({
      provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", model: "vendor/ignores-disabled", apiKey: "key", prompt: "hi", maxOutputTokens: 8192,
    });
    assert.equal(ign.text, '{"recovered":true}');
    assert.deepEqual(
      seen.slice(beforeIgn).map((b) => ({ reasoning: b.reasoning, max_tokens: b.max_tokens })),
      [
        { reasoning: { effort: "low" }, max_tokens: 8192 },
        { reasoning: { enabled: false }, max_tokens: 8192 },
        { reasoning: { effort: "low" }, max_tokens: 16384 },
      ],
    );

    // Case 6: Non-OpenRouter endpoint hitting length doubles max_tokens and succeeds.
    const beforeOther = seen.length;
    const other = await provider.completeJson({
      provider: "openai-compatible", baseUrl: "https://api.example.test/v1", model: "local-llm", apiKey: "key", prompt: "hi", maxOutputTokens: 4096,
    });
    assert.equal(other.text, '{"truncated":false}');
    assert.deepEqual(seen.slice(beforeOther).map((b) => b.max_tokens), [4096, 8192]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
