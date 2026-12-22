import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import { limit } from "./config";
import type { ResearchContext } from "./guard";
import { ResearchError } from "./responses";
import { adjustBudget, reserveBudget, type Reservation } from "./usageStore";

/**
 * The only place that talks to the Anthropic API. Every call is capped, reserved
 * against the daily budget first, settled to real usage afterwards, and logged.
 */

export const SONNET = "claude-sonnet-4-6";
export const HAIKU = "claude-haiku-4-5-20251001";

// One budget unit is the price of one Sonnet input token
const MODEL_WEIGHT = { [SONNET]: 1, [HAIKU]: 1 / 3 } as const;
const OUTPUT_WEIGHT = 5;
const RETRY_DELAY_MS = 1000;

type Model = keyof typeof MODEL_WEIGHT;

type LlmParams = Omit<Anthropic.MessageCreateParamsNonStreaming, "model" | "stream"> & { model: Model };

interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

/** Budget set aside for several calls, so a multi-call request is served fully or not at all. */
export interface BudgetHold {
  reservation: Reservation;
  remaining: number;
}

export interface LlmContext extends ResearchContext {
  hold?: BudgetHold;
}

function toUnits(model: Model, inputTokens: number, outputTokens: number): number {
  return Math.ceil((inputTokens + OUTPUT_WEIGHT * outputTokens) * MODEL_WEIGHT[model]);
}

function usageUnits(model: Model, usage: Usage): number {
  const input =
    usage.input_tokens +
    1.25 * (usage.cache_creation_input_tokens ?? 0) +
    0.1 * (usage.cache_read_input_tokens ?? 0);
  return toUnits(model, input, usage.output_tokens);
}

/** A deliberately high estimate: UTF-8 bytes / 3, plus tool-use overhead. */
export function estimateUnits(model: Model, inputBytes: number, maxTokens: number): number {
  return toUnits(model, Math.ceil(inputBytes / 3) + 600, Math.min(maxTokens, limit("RESEARCH_MAX_OUTPUT_TOKENS")));
}

export function holdBudget(ctx: ResearchContext, units: number): BudgetHold {
  return { reservation: reserveBudget(ctx.sid, ctx.ip, units), remaining: units };
}

export function releaseHold(hold: BudgetHold): void {
  const unused = hold.remaining;
  hold.remaining = 0;
  adjustBudget(hold.reservation, -unused);
}

function reserveCall(ctx: LlmContext, units: number): Reservation {
  if (ctx.hold && ctx.hold.remaining >= units) {
    ctx.hold.remaining -= units;
    return { ...ctx.hold.reservation, units };
  }
  return reserveBudget(ctx.sid, ctx.ip, units);
}

function prepare(ctx: LlmContext, params: LlmParams, deadlineMs: number) {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new ResearchError(503, "not_configured", "AI features are not configured on this server.");
  }
  if (ctx.signal.aborted) throw abortedError();
  const max_tokens = Math.min(params.max_tokens, limit("RESEARCH_MAX_OUTPUT_TOKENS"));
  const inputBytes = Buffer.byteLength(
    JSON.stringify([params.system ?? "", params.messages, params.tools ?? []])
  );
  const reservation = reserveCall(ctx, estimateUnits(params.model, inputBytes, max_tokens));
  return {
    client: new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }),
    params: { ...params, max_tokens },
    reservation,
    options: {
      signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(deadlineMs)]),
      timeout: deadlineMs,
      maxRetries: 0, // the SDK would retry without reserving budget again
    },
    started: Date.now(),
  };
}

type Prepared = ReturnType<typeof prepare>;

function logCall(
  ctx: LlmContext,
  call: Prepared,
  status: string,
  usage?: Usage | null,
  extra: Record<string, unknown> = {}
): void {
  // Never log prompt or response text here
  console.log(
    JSON.stringify({
      event: "research_llm",
      time: new Date().toISOString(),
      route: ctx.route,
      session: ctx.sid.slice(0, 8),
      ip: ctx.ip,
      model: call.params.model,
      status,
      inputTokens: usage?.input_tokens ?? null,
      outputTokens: usage?.output_tokens ?? null,
      units: usage ? usageUnits(call.params.model, usage) : call.reservation.units,
      ms: Date.now() - call.started,
      ...extra,
    })
  );
}

function settle(call: Prepared, usage: Usage): void {
  adjustBudget(call.reservation, usageUnits(call.params.model, usage) - call.reservation.units);
}

function abortedError(): ResearchError {
  return new ResearchError(499, "aborted", "The request was cancelled.");
}

