import { z } from "zod";

const maxEvidence = 100;
const maxWindowMs = 31 * 24 * 60 * 60 * 1000;
const isoDate = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value).toISOString());

const investigationRequest = z.strictObject({
  question: z.string().trim().min(1).max(1000),
  source: z.string().trim().min(1).max(120),
  query: z
    .strictObject({
      from: isoDate,
      to: isoDate,
      limit: z.number().int().min(1).max(maxEvidence),
    })
    .refine(({ from, to }) => {
      const windowMs = Date.parse(to) - Date.parse(from);
      return windowMs > 0 && windowMs <= maxWindowMs;
    }),
});

export type InvestigationRequest = z.infer<typeof investigationRequest>;
export function parseInvestigationRequest(value: unknown): InvestigationRequest {
  const result = investigationRequest.safeParse(value);
  if (!result.success) throw new Error("Invalid investigation request");
  return result.data;
}

// Reader URLs carry strings. Normalize numeric IDs once at the provider boundary so
// persisted evidence and consumers see the same locator for a native or host record.
const recordId = z.union([
  z.uuid(),
  z.int().positive().transform(String),
  z
    .string()
    .max(16)
    .regex(/^[1-9][0-9]*$/)
    .refine((value) => Number.isSafeInteger(Number(value))),
]);

export const observation = z.strictObject({
  id: z.string().trim().min(1).max(120),
  occurredAt: isoDate,
  summary: z.string().trim().min(1).max(800),
  reference: z.string().trim().min(1).max(500).optional(),
  recordRef: z
    .strictObject({
      reader: z.string().regex(/^read_[a-z][a-z0-9_]{0,58}$/),
      id: recordId,
    })
    .optional(),
});
export type Observation = z.infer<typeof observation>;

export interface ObservationSource {
  read(input: {
    organization: string;
    query: InvestigationRequest["query"];
    signal: AbortSignal;
  }): Promise<readonly z.input<typeof observation>[]>;
}

export const investigationAnswer = z.strictObject({
  status: z.enum(["finding", "no_finding", "insufficient_evidence"]),
  summary: z.string().trim().min(1).max(2000),
  evidenceIds: z.array(z.string().min(1).max(120)).max(maxEvidence),
});
export type InvestigationAnswer = z.infer<typeof investigationAnswer>;
export interface InvestigationAgent {
  analyze(input: {
    question: string;
    observations: readonly Observation[];
    signal: AbortSignal;
  }): Promise<InvestigationAnswer>;
}
export interface InvestigationResult {
  status: InvestigationAnswer["status"];
  summary: string;
  source: string;
  query: InvestigationRequest["query"];
  reviewedObservations: number;
  evidence: Observation[];
}

export class InvestigationError extends Error {
  constructor(
    public readonly code: "source_unavailable" | "invalid_evidence" | "invalid_agent_result",
  ) {
    super(code);
  }
}

export function createInvestigationRunner(
  sources: ReadonlyMap<string, ObservationSource>,
  agent: InvestigationAgent,
) {
  return async (organization: string, request: InvestigationRequest, signal: AbortSignal) => {
    const source = sources.get(request.source);
    if (!source) throw new InvestigationError("source_unavailable");
    signal.throwIfAborted();
    const records = await source.read({ organization, query: request.query, signal });
    if (records.length > request.query.limit) throw new InvestigationError("invalid_evidence");
    const observations = new Map<string, Observation>();
    for (const record of records) {
      const parsed = observation.safeParse(record);
      if (
        !parsed.success ||
        parsed.data.occurredAt < request.query.from ||
        parsed.data.occurredAt >= request.query.to ||
        observations.has(parsed.data.id)
      ) {
        throw new InvestigationError("invalid_evidence");
      }
      observations.set(parsed.data.id, parsed.data);
    }
    signal.throwIfAborted();
    const result = {
      source: request.source,
      query: request.query,
      reviewedObservations: observations.size,
      evidence: [] as Observation[],
    };
    if (observations.size === 0) {
      return {
        ...result,
        status: "insufficient_evidence",
        summary: "No observations were available in the requested window.",
      } satisfies InvestigationResult;
    }
    const answer = investigationAnswer.safeParse(
      await agent.analyze({
        question: request.question,
        // The record locator stays in the runtime. Agents cite the opaque evidence ID.
        observations: [...observations.values()].map(({ recordRef: _recordRef, ...fact }) => fact),
        signal,
      }),
    );
    signal.throwIfAborted();
    if (
      !answer.success ||
      (answer.data.status === "finding" && answer.data.evidenceIds.length === 0)
    ) {
      throw new InvestigationError("invalid_agent_result");
    }
    for (const id of new Set(answer.data.evidenceIds)) {
      const evidence = observations.get(id);
      if (!evidence) throw new InvestigationError("invalid_agent_result");
      result.evidence.push(evidence);
    }
    return { ...result, status: answer.data.status, summary: answer.data.summary };
  };
}

export type InvestigationRunner = ReturnType<typeof createInvestigationRunner>;
