import { toJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";

// Model per role. Gemini goes through AI Gateway (BYOK, default alias); Scout runs on Workers AI.
// Which model wins is decided by the phase 3 evaluation; change it here.
const SCOUT = "@cf/meta/llama-4-scout-17b-16e-instruct";
const MODELS = {
  extract: { primary: "google/gemini-4-hydrogen", fallback: SCOUT, reasoningEffort: "low", timeoutMs: 45_000 },
  // Gemini 3.x cannot turn thinking off: "none" is rejected with INVALID_ARGUMENT (7003), so use the lowest level
  analyze: { primary: "google/gemini-3.5-flash-lite", fallback: SCOUT, reasoningEffort: "minimal", timeoutMs: 8_000 },
} as const;

export type LlmRole = keyof typeof MODELS;

type AnySchema = v.GenericSchema;

export class LlmError extends Error {}

/**
 * Calls the role's primary model for JSON matching `schema`, falling back to Scout on error or timeout.
 * The output is validated with the same Valibot schema the JSON Schema was generated from.
 */
export async function llmJson<S extends AnySchema>(
  env: Env,
  role: LlmRole,
  system: string,
  input: unknown,
  schema: S,
): Promise<v.InferOutput<S>> {
  const config = MODELS[role];
  const jsonSchema = toModelSchema(schema);
  const messages = [
    { role: "system", content: system },
    { role: "user", content: typeof input === "string" ? input : JSON.stringify(input) },
  ];

  try {
    const raw = await env.AI.run(
      config.primary,
      {
        messages,
        response_format: { type: "json_schema", json_schema: { name: role, strict: true, schema: jsonSchema } },
        reasoning_effort: config.reasoningEffort,
      },
      {
        gateway: { id: env.AI_GATEWAY_ID },
        extraHeaders: {
          // Never fall through to Unified Billing (Cloudflare credits): use the BYOK key or fail
          "cf-aig-no-wholesale": "true",
          // Gemini models list google-vertex-ai as their primary provider, but the BYOK key is for AI Studio
          "cf-aig-allowed-providers": "google-ai-studio",
        },
        signal: AbortSignal.timeout(config.timeoutMs),
      },
    );
    return parseOutput(raw, schema);
  } catch (primaryError) {
    // Log the failure kind only: request and response bodies contain personal data
    console.warn(`llm ${role}: primary failed (${errorName(primaryError)}), using fallback`);
  }

  const raw = await env.AI.run(
    config.fallback,
    { messages, response_format: { type: "json_schema", json_schema: jsonSchema }, max_tokens: 4096 },
    { gateway: { id: env.AI_GATEWAY_ID }, signal: AbortSignal.timeout(config.timeoutMs * 2) },
  );
  return parseOutput(raw, schema);
}

// Strict structured output wants every object closed; validation stays lenient about extra keys
function toModelSchema(schema: AnySchema): Record<string, unknown> {
  const { $schema: _, ...rest } = toJsonSchema(schema, { target: "draft-2020-12" }) as Record<string, unknown>;
  return closeObjects(rest) as Record<string, unknown>;
}

function closeObjects(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(closeObjects);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(node)) out[k] = closeObjects(val);
  if (out.type === "object" && out.properties) out.additionalProperties = false;
  return out;
}

// Accepts both OpenAI-style (`choices[0].message.content`) and Workers AI (`response`) outputs
function parseOutput<S extends AnySchema>(raw: unknown, schema: S): v.InferOutput<S> {
  const r = raw as { response?: unknown; choices?: { message?: { content?: unknown } }[] } | null;
  let value = r?.choices?.[0]?.message?.content ?? r?.response;
  if (typeof value === "string") {
    try {
      value = JSON.parse(stripCodeFence(value));
    } catch {
      throw new LlmError("model returned invalid JSON");
    }
  }
  const result = v.safeParse(schema, value);
  // Issue details are not included: they can quote the output, which contains personal data
  if (!result.success) throw new LlmError("model output does not match schema");
  return result.output;
}

function stripCodeFence(text: string): string {
  const m = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/.exec(text);
  return m ? m[1]! : text;
}

// Binding errors carry a code and short reason (e.g. "AiGatewayError: 2044: ..."), not the request body.
// Truncated so that an unexpectedly verbose message cannot leak much.
function errorName(e: unknown): string {
  if (e instanceof LlmError) return e.message;
  if (!(e instanceof Error)) return "unknown";
  return `${e.name}: ${e.message}`.slice(0, 300);
}
