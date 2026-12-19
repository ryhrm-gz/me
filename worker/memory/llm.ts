import { toJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";

// Model per role. Gemini goes through AI Gateway (BYOK, default alias); Scout runs on Workers AI.
// Chosen with the evaluation in eval/ (docs/design.md §13.1); rerun it before changing a model.
const SCOUT = "@cf/meta/llama-4-scout-17b-16e-instruct";
const MODELS = {
  extract: { primary: "google/gemini-helium", fallback: SCOUT, reasoningEffort: "low", timeoutMs: 45_000 },
  // Gemini 3.x cannot turn thinking off: "none" is rejected with INVALID_ARGUMENT (7003), so use the lowest level
  analyze: { primary: "google/gemini-3.5-flash-lite", fallback: SCOUT, reasoningEffort: "minimal", timeoutMs: 8_000 },
} as const;

export const DECISION_MODEL = "google/gemini-decision-1";
const DECISION_TIMEOUT_MS = 5_000;
// Limits from Gemini Decisions API (https://aistudio.google.com/docs/decisions-api#limits)
// and Cloudflare's google/gemini-decision-1 schema-input.json.
const MAX_DECISION_QUESTIONS = 1_000;
const DECISION_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;

const AI_GATEWAY_HEADERS: Record<string, string> = {
  // Keep metadata logs (tokens, status, duration, cost) without storing personal prompts or responses
  "cf-aig-collect-log-payload": "false",
};

const GOOGLE_AI_STUDIO_HEADERS: Record<string, string> = {
  ...AI_GATEWAY_HEADERS,
  // Never fall through to Unified Billing (Cloudflare credits): use the BYOK key or fail
  "cf-aig-no-wholesale": "true",
  // Gemini models list google-vertex-ai as their primary provider, but the BYOK key is for AI Studio
  "cf-aig-allowed-providers": "google-ai-studio",
};

export type LlmRole = keyof typeof MODELS;

type AnySchema = v.GenericSchema;

export class LlmError extends Error {}

export type DecisionTextContent = { type: "text"; text: string };
export type DecisionInput = string | DecisionTextContent | DecisionTextContent[];

export type DecisionNoulQuestion = {
  type: "noul";
  instructions: DecisionInput;
  criteria?: { true_description: string; false_description: string };
};
export type DecisionChoiceQuestion = {
  type: "choice";
  instructions: DecisionInput;
  criteria: Record<string, string>;
};
export type DecisionScoreQuestion = {
  type: "score";
  instructions: DecisionInput;
  criteria: [string, string, ...string[]];
};
export type DecisionQuestion = DecisionNoulQuestion | DecisionChoiceQuestion | DecisionScoreQuestion;

export type DecisionNoulAnswer = { type: "noul"; noul: number; confidence: number };
export type DecisionChoiceAnswer = {
  type: "choice";
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
};
export type DecisionScoreAnswer = {
  type: "score";
  score: number;
  probabilities: Record<string, number>;
  legend: Record<string, string>;
  confidence: number;
};
export type DecisionAnswer = DecisionNoulAnswer | DecisionChoiceAnswer | DecisionScoreAnswer;

export type DecisionResult<Q extends Record<string, DecisionQuestion>> = {
  answers: {
    [K in keyof Q]: Q[K]["type"] extends "noul"
      ? DecisionNoulAnswer
      : Q[K]["type"] extends "choice"
        ? DecisionChoiceAnswer
        : DecisionScoreAnswer;
  };
};

const UnitProb = v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1));
const DecisionNoulAnswerSchema = v.object({
  type: v.literal("noul"),
  noul: UnitProb,
  confidence: UnitProb,
});
const DecisionChoiceAnswerSchema = v.object({
  type: v.literal("choice"),
  choice: v.string(),
  probabilities: v.record(v.string(), UnitProb),
  confidence: UnitProb,
});
const DecisionScoreAnswerSchema = v.object({
  type: v.literal("score"),
  score: v.pipe(v.number(), v.finite(), v.minValue(-1e-6)),
  probabilities: v.record(v.string(), UnitProb),
  legend: v.record(v.string(), v.string()),
  confidence: UnitProb,
});
const DecisionResponseSchema = v.object({
  answers: v.record(
    v.string(),
    v.variant("type", [DecisionNoulAnswerSchema, DecisionChoiceAnswerSchema, DecisionScoreAnswerSchema]),
  ),
});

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
        extraHeaders: GOOGLE_AI_STUDIO_HEADERS,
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
    {
      gateway: { id: env.AI_GATEWAY_ID },
      extraHeaders: AI_GATEWAY_HEADERS,
      signal: AbortSignal.timeout(config.timeoutMs * 2),
    },
  );
  return parseOutput(raw, schema);
}

