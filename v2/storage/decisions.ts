import { and, eq } from "drizzle-orm";
import type { Database } from "./database";
import { decisions } from "./schema";

export type DecisionRecord = typeof decisions.$inferSelect;
export type DecisionInput = Omit<DecisionRecord, "createdAt">;

export function createDecisionStore(database: Database) {
  async function read(scope: string, proposal: string): Promise<DecisionRecord | null> {
    const [record] = await database.orm
      .select()
      .from(decisions)
      .where(and(eq(decisions.scope, scope), eq(decisions.proposal, proposal)))
      .limit(1);
    return record ?? null;
  }

  async function decide(input: DecisionInput): Promise<DecisionRecord> {
    const [created] = await database.orm
      .insert(decisions)
      .values(input)
      .onConflictDoNothing({ target: [decisions.scope, decisions.proposal] })
      .returning();
    if (created) return created;
    const existing = await read(input.scope, input.proposal);
    if (existing) return existing;
    throw new Error("Recorded decision is missing");
  }

  return { read, decide };
}