function timeoutError(): ResearchError {
  return new ResearchError(504, "upstream_timeout", "The AI service took too long to respond. Please try again.");
}

function toResearchError(ctx: LlmContext, err: unknown): ResearchError {
  if (ctx.signal.aborted) return abortedError();
  if (err instanceof ResearchError) return err;
  if (err instanceof Anthropic.APIUserAbortError || err instanceof Anthropic.APIConnectionTimeoutError) {
    return timeoutError();
  }
  if (err instanceof Anthropic.APIError) {
    // A spend limit set in the Anthropic Console is reported as a 400
    const spendLimit = err.status === 400 && /reached your specified .*usage limits/i.test(err.message);
    if (spendLimit || err.status === 401 || err.status === 402 || err.status === 403 || err.status === 429) {
      const retryAfter = Number(err.headers?.get("retry-after"));
      return new ResearchError(
        503,
        "provider_unavailable",
        "The AI service is temporarily unavailable. Please try again later.",
        err.status === 429 && retryAfter > 0 ? Math.ceil(retryAfter) : undefined
      );
    }
  }
  return new ResearchError(503, "upstream_error", "The AI service returned an error. Please try again.");
}

function fail(ctx: LlmContext, call: Prepared, err: unknown): ResearchError {
  const status = err instanceof Anthropic.APIError ? err.status : undefined;
  // A 4xx is rejected before anything is generated. Any other failure may have
  // been billed, so the full reservation is kept.
  if (status !== undefined && status >= 400 && status < 500) {
    adjustBudget(call.reservation, -call.reservation.units);
  }
  const mapped = toResearchError(ctx, err);
  logCall(ctx, call, mapped.code, null, {
    providerStatus: status ?? null,
    requestId: err instanceof Anthropic.APIError ? (err.requestID ?? null) : null,
  });
  return mapped;
}

/** Sends one request. Retries once if the provider was busy, reserving budget for each attempt. */
export async function createMessage(
  ctx: LlmContext,
  params: LlmParams,
  deadlineMs: number
): Promise<Anthropic.Message> {
  for (let attempt = 0; ; attempt++) {
    const call = prepare(ctx, params, deadlineMs);
    let message: Anthropic.Message;
    try {
      message = await call.client.messages.create(call.params, call.options);
    } catch (err) {
      const failure = fail(ctx, call, err);
      const busy = err instanceof Anthropic.APIError && (err.status === 429 || (err.status ?? 0) >= 500);
      if (!busy || attempt > 0) throw failure;
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      continue;
    }
    settle(call, message.usage);
    logCall(ctx, call, "ok", message.usage, { stopReason: message.stop_reason });
    return message;
  }
}

/**
 * Starts a streamed reply. Resolves only after the first event has arrived, so
 * provider errors can still become a proper HTTP status.
 */
export async function streamText(
  ctx: LlmContext,
  params: LlmParams,
  deadlineMs: number
): Promise<AsyncGenerator<string, void, void>> {
  const call = prepare(ctx, params, deadlineMs);
  let events: AsyncIterator<Anthropic.RawMessageStreamEvent>;
  let next: IteratorResult<Anthropic.RawMessageStreamEvent>;
  try {
    const stream = await call.client.messages.create({ ...call.params, stream: true }, call.options);
    events = stream[Symbol.asyncIterator]();
    next = await events.next();
    // The SDK ends the stream quietly, without an error, when its signal aborts
    if (next.done) throw timeoutError();
  } catch (err) {
    throw fail(ctx, call, err);
  }

  return (async function* () {
    let usage: Usage | null = null;
    let stopReason: string | null = null;
    let finished = false;
    let failure: ResearchError | undefined;
    try {
      while (!next.done) {
        const event = next.value;
        if (event.type === "message_start") {
          usage = { ...event.message.usage };
        } else if (event.type === "message_delta") {
          if (usage) (usage as Usage).output_tokens = event.usage.output_tokens; // cumulative
          stopReason = event.delta.stop_reason;
        } else if (event.type === "message_stop") {
          finished = true;
        } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          yield event.delta.text;
        }
        next = await events.next();
      }
      if (!finished) throw timeoutError();
    } catch (err) {
      failure = fail(ctx, call, err);
      throw failure;
    } finally {
      if (finished && usage) {
        settle(call, usage);
        logCall(ctx, call, "ok", usage, { stopReason });
      } else if (!failure) {
        // Stopped early: output usage is unknown, so the full reservation is kept
        logCall(ctx, call, "aborted");
      }
    }
  })();
}