/**
 * Evaluates typed decision questions in one pass via Gemini Decision 1 (zero output tokens).
 * Validates local input constraints and verifies every requested answer key and type in the response.
 */
export async function llmDecide<Q extends Record<string, DecisionQuestion>>(
  env: Env,
  input: DecisionInput,
  questions: Q,
  opts: { timeoutMs?: number } = {},
): Promise<DecisionResult<Q>> {
  if (hasEmptyDecisionInput(input)) throw new LlmError("decision input is empty");
  const entries = Object.entries(questions);
  if (entries.length === 0) throw new LlmError("decision requires at least one question");
  if (entries.length > MAX_DECISION_QUESTIONS) throw new LlmError("too many decision questions");
  for (const [key] of entries) {
    if (!DECISION_KEY_RE.test(key)) throw new LlmError("invalid decision question key");
  }

  const raw = await env.AI.run(
    DECISION_MODEL,
    { input, questions },
    {
      gateway: { id: env.AI_GATEWAY_ID },
      extraHeaders: GOOGLE_AI_STUDIO_HEADERS,
      signal: AbortSignal.timeout(opts.timeoutMs ?? DECISION_TIMEOUT_MS),
    },
  );

  const parsed = v.safeParse(DecisionResponseSchema, unwrapDecisionPayload(raw));
  // Issue details are not included: they can quote the output, which contains personal data
  if (!parsed.success) throw new LlmError("decision model output does not match schema");

  const answers: Record<string, DecisionAnswer> = {};
  for (const [key, q] of entries) {
    const ans = Object.hasOwn(parsed.output.answers, key) ? parsed.output.answers[key] : undefined;
    if (!ans || ans.type !== q.type) throw new LlmError("decision model output does not match schema");
    if (q.type === "choice" && ans.type === "choice" && !Object.hasOwn(q.criteria, ans.choice)) {
      throw new LlmError("decision model output does not match schema");
    }
    if (q.type === "score" && ans.type === "score") {
      const maxLevel = q.criteria.length - 1;
      if (ans.score < -1e-6 || ans.score > maxLevel + 1e-6) {
        throw new LlmError("decision model output does not match schema");
      }
      answers[key] = { ...ans, score: Math.min(maxLevel, Math.max(0, ans.score)) || 0 };
      continue;
    }
    answers[key] = ans;
  }

  return { answers } as DecisionResult<Q>;
}

function unwrapDecisionPayload(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  if (Object.hasOwn(raw, "answers")) return raw;
  const r = raw as Record<string, unknown>;
  // Cloudflare's AI binding wraps google/gemini-decision-1 responses in `{ state: "Completed", result: { answers, usage } }`,
  // whereas schema-output.json documents `{ answers, usage }` at the top level. Accept both shapes.
  if (Object.hasOwn(r, "result") && (!Object.hasOwn(r, "state") || r.state === "Completed")) {
    return r.result;
  }
  return raw;
}

function hasEmptyDecisionInput(input: DecisionInput): boolean {
  if (typeof input === "string") return input.trim().length === 0;
  if (Array.isArray(input)) {
    return (
      input.length === 0 ||
      input.some((block) => block.text.length === 0) ||
      input.every((block) => block.text.trim().length === 0)
    );
  }
  return input.text.trim().length === 0;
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
export function errorName(e: unknown): string {
  if (e instanceof LlmError) return e.message;
  if (!(e instanceof Error)) return "unknown";
  return `${e.name}: ${e.message}`.slice(0, 300);
}
