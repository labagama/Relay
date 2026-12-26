import type Database from "better-sqlite3";

type Range = { scope: string | null; guild: string; since: number; now: number };
type Staff = {
  userId: string; claimedCount: number; firstReplies: number; closedCount: number;
  responseSamples: number; avgResponseSeconds: number | null;
};

export function ticketAnalytics(db: Database.Database) {
  // A legacy alert proves a miss even when the original target is unavailable.
  const opened = db.prepare<Range, {
    responder: string | null; volume: number; replies: number; samples: number;
    seconds: number; misses: number; assessed: number; unknownTargets: number;
  }>(`
    WITH cohort AS (
      SELECT first_responder_id, first_response_at, created_at,
        unixepoch(first_response_at) - created_at AS duration,
        CASE WHEN sla_target_minutes IS NULL THEN CASE WHEN sla_alerted_at IS NOT NULL THEN 1 END
          WHEN sla_target_minutes > 0 THEN
            (CASE WHEN first_response_at IS NOT NULL THEN unixepoch(first_response_at)
              WHEN status='closed' THEN closed_at ELSE @now END) >= created_at + sla_target_minutes*60
        END AS missed, sla_target_minutes
      FROM tickets WHERE guild_id=@guild AND (@scope IS NULL OR id IN (SELECT value FROM json_each(@scope)))
      AND created_at BETWEEN @since AND @now
    )
    SELECT first_responder_id AS responder, count(*) AS volume, count(first_response_at) AS replies,
      count(*) FILTER (WHERE duration>=0) AS samples, total(duration) FILTER (WHERE duration>=0) AS seconds,
      count(*) FILTER (WHERE missed) AS misses, count(missed) AS assessed,
      count(*) FILTER (WHERE sla_target_minutes IS NULL) AS unknownTargets
    FROM cohort GROUP BY first_responder_id`);
  const closed = db.prepare<Range & { bot: string }, {
    closer: string | null; kind: "automated" | "opener" | "staff" | "unknown";
    volume: number; samples: number; seconds: number;
  }>(`
    SELECT closed_by AS closer, CASE WHEN closed_by IS NULL THEN 'unknown'
      WHEN closed_by=@bot THEN 'automated' WHEN closed_by=opener_id THEN 'opener' ELSE 'staff' END AS kind,
      count(*) AS volume, count(*) FILTER (WHERE closed_at>=created_at) AS samples,
      total(closed_at-created_at) FILTER (WHERE closed_at>=created_at) AS seconds
    FROM tickets WHERE guild_id=@guild AND (@scope IS NULL OR id IN (SELECT value FROM json_each(@scope)))
      AND status='closed' AND closed_at BETWEEN @since AND @now
    GROUP BY closer, kind`);

  return (range: Range, bot: string, owners: Map<string, number>) => {
    const staff = new Map<string, Staff>();
    function member(userId: string) {
      if (!staff.has(userId)) staff.set(userId, { userId, claimedCount: owners.get(userId) ?? 0,
        firstReplies: 0, closedCount: 0, responseSamples: 0, avgResponseSeconds: null });
      return staff.get(userId)!;
    }
    for (const id of owners.keys()) member(id);
    let openedInWindow = 0, responseSamples = 0, responseSeconds = 0, unknownResponders = 0;
    let slaBreachCount = 0, slaSamples = 0, unknownTargets = 0;
    for (const row of opened.all(range)) {
      openedInWindow += row.volume;
      responseSamples += row.samples;
      responseSeconds += row.seconds;
      slaBreachCount += row.misses;
      slaSamples += row.assessed;
      unknownTargets += row.unknownTargets;
      if (row.responder) Object.assign(member(row.responder), { firstReplies: row.replies,
        responseSamples: row.samples, avgResponseSeconds: row.samples ? row.seconds / row.samples : null });
      else unknownResponders += row.replies;
    }
    let closedInWindow = 0, resolutionSamples = 0, resolutionSeconds = 0;
    const closures = { staff: 0, opener: 0, automated: 0, unknown: 0 };
    for (const row of closed.all({ ...range, bot })) {
      closedInWindow += row.volume;
      resolutionSamples += row.samples;
      resolutionSeconds += row.seconds;
      closures[row.kind] += row.volume;
      if (row.kind === "staff" && row.closer) member(row.closer).closedCount = row.volume;
    }
    return { openedInWindow, closedInWindow, closures, responseSamples, resolutionSamples,
      avgFirstResponseSeconds: responseSamples ? responseSeconds / responseSamples : null,
      avgResolutionSeconds: resolutionSamples ? resolutionSeconds / resolutionSamples : null,
      unknownResponders, unknownTargets, slaBreachCount, slaSamples,
      staffLeaderboard: [...staff.values()].sort((a, b) => b.closedCount - a.closedCount
        || b.firstReplies - a.firstReplies || b.claimedCount - a.claimedCount || a.userId.localeCompare(b.userId)) };
  };
}
