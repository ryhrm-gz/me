import * as v from "valibot";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DECISION_MODEL, LlmError, llmDecide, llmJson, type DecisionQuestion } from "../worker/memory/llm";

const SimpleSchema = v.object({ ok: v.boolean() });
const SCOUT = "@cf/meta/llama-4-scout-17b-16e-instruct";

type AiRunFn = (_model: string, _params: unknown, _opts?: unknown) => Promise<unknown>;

function makeEnv(runImpl: ReturnType<typeof vi.fn<AiRunFn>>) {
  return { AI: { run: runImpl }, AI_GATEWAY_ID: "gw-test" } as unknown as Env;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("llmJson", () => {
  it("configures primary extract model, BYOK headers, and timeout", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const run = vi.fn<AiRunFn>(async () => ({ choices: [{ message: { content: '{"ok":true}' } }] }));

    const result = await llmJson(makeEnv(run), "extract", "SYS", "raw string input", SimpleSchema);
    expect(result).toEqual({ ok: true });
    expect(timeoutSpy).toHaveBeenCalledWith(45_000);
    expect(run).toHaveBeenCalledTimes(1);

    const [model, params, opts] = run.mock.calls[0] as [
      string,
      {
        messages: { role: string; content: string }[];
        response_format: { type: string; json_schema: { name: string; strict: boolean; schema: Record<string, unknown> } };
        reasoning_effort: string;
      },
      { gateway: { id: string }; extraHeaders: Record<string, string>; signal: AbortSignal },
    ];
    expect(model).toBe("google/gemini-4-hydrogen");
    expect(params.messages).toEqual([
      { role: "system", content: "SYS" },
      { role: "user", content: "raw string input" },
    ]);
    expect(params.reasoning_effort).toBe("low");
    expect(params.response_format.type).toBe("json_schema");
    expect(params.response_format.json_schema.name).toBe("extract");
    expect(params.response_format.json_schema.strict).toBe(true);
    expect(opts.gateway).toEqual({ id: "gw-test" });
    expect(opts.extraHeaders).toEqual({
      "cf-aig-collect-log-payload": "false",
      "cf-aig-no-wholesale": "true",
      "cf-aig-allowed-providers": "google-ai-studio",
    });
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  });

  it("configures primary analyze model, minimal reasoning effort, object serialization, and 8s timeout", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const run = vi.fn<AiRunFn>(async () => ({ response: { ok: false } }));

    const result = await llmJson(makeEnv(run), "analyze", "ANALYZE_SYS", { query: "abc", n: 2 }, SimpleSchema);
    expect(result).toEqual({ ok: false });
    expect(timeoutSpy).toHaveBeenCalledWith(8_000);

    const [model, params, opts] = run.mock.calls[0] as [
      string,
      {
        messages: { role: string; content: string }[];
        response_format: { json_schema: { name: string } };
        reasoning_effort: string;
      },
      { gateway: { id: string }; extraHeaders: Record<string, string>; signal: AbortSignal },
    ];
    expect(model).toBe("google/gemini-3.5-flash-lite");
    expect(params.reasoning_effort).toBe("minimal");
    expect(params.response_format.json_schema.name).toBe("analyze");
    expect(params.messages[1]).toEqual({ role: "user", content: '{"query":"abc","n":2}' });
    expect(opts.extraHeaders).toEqual({
      "cf-aig-collect-log-payload": "false",
      "cf-aig-no-wholesale": "true",
      "cf-aig-allowed-providers": "google-ai-studio",
    });
  });

  it("closes nested objects, array items, and union branches in JSON schema while staying lenient at runtime", async () => {
    const ComplexSchema = v.object({
      nested: v.object({ a: v.string() }),
      items: v.array(v.object({ b: v.number() })),
      maybe: v.nullable(v.object({ c: v.boolean() })),
    });
    const run = vi.fn<AiRunFn>(async () => ({
      response: {
        nested: { a: "x", extraNested: 1 },
        items: [{ b: 2, extraItem: true }],
        maybe: { c: true, extraMaybe: "ignored" },
        extraRoot: "also-ignored",
      },
    }));

    const parsed = await llmJson(makeEnv(run), "extract", "SYS", "hi", ComplexSchema);
    expect(parsed).toEqual({
      nested: { a: "x" },
      items: [{ b: 2 }],
      maybe: { c: true },
    });

    const [, params] = run.mock.calls[0] as [
      string,
      { response_format: { json_schema: { schema: Record<string, unknown> } } },
    ];
    const schema = params.response_format.json_schema.schema as {
      $schema?: unknown;
      additionalProperties?: unknown;
      properties: {
        nested: { additionalProperties?: unknown };
        items: { items: { additionalProperties?: unknown } };
        maybe: { anyOf?: Array<{ type?: string; additionalProperties?: unknown }> };
      };
    };
    expect(schema.$schema).toBeUndefined();
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.nested.additionalProperties).toBe(false);
    expect(schema.properties.items.items.additionalProperties).toBe(false);
    const maybeObjBranch = schema.properties.maybe.anyOf?.find((b) => b.type === "object");
    expect(maybeObjBranch?.additionalProperties).toBe(false);
  });

  it("parses OpenAI choices, Workers AI response, pre-parsed objects, code fences, and prefers choices over response", async () => {
    const payloads: unknown[] = [
      { choices: [{ message: { content: '{"ok":true}' } }] },
      { choices: [{ message: { content: { ok: false } } }] },
      { response: '{"ok":true}' },
      { response: { ok: false } },
      { choices: [{ message: { content: '{"ok":true}' } }], response: '{"ok":false}' },
      { response: '  ```json\n{"ok":true}\n```  ' },
      { choices: [{ message: { content: '\n```\n{"ok":false}\n```\n' } }] },
    ];

    for (const payload of payloads) {
      const run = vi.fn(async () => payload);
      const out = await llmJson(makeEnv(run), "analyze", "SYS", "in", SimpleSchema);
      expect(typeof out.ok).toBe("boolean");
    }

    // Verify precedence explicitly
    const prefRun = vi.fn(async () => ({
      choices: [{ message: { content: '{"ok":true}' } }],
      response: '{"ok":false}',
    }));
    expect(await llmJson(makeEnv(prefRun), "analyze", "SYS", "in", SimpleSchema)).toEqual({ ok: true });
  });

  it("falls back to Scout with doubled timeout and payload-less log header (without BYOK headers) when primary throws an Error", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const secretPrompt = "PRIVATE_USER_DATA_SHOULD_NOT_APPEAR";

    const run = vi
      .fn<AiRunFn>()
      .mockRejectedValueOnce(new Error("AiGatewayError: 2044 rate limited"))
      .mockResolvedValueOnce({ response: '{"ok":true}' });

    const res = await llmJson(makeEnv(run), "extract", "SYS", secretPrompt, SimpleSchema);
    expect(res).toEqual({ ok: true });
    expect(run).toHaveBeenCalledTimes(2);
    expect(timeoutSpy).toHaveBeenNthCalledWith(1, 45_000);
    expect(timeoutSpy).toHaveBeenNthCalledWith(2, 90_000);

    const [fbModel, fbParams, fbOpts] = run.mock.calls[1] as [
      string,
      {
        messages: { role: string; content: string }[];
        response_format: { type: string; json_schema: Record<string, unknown> };
        max_tokens: number;
        reasoning_effort?: unknown;
      },
      { gateway: { id: string }; extraHeaders: Record<string, string>; signal: AbortSignal },
    ];
    expect(fbModel).toBe(SCOUT);
    expect(fbParams.max_tokens).toBe(4096);
    expect(fbParams.reasoning_effort).toBeUndefined();
    expect(fbParams.response_format.type).toBe("json_schema");
    expect(fbParams.response_format.json_schema).not.toHaveProperty("strict");
    expect(fbOpts.gateway).toEqual({ id: "gw-test" });
    expect(fbOpts.extraHeaders).toEqual({
      "cf-aig-collect-log-payload": "false",
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const warnMsg = String(warnSpy.mock.calls[0]?.[0]);
    expect(warnMsg).toContain("llm extract: primary failed");
    expect(warnMsg).toContain("Error: AiGatewayError: 2044 rate limited");
    expect(warnMsg).not.toContain(secretPrompt);
  });

  it("doubles analyze timeout on fallback and logs non-Error and truncated long Error names safely", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    // Non-Error rejection -> "unknown"
    const runNonErr = vi
      .fn()
      .mockRejectedValueOnce("raw string failure")
      .mockResolvedValueOnce({ response: '{"ok":true}' });
    await expect(llmJson(makeEnv(runNonErr), "analyze", "SYS", "q", SimpleSchema)).resolves.toEqual({ ok: true });
    expect(timeoutSpy).toHaveBeenNthCalledWith(1, 8_000);
    expect(timeoutSpy).toHaveBeenNthCalledWith(2, 16_000);
    expect(warnSpy.mock.calls[0]?.[0]).toBe("llm analyze: primary failed (unknown), using fallback");

    // Long Error message -> truncated to 300 chars inside errorName()
    const longMsg = "X".repeat(500);
    const runLongErr = vi
      .fn()
      .mockRejectedValueOnce(new TypeError(longMsg))
      .mockResolvedValueOnce({ response: '{"ok":false}' });
    await expect(llmJson(makeEnv(runLongErr), "analyze", "SYS", "q", SimpleSchema)).resolves.toEqual({ ok: false });
    const logged = String(warnSpy.mock.calls[1]?.[0]);
    const match = /^llm analyze: primary failed \(([\s\S]*)\), using fallback$/.exec(logged);
    expect(match?.[1].length).toBe(300);
    expect(match?.[1].startsWith("TypeError: ")).toBe(true);
  });

  it.each<[string, unknown, string]>([
    ["broken JSON", { response: "{not json" }, "model returned invalid JSON"],
    ["prose around code fence", { response: 'Here is JSON:\n```json\n{"ok":true}\n```' }, "model returned invalid JSON"],
    ["schema mismatch", { response: '{"ok":"yes"}' }, "model output does not match schema"],
    ["null output", null, "model output does not match schema"],
    ["empty object output", {}, "model output does not match schema"],
  ])("falls back when primary returns %s", async (_label, primaryRaw, expectedReason) => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const run = vi.fn().mockResolvedValueOnce(primaryRaw).mockResolvedValueOnce({ response: '{"ok":true}' });

    await expect(llmJson(makeEnv(run), "extract", "SYS", "in", SimpleSchema)).resolves.toEqual({ ok: true });
    expect(run).toHaveBeenCalledTimes(2);
    expect(warnSpy.mock.calls[0]?.[0]).toContain(expectedReason);
  });

  it("throws LlmError without leaking personal output when fallback returns invalid JSON or schema mismatch", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const runInvalid = vi
      .fn()
      .mockRejectedValueOnce(new Error("primary down"))
      .mockResolvedValueOnce({ response: "nope" });
    await expect(llmJson(makeEnv(runInvalid), "extract", "SYS", "in", SimpleSchema)).rejects.toSatisfy(
      (e: unknown) => e instanceof LlmError && e.message === "model returned invalid JSON",
    );

    const sentinel = "SECRET_PERSONAL_NAME_TARO";
    const runBadSchema = vi
      .fn()
      .mockRejectedValueOnce(new Error("primary down"))
      .mockResolvedValueOnce({ response: JSON.stringify({ ok: sentinel }) });
    await expect(llmJson(makeEnv(runBadSchema), "extract", "SYS", "in", SimpleSchema)).rejects.toSatisfy(
      (e: unknown) => e instanceof LlmError && e.message === "model output does not match schema" && !e.message.includes(sentinel),
    );
  });

  it("propagates fallback runtime errors", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error("primary down"))
      .mockRejectedValueOnce(new Error("fallback down"));

    await expect(llmJson(makeEnv(run), "analyze", "SYS", "in", SimpleSchema)).rejects.toThrow("fallback down");
  });
});

