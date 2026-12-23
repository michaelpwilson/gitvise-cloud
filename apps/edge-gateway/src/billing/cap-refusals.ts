import { UsageCreditsStore, UsageCreditsRefusal, type ReserveInput } from '@galelight/usage-credits';

/**
 * A spend cap refuses work before its limit is spent, when the estimate would pass it. That refusal is noted, so the
 * member it stopped can read the cap. It is kept with the balance's notices, under its own kind, which owners are not
 * shown. The scope is the member and the limit, so a cap raised since is no longer named.
 */
export const CAP_REFUSED = 'cap_refused';

export function refusedScope(userId: string, limitMicro: number): string {
  return `${userId}|${limitMicro}`;
}

export class NotingCapRefusals extends UsageCreditsStore {
  constructor(
    private readonly db: D1Database,
    ...store: ConstructorParameters<typeof UsageCreditsStore>
  ) {
    super(...store);
  }

  override async reserveBalanceHold(input: ReserveInput): ReturnType<UsageCreditsStore['reserveBalanceHold']> {
    try {
      return await super.reserveBalanceHold(input);
    } catch (error) {
      if (error instanceof UsageCreditsRefusal && error.code === 'SPEND_CAP_REACHED' && input.userId !== null && 'limitMicro' in error.details) {
        // Only the reading of the cap depends on the note: the refusal is answered whether or not it is written.
        await this.note(input.walletId, refusedScope(input.userId, error.details.limitMicro)).catch((failure: unknown) => {
          console.error(JSON.stringify({ event: 'usage_credits.cap_refusal_not_noted', walletId: input.walletId, error: String(failure) }));
        });
      }
      throw error;
    }
  }

  private async note(walletId: string, scope: string): Promise<void> {
    const now = Date.now();
    await this.db
      .prepare('INSERT INTO usage_notices (wallet_id, kind, scope_key, period_key, created_at) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT DO NOTHING')
      .bind(walletId, CAP_REFUSED, scope, new Date(now).toISOString().slice(0, 7), now)
      .run();
  }
}

/** The scopes the member was refused in this UTC month. */
export async function capRefusalsOf(db: D1Database, walletId: string, userId: string): Promise<ReadonlySet<string>> {
  const rows = await db
    .prepare(`SELECT scope_key FROM usage_notices WHERE wallet_id = ?1 AND kind = ?2 AND period_key = ?3 AND scope_key LIKE ?4`)
    .bind(walletId, CAP_REFUSED, new Date().toISOString().slice(0, 7), `${userId}|%`)
    .all<{ scope_key: string }>();
  return new Set(rows.results.map((row) => row.scope_key));
}
