import * as v from "valibot";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LlmError, llmJson } from "../worker/memory/llm";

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

    const [model, params] = run.mock.calls[0] as [
      string,
      {
        messages: { role: string; content: string }[];
        response_format: { json_schema: { name: string } };
        reasoning_effort: string;
      },
    ];
    expect(model).toBe("google/gemini-3.5-flash-lite");
    expect(params.reasoning_effort).toBe("minimal");
    expect(params.response_format.json_schema.name).toBe("analyze");
    expect(params.messages[1]).toEqual({ role: "user", content: '{"query":"abc","n":2}' });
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

  it("falls back to Scout with doubled timeout and no extraHeaders when primary throws an Error", async () => {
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
      { gateway: { id: string }; extraHeaders?: unknown; signal: AbortSignal },
    ];
    expect(fbModel).toBe(SCOUT);
    expect(fbParams.max_tokens).toBe(4096);
    expect(fbParams.reasoning_effort).toBeUndefined();
    expect(fbParams.response_format.type).toBe("json_schema");
    expect(fbParams.response_format.json_schema).not.toHaveProperty("strict");
    expect(fbOpts.gateway).toEqual({ id: "gw-test" });
    expect(fbOpts.extraHeaders).toBeUndefined();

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