describe("llmDecide", () => {
  it("calls gemini-decision-1 with BYOK headers, 5s timeout, and parses noul, choice, and score answers", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const run = vi.fn<AiRunFn>(async () => ({
      answers: {
        is_rel: { type: "noul", noul: 0.92, confidence: 0.92 },
        dept: {
          type: "choice",
          choice: "tools",
          probabilities: { tools: 0.8, work: 0.2 },
          confidence: 0.8,
        },
        rank_0: {
          type: "score",
          score: 2.5,
          probabilities: { "0": 0.05, "1": 0.05, "2": 0.25, "3": 0.65 },
          legend: { "0": "bad", "1": "weak", "2": "good", "3": "direct" },
          confidence: 0.65,
        },
        unexpected_extra: { type: "noul", noul: 0.5, confidence: 0.5 },
      },
      usage: { total_input_tokens: 120, total_output_tokens: 0, total_tokens: 120 },
    }));

    const questions = {
      is_rel: { type: "noul", instructions: "Is it relevant?" },
      dept: { type: "choice", instructions: "Which topic?", criteria: { tools: "Tools", work: "Work" } },
      rank_0: { type: "score", instructions: "How relevant?", criteria: ["bad", "weak", "good", "direct"] },
    } satisfies Record<string, DecisionQuestion>;

    const result = await llmDecide(makeEnv(run), "shared context", questions);

    expect(timeoutSpy).toHaveBeenCalledWith(5_000);
    expect(run).toHaveBeenCalledTimes(1);
    const [model, params, opts] = run.mock.calls[0] as [
      string,
      { input: unknown; questions: unknown },
      { gateway: { id: string }; extraHeaders: Record<string, string>; signal: AbortSignal },
    ];
    expect(model).toBe(DECISION_MODEL);
    expect(params).toEqual({ input: "shared context", questions });
    expect(opts.gateway).toEqual({ id: "gw-test" });
    expect(opts.extraHeaders).toEqual({
      "cf-aig-collect-log-payload": "false",
      "cf-aig-no-wholesale": "true",
      "cf-aig-allowed-providers": "google-ai-studio",
    });
    expect(opts.signal).toBeInstanceOf(AbortSignal);

    expect(result.answers.is_rel).toEqual({ type: "noul", noul: 0.92, confidence: 0.92 });
    expect(result.answers.dept.choice).toBe("tools");
    expect(result.answers.rank_0.score).toBe(2.5);
    expect("unexpected_extra" in result.answers).toBe(false);
  });

  it("unwraps Cloudflare AI binding `{ state: 'Completed', result }` and `{ result }` envelopes", async () => {
    const run = vi
      .fn<AiRunFn>()
      .mockResolvedValueOnce({
        state: "Completed",
        result: {
          answers: {
            q0: {
              type: "score",
              score: 2.97,
              probabilities: { "0": 0.001, "1": 0.002, "2": 0.022, "3": 0.975 },
              legend: { "0": "bad", "1": "weak", "2": "good", "3": "direct" },
              confidence: 0.975,
            },
          },
          usage: { total_input_tokens: 200, total_output_tokens: 0, total_tokens: 200 },
        },
      })
      .mockResolvedValueOnce({
        result: {
          answers: {
            q0: {
              type: "score",
              score: 1.5,
              probabilities: { "0": 0, "1": 0.5, "2": 0.5, "3": 0 },
              legend: { "0": "bad", "1": "weak", "2": "good", "3": "direct" },
              confidence: 0.5,
            },
          },
        },
      });

    const questions = {
      q0: { type: "score", instructions: "How relevant?", criteria: ["bad", "weak", "good", "direct"] },
    } satisfies Record<string, DecisionQuestion>;

    const wrapped = await llmDecide(makeEnv(run), "shared context", questions);
    expect(wrapped.answers.q0.score).toBe(2.97);

    const resultOnly = await llmDecide(makeEnv(run), "shared context", questions);
    expect(resultOnly.answers.q0.score).toBe(1.5);
  });

  it("supports custom timeoutMs option", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const run = vi.fn<AiRunFn>(async () => ({
      answers: { q0: { type: "noul", noul: 0.9, confidence: 0.9 } },
    }));

    await llmDecide(makeEnv(run), "context", { q0: { type: "noul", instructions: "ok?" } }, { timeoutMs: 3_000 });
    expect(timeoutSpy).toHaveBeenCalledWith(3_000);
  });

  it("clamps score within floating-point epsilon of [0, maxLevel]", async () => {
    const run = vi
      .fn<AiRunFn>()
      .mockResolvedValueOnce({
        answers: {
          q0: {
            type: "score",
            score: 3 + 1e-12,
            probabilities: { "3": 1 },
            legend: { "0": "a", "1": "b", "2": "c", "3": "d" },
            confidence: 1,
          },
        },
      })
      .mockResolvedValueOnce({
        answers: {
          q0: {
            type: "score",
            score: -1e-12,
            probabilities: { "0": 1 },
            legend: { "0": "a", "1": "b", "2": "c", "3": "d" },
            confidence: 1,
          },
        },
      });

    const questions = { q0: { type: "score", instructions: "rate", criteria: ["a", "b", "c", "d"] } } satisfies Record<
      string,
      DecisionQuestion
    >;

    const resMax = await llmDecide(makeEnv(run), [{ type: "text", text: "hello" }], questions);
    expect(resMax.answers.q0.score).toBe(3);

    const resNeg = await llmDecide(makeEnv(run), [{ type: "text", text: "hello" }], questions);
    expect(Object.is(resNeg.answers.q0.score, 0)).toBe(true);
  });

  it("throws LlmError when choice answer is outside criteria keys", async () => {
    const run = vi.fn<AiRunFn>(async () => ({
      answers: {
        dept: {
          type: "choice",
          choice: "unknown_dept",
          probabilities: { tools: 0.5, work: 0.5 },
          confidence: 0.5,
        },
      },
    }));

    await expect(
      llmDecide(makeEnv(run), "context", {
        dept: { type: "choice", instructions: "Which topic?", criteria: { tools: "Tools", work: "Work" } },
      }),
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof LlmError && e.message === "decision model output does not match schema",
    );
  });

  it.each<[string, unknown]>([
    ["score exceeding max level", { answers: { q0: { type: "score", score: 3.1, probabilities: {}, legend: {}, confidence: 1 } } }],
    ["negative score", { answers: { q0: { type: "score", score: -0.01, probabilities: {}, legend: {}, confidence: 1 } } }],
    ["NaN score", { answers: { q0: { type: "score", score: Number.NaN, probabilities: {}, legend: {}, confidence: 1 } } }],
    ["missing answer key", { answers: {} }],
    ["mismatched answer type", { answers: { q0: { type: "noul", noul: 0.8, confidence: 0.8 } } }],
    ["null output", null],
    ["empty object output", {}],
    [
      "safety error response",
      { error: { code: "safety", message: "Request blocked for SECRET_PERSONAL_NAME_TARO" } },
    ],
    [
      "non-Completed envelope state",
      {
        state: "Failed",
        result: {
          answers: {
            q0: {
              type: "score",
              score: 2,
              probabilities: { "2": 1 },
              legend: { "0": "a", "1": "b", "2": "c", "3": "d" },
              confidence: 1,
            },
          },
        },
      },
    ],
    [
      "Completed envelope wrapping safety error",
      {
        state: "Completed",
        result: { error: { code: "safety", message: "Request blocked for SECRET_PERSONAL_NAME_TARO" } },
      },
    ],
  ])("throws LlmError without leaking output on %s", async (_label, raw) => {
    const run = vi.fn<AiRunFn>(async () => raw);
    await expect(
      llmDecide(makeEnv(run), "context", {
        q0: { type: "score", instructions: "rate", criteria: ["a", "b", "c", "d"] },
      }),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof LlmError &&
        e.message === "decision model output does not match schema" &&
        !e.message.includes("SECRET_PERSONAL_NAME_TARO"),
    );
  });

  it("validates local arguments without calling AI binding", async () => {
    const run = vi.fn<AiRunFn>(async () => ({}));
    const env = makeEnv(run);
    const validQ = { q0: { type: "noul", instructions: "ok?" } } as const;

    await expect(llmDecide(env, "", validQ)).rejects.toThrow("decision input is empty");
    await expect(llmDecide(env, "   \n\t ", validQ)).rejects.toThrow("decision input is empty");
    await expect(llmDecide(env, [], validQ)).rejects.toThrow("decision input is empty");
    await expect(llmDecide(env, { type: "text", text: "" }, validQ)).rejects.toThrow("decision input is empty");
    await expect(llmDecide(env, { type: "text", text: " \n " }, validQ)).rejects.toThrow("decision input is empty");
    await expect(llmDecide(env, [{ type: "text", text: "  " }], validQ)).rejects.toThrow("decision input is empty");
    await expect(llmDecide(env, [{ type: "text", text: "ok" }, { type: "text", text: "" }], validQ)).rejects.toThrow(
      "decision input is empty",
    );
    await expect(llmDecide(env, "ok", {})).rejects.toThrow("decision requires at least one question");
    await expect(llmDecide(env, "ok", { "bad key!": { type: "noul", instructions: "ok?" } })).rejects.toThrow(
      "invalid decision question key",
    );
    await expect(llmDecide(env, "ok", { ["k".repeat(65)]: { type: "noul", instructions: "ok?" } })).rejects.toThrow(
      "invalid decision question key",
    );

    const tooMany: Record<string, DecisionQuestion> = {};
    for (let i = 0; i < 1001; i++) tooMany[`q${i}`] = { type: "noul", instructions: "ok?" };
    await expect(llmDecide(env, "ok", tooMany)).rejects.toThrow("too many decision questions");

    expect(run).not.toHaveBeenCalled();

    // Multi-block input with a whitespace-only separator block is allowed when other blocks have content
    const okRun = vi.fn<AiRunFn>(async () => ({ answers: { q0: { type: "noul", noul: 0.8, confidence: 0.8 } } }));
    const multiOut = await llmDecide(
      makeEnv(okRun),
      [
        { type: "text", text: "a" },
        { type: "text", text: "\n" },
        { type: "text", text: "b" },
      ],
      validQ,
    );
    expect(multiOut.answers.q0.noul).toBe(0.8);
    expect(okRun).toHaveBeenCalledTimes(1);
  });

  it("propagates runtime errors from env.AI.run", async () => {
    const run = vi.fn<AiRunFn>(async () => {
      throw new Error("gateway timeout");
    });
    await expect(
      llmDecide(makeEnv(run), "ok", { q0: { type: "noul", instructions: "ok?" } }),
    ).rejects.toThrow("gateway timeout");
  });
});
