import { describe, expect, it } from "vitest";

import {
  quotaSuccessSchema,
  type QuotaSnapshot,
} from "../../src/domain/quota.js";
import { buildCliForecast } from "../../src/history/cli-forecast.js";
import {
  buildHistoryAnalytics,
  projectExhaustion,
  providerResetMarkers,
} from "../../src/history/analytics.js";
import type {
  HistoryLimitSeries,
  HistoryResetEvent,
  HistorySeriesPoint,
} from "../../src/history/types.js";
import {
  claudeSnapshot,
  codexSnapshot,
  codexSnapshotWithSpark,
  nowMilliseconds,
  resetAfter,
} from "../helpers/quota-fixtures.js";

function point(
  observedAt: string,
  usedPercent: number,
  resetAt: string | null,
): HistorySeriesPoint {
  return {
    observedAt,
    usedPercent,
    minimumUsedPercent: usedPercent,
    maximumUsedPercent: usedPercent,
    resetAt,
    windowDurationMinutes: null,
    sampleCount: 1,
    resolution: "raw",
  };
}

function minutesBeforeNow(minutes: number): string {
  return new Date(nowMilliseconds - minutes * 60_000).toISOString();
}

function series(
  key: string,
  values: readonly number[],
  resetAt: string | null = resetAfter(300),
): HistoryLimitSeries {
  return {
    accountAlias: "claude-ops@example.com",
    platform: "Claude",
    plan: "max",
    limit: {
      key,
      label: key,
      scope: "window",
      availability: "available",
    },
    points: values.map((value, index) =>
      point(minutesBeforeNow((values.length - index - 1) * 60), value, resetAt),
    ),
  };
}

function withoutResets(
  snapshot: QuotaSnapshot,
  keys: readonly string[],
): QuotaSnapshot {
  if (snapshot.status !== "ok") {
    throw new TypeError("Expected a successful quota fixture.");
  }
  return quotaSuccessSchema.parse({
    ...snapshot,
    limits: snapshot.limits.map((limit) =>
      keys.includes(limit.key) ? { ...limit, resetAt: null } : limit,
    ),
  });
}

function resetEvent(
  limitKey: string,
  resetAt: string,
  lastSeenAt = minutesBeforeNow(1),
): HistoryResetEvent {
  return {
    accountAlias: "claude-ops@example.com",
    platform: "Claude",
    limitKey,
    resetAt,
    lastSeenAt,
    kind: "provider",
  };
}

function accountThroughputSeries(
  accountAlias: string,
  platform: "Claude" | "Codex",
  key: string,
  values: readonly number[],
): HistoryLimitSeries {
  return {
    accountAlias,
    platform,
    plan: platform === "Claude" ? "max" : "pro",
    limit: {
      key,
      label: key,
      scope: "window",
      availability: "available",
    },
    points: values.map((value, index) =>
      point(minutesBeforeNow((values.length - index - 1) * 15), value, null),
    ),
  };
}

describe("historical quota analytics", () => {
  it("estimates a robust rate and reports exhaustion before reset", () => {
    const resetAt = new Date(nowMilliseconds + 5 * 60 * 60_000).toISOString();
    const result = projectExhaustion(
      [
        point(minutesBeforeNow(120), 70, resetAt),
        point(minutesBeforeNow(60), 80, resetAt),
        point(minutesBeforeNow(0), 90, resetAt),
      ],
      resetAt,
    );

    expect(result.status).toBe("exhausts_before_reset");
    expect(result.ratePercentPerHour).toBe(10);
    expect(result.projectedExhaustionAt).toBe(
      new Date(nowMilliseconds + 60 * 60_000).toISOString(),
    );
  });

  it("never fits a rate across provider reset epochs", () => {
    const oldReset = minutesBeforeNow(180);
    const currentReset = resetAfter(300);
    const result = projectExhaustion(
      [
        point(minutesBeforeNow(240), 90, oldReset),
        point(minutesBeforeNow(120), 5, currentReset),
        point(minutesBeforeNow(60), 10, currentReset),
        point(minutesBeforeNow(0), 15, currentReset),
      ],
      currentReset,
    );

    expect(result.sampleCount).toBe(3);
    expect(result.ratePercentPerHour).toBe(5);
    expect(result.status).toBe("reset_before_exhaustion");
  });

  it("uses a monotonic envelope and the fastest supported recent pace", () => {
    const resetAt = resetAfter(600);
    const result = projectExhaustion(
      [
        point(minutesBeforeNow(720), 50, resetAt),
        point(minutesBeforeNow(180), 88, resetAt),
        point(minutesBeforeNow(60), 92, resetAt),
        point(minutesBeforeNow(30), 94, resetAt),
        point(minutesBeforeNow(1), 96, resetAt),
        point(minutesBeforeNow(0), 95, resetAt),
      ],
      resetAt,
    );

    expect(result.status).toBe("exhausts_before_reset");
    expect(result.projectedFromUsedPercent).toBe(95);
    expect(result.ratePercentPerHour).toBe(4);
    expect(result.rateBasis).toBe("recent_30m");
    expect(result.projectedExhaustionAt).toBe(
      new Date(nowMilliseconds + 75 * 60_000).toISOString(),
    );
    expect(result.projectedExhaustionRangeEndAt).not.toBeNull();
  });

  it.each([69, 71, 91, 99])(
    "uses the latest %i%% reading after historical exhaustion",
    (usedPercent) => {
      const resetAt = resetAfter(1440);
      const result = projectExhaustion(
        [
          point(minutesBeforeNow(180), 98, resetAt),
          point(minutesBeforeNow(120), 100, resetAt),
          point(minutesBeforeNow(60), usedPercent, resetAt),
          point(minutesBeforeNow(30), usedPercent, resetAt),
          point(minutesBeforeNow(0), usedPercent, resetAt),
        ],
        resetAt,
      );
      expect(result.status).not.toBe("already_exhausted");
      expect(result.projectedFromUsedPercent).toBe(usedPercent);
      if (result.projectedExhaustionAt !== null) {
        expect(Date.parse(result.projectedExhaustionAt)).toBeGreaterThan(
          nowMilliseconds,
        );
      }
    },
  );

  it("fits renewed consumption after a material correction with the same reset", () => {
    const resetAt = resetAfter(1440);
    const result = projectExhaustion(
      [
        point(minutesBeforeNow(180), 100, resetAt),
        point(minutesBeforeNow(120), 60, resetAt),
        point(minutesBeforeNow(60), 65, resetAt),
        point(minutesBeforeNow(0), 70, resetAt),
      ],
      resetAt,
    );
    expect(result.status).toBe("exhausts_before_reset");
    expect(result.sampleCount).toBe(3);
    expect(result.ratePercentPerHour).toBe(5);
    expect(result.projectedFromUsedPercent).toBe(70);
    expect(result.projectedExhaustionAt).toBe(resetAfter(360));
  });

  it("withholds projections for sparse or flat observations", () => {
    const resetAt = resetAfter(300);
    expect(
      projectExhaustion(
        [
          point(minutesBeforeNow(60), 20, resetAt),
          point(minutesBeforeNow(0), 20, resetAt),
        ],
        resetAt,
      ).status,
    ).toBe("insufficient_history");
  });

  it("reports an idle limit as flat once enough history exists", () => {
    const resetAt = resetAfter(300);
    const result = projectExhaustion(
      [
        point(minutesBeforeNow(45), 0, resetAt),
        point(minutesBeforeNow(30), 0, resetAt),
        point(minutesBeforeNow(15), 0, resetAt),
        point(minutesBeforeNow(0), 0, resetAt),
      ],
      resetAt,
    );

    expect(result.status).toBe("not_consuming");
    expect(result.ratePercentPerHour).toBe(0);
    expect(result.rateBasis).toBeNull();
    expect(result.projectedFromUsedPercent).toBe(0);
    expect(result.projectedExhaustionAt).toBeNull();
    expect(result.projectedExhaustionRangeEndAt).toBeNull();
    expect(result.sampleCount).toBe(4);
  });

  it("preserves a fresh exhausted reading when retained series are unavailable", () => {
    const result = buildHistoryAnalytics({
      snapshots: [claudeSnapshot({ sessionUsed: 100 })],
      series: [],
      historyHealth: "unavailable",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      timeZone: "America/Los_Angeles",
    });
    const session = result.accounts[0]?.limits.find(
      (limit) => limit.key === "base.session",
    );

    expect(session?.points).toEqual([]);
    expect(session?.projection).toEqual(
      expect.objectContaining({
        status: "already_exhausted",
        projectedFromUsedPercent: 100,
        projectedExhaustionAt: new Date(nowMilliseconds).toISOString(),
        sampleCount: 1,
        spanMinutes: 0,
      }),
    );
  });

  it("prefers the current provider reset over retained history", () => {
    const currentReset = resetAfter(300);
    const result = buildHistoryAnalytics({
      snapshots: [claudeSnapshot({ weeklyRemainingMinutes: 300 })],
      series: [],
      resetEvents: [resetEvent("base.weekly", resetAfter(600))],
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      timeZone: "America/Los_Angeles",
    });

    expect(
      result.accounts[0]?.limits.find((limit) => limit.key === "base.weekly"),
    ).toEqual(
      expect.objectContaining({
        resetAt: currentReset,
        resetSource: "provider",
      }),
    );
  });

  it("advances a recent weekly anchor and shares it with Fable", () => {
    const snapshot = withoutResets(claudeSnapshot(), [
      "base.weekly",
      "fable.weekly",
    ]);
    const previousReset = minutesBeforeNow(24 * 60);
    const expectedReset = new Date(
      Date.parse(previousReset) + 7 * 24 * 60 * 60_000,
    ).toISOString();
    const result = buildHistoryAnalytics({
      snapshots: [snapshot],
      series: [series("base.weekly", [10, 20, 30], null)],
      resetEvents: [resetEvent("base.weekly", previousReset)],
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 7 * 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      timeZone: "America/Los_Angeles",
    });

    const weekly = result.accounts[0]?.limits.find(
      (limit) => limit.key === "base.weekly",
    );
    const fable = result.accounts[0]?.limits.find(
      (limit) => limit.key === "fable.weekly",
    );
    expect(weekly).toEqual(
      expect.objectContaining({
        resetAt: expectedReset,
        resetSource: "expected",
      }),
    );
    expect(fable).toEqual(
      expect.objectContaining({
        resetAt: expectedReset,
        resetSource: "expected",
      }),
    );
    expect(weekly?.projection.status).toBe("exhaustion_projected");
  });

  it("carries a still-future Session reset but does not extrapolate it", () => {
    const snapshot = withoutResets(
      claudeSnapshot({ sessionRemainingMinutes: null }),
      ["base.session"],
    );
    const futureReset = resetAfter(60);
    const future = buildHistoryAnalytics({
      snapshots: [snapshot],
      series: [],
      resetEvents: [resetEvent("base.session", futureReset)],
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      timeZone: "America/Los_Angeles",
    });
    const elapsed = buildHistoryAnalytics({
      snapshots: [snapshot],
      series: [],
      resetEvents: [resetEvent("base.session", minutesBeforeNow(60))],
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      timeZone: "America/Los_Angeles",
    });

    expect(
      future.accounts[0]?.limits.find((limit) => limit.key === "base.session"),
    ).toEqual(
      expect.objectContaining({
        resetAt: futureReset,
        resetSource: "expected",
      }),
    );
    expect(
      elapsed.accounts[0]?.limits.find((limit) => limit.key === "base.session"),
    ).toEqual(expect.objectContaining({ resetAt: null, resetSource: null }));
  });

  it("refuses to advance a weekly anchor by more than one period", () => {
    const snapshot = withoutResets(claudeSnapshot(), ["base.weekly"]);
    const result = buildHistoryAnalytics({
      snapshots: [snapshot],
      series: [],
      resetEvents: [resetEvent("base.weekly", minutesBeforeNow(8 * 24 * 60))],
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 10 * 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      timeZone: "America/Los_Angeles",
    });

    expect(
      result.accounts[0]?.limits.find((limit) => limit.key === "base.weekly"),
    ).toEqual(expect.objectContaining({ resetAt: null, resetSource: null }));
  });

  it("refuses an expected reset whose local time does not exist", () => {
    const springNow = Date.parse("2026-03-02T18:00:00.000Z");
    const snapshot = withoutResets(claudeSnapshot(), ["base.weekly"]);
    const result = buildHistoryAnalytics({
      snapshots: [snapshot],
      series: [],
      resetEvents: [
        resetEvent(
          "base.weekly",
          "2026-03-01T10:30:00.000Z",
          "2026-03-01T10:00:00.000Z",
        ),
      ],
      historyHealth: "ready",
      nowMilliseconds: springNow,
      fromMilliseconds: springNow - 7 * 24 * 60 * 60_000,
      toMilliseconds: springNow,
      requestedResolution: "raw",
      timeZone: "America/Los_Angeles",
    });

    expect(
      result.accounts[0]?.limits.find((limit) => limit.key === "base.weekly"),
    ).toEqual(expect.objectContaining({ resetAt: null, resetSource: null }));
  });

  it("preserves a historical projection boundary after a current scan error", () => {
    const historicalReset = resetAfter(300);
    const failed: QuotaSnapshot = {
      accountAlias: "claude-ops@example.com",
      platform: "Claude",
      status: "error",
      plan: null,
      limits: [],
      observedAt: new Date(nowMilliseconds).toISOString(),
      error: { code: "timeout", message: "Claude usage check timed out." },
    };
    const result = buildHistoryAnalytics({
      snapshots: [failed],
      series: [series("base.session", [70, 80, 90], historicalReset)],
      resetEvents: [resetEvent("base.session", historicalReset)],
      historyHealth: "degraded",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      timeZone: "America/Los_Angeles",
    });

    const session = result.accounts[0]?.limits.find(
      (limit) => limit.key === "base.session",
    );
    expect(session).toEqual(
      expect.objectContaining({
        resetAt: historicalReset,
        resetSource: "expected",
      }),
    );
    expect(session?.projection.status).toBe("exhausts_before_reset");
  });

  describe("a latest quota_unavailable snapshot (SEAT-MON-72, #74)", () => {
    const unavailable: QuotaSnapshot = {
      accountAlias: "claude-ops@example.com",
      platform: "Claude",
      status: "error",
      plan: null,
      limits: [],
      observedAt: new Date(nowMilliseconds).toISOString(),
      error: {
        code: "quota_unavailable",
        message: "Claude /usage did not supply quota windows.",
      },
    };
    const analyze = (
      snapshots: QuotaSnapshot[],
      history: HistoryLimitSeries[],
    ) =>
      buildHistoryAnalytics({
        snapshots,
        series: history,
        resetEvents: [],
        historyHealth: "ready",
        nowMilliseconds,
        fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
        toMilliseconds: nowMilliseconds,
        requestedResolution: "raw",
        timeZone: "America/Los_Angeles",
      });

    it("keeps earlier points as history but makes the current reading, headroom, projection and risk UNKNOWN", () => {
      const rising = series("base.session", [60, 75, 90], resetAfter(300));
      const analytics = analyze([unavailable], [rising]);
      const session = analytics.accounts[0]?.limits.find(
        (limit) => limit.key === "base.session",
      );
      expect(session?.points.map((candidate) => candidate.usedPercent)).toEqual(
        [60, 75, 90],
      );
      expect(session?.currentUsedPercent).toBeNull();
      expect(session?.headroomPercent).toBeNull();
      expect(session?.projection.status).toBe("insufficient_history");
      expect(session?.projection.projectedExhaustionAt).toBeNull();

      const forecast = buildCliForecast(analytics);
      const limit = forecast.accounts[0]?.limits.find(
        (candidate) => candidate.key === "base.session",
      );
      expect(forecast.accounts[0]?.status).toBe("error");
      expect(limit?.usedPercent).toBeNull();
      expect(limit?.projectionStatus).toBe("insufficient_history");
      expect(forecast.riskRanking).toEqual([]);
    });

    it("never turns earlier flat zero readings into a current 0% not_consuming", () => {
      const flatZero = series("base.session", [0, 0, 0, 0], resetAfter(300));
      const session = analyze([unavailable], [flatZero]).accounts[0]?.limits[0];
      expect(session?.currentUsedPercent).toBeNull();
      expect(session?.headroomPercent).toBeNull();
      expect(session?.projection.status).not.toBe("not_consuming");
    });

    it("has no limits to show when there is no history at all", () => {
      const analytics = analyze([unavailable], []);
      expect(analytics.accounts[0]?.limits).toEqual([]);
      expect(buildCliForecast(analytics).riskRanking).toEqual([]);
    });

    it("keeps a genuinely observed zero as 0% (control)", () => {
      const observedZero = quotaSuccessSchema.parse({
        accountAlias: "claude-ops@example.com",
        platform: "Claude",
        status: "ok",
        plan: "max",
        limits: [
          {
            key: "base.session",
            label: "Current Session",
            scope: "window",
            availability: "available",
            usedPercent: 0,
            windowDurationMinutes: 300,
            resetAt: resetAfter(300),
          },
        ],
        observedAt: new Date(nowMilliseconds).toISOString(),
      });
      const flatZero = series("base.session", [0, 0, 0, 0], resetAfter(300));
      const session = analyze([observedZero], [flatZero]).accounts[0]
        ?.limits[0];
      expect(session?.currentUsedPercent).toBe(0);
      expect(session?.headroomPercent).toBe(100);
    });
  });

  it("treats Fable as nested capacity without converting its percentage", () => {
    const snapshot = claudeSnapshot({
      sessionUsed: 20,
      weeklyUsed: 10,
      fableUsed: 60,
      sessionRemainingMinutes: 300,
      weeklyRemainingMinutes: 300,
    });
    const result = buildHistoryAnalytics({
      snapshots: [snapshot],
      series: [
        series("base.session", [10, 15, 20], resetAfter(300)),
        series("base.weekly", [8, 9, 10], resetAfter(300)),
        series("fable.weekly", [50, 55, 60], resetAfter(300)),
      ],
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      timeZone: "America/Los_Angeles",
    });

    expect(result.recommendations.fable).toEqual(
      expect.objectContaining({
        accountAlias: "claude-ops@example.com",
        action: "use",
        effectiveHeadroomPercent: 40,
        reason: "healthy_fable_capacity",
      }),
    );
    expect(
      result.accounts[0]?.limits.find((limit) => limit.key === "fable.weekly"),
    ).toEqual(
      expect.objectContaining({
        depth: 1,
        parentKey: "base.weekly",
        currentUsedPercent: 60,
        headroomPercent: 40,
        windowDurationMinutes: 10_080,
        resetAt: resetAfter(300),
        resetMarkers: [],
      }),
    );
  });

  it("recommends conserving Fable when its projection beats the shared reset", () => {
    const snapshot = claudeSnapshot({
      sessionUsed: 20,
      weeklyUsed: 10,
      fableUsed: 90,
      sessionRemainingMinutes: 300,
      weeklyRemainingMinutes: 300,
    });
    const result = buildHistoryAnalytics({
      snapshots: [snapshot],
      series: [
        series("base.session", [10, 15, 20]),
        series("base.weekly", [8, 9, 10]),
        series("fable.weekly", [70, 80, 90]),
      ],
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      timeZone: "America/Los_Angeles",
    });

    expect(result.recommendations.fable).toEqual(
      expect.objectContaining({
        action: "conserve",
        effectiveHeadroomPercent: 10,
        reason: "projected_before_reset",
      }),
    );
  });

  it("does not recommend an account with zero effective Fable headroom", () => {
    const exhausted = claudeSnapshot({
      alias: "claude-exhausted@example.com",
      fableUsed: 100,
      sessionRemainingMinutes: 10,
      weeklyRemainingMinutes: 10,
    });
    const limited = claudeSnapshot({
      alias: "claude-limited@example.com",
      fableUsed: 90,
      sessionRemainingMinutes: 300,
      weeklyRemainingMinutes: 300,
    });
    const result = buildHistoryAnalytics({
      snapshots: [exhausted, limited],
      series: [],
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      timeZone: "America/Los_Angeles",
    });

    expect(result.recommendations.fable).toEqual(
      expect.objectContaining({
        accountAlias: "claude-limited@example.com",
        action: "conserve",
        effectiveHeadroomPercent: 10,
        reason: "limited_headroom",
      }),
    );
  });

  it("withholds a Fable recommendation when every account is exhausted", () => {
    const result = buildHistoryAnalytics({
      snapshots: [claudeSnapshot({ fableUsed: 100 })],
      series: [],
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      timeZone: "America/Los_Angeles",
    });

    expect(result.recommendations.fable).toBeNull();
  });

  it("does not invent a Fable recommendation for unsupported capacity", () => {
    const current = claudeSnapshot();
    if (current.status !== "ok") {
      throw new TypeError("Expected a successful Claude fixture.");
    }
    const unsupported = quotaSuccessSchema.parse({
      ...current,
      limits: [
        ...current.limits.filter((limit) => !limit.key.startsWith("fable")),
        {
          key: "fable",
          label: "Fable",
          scope: "model",
          availability: "unsupported",
          usedPercent: null,
          windowDurationMinutes: null,
          resetAt: null,
        },
      ],
    });
    const result = buildHistoryAnalytics({
      snapshots: [unsupported],
      series: [],
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      timeZone: "America/Los_Angeles",
    });

    expect(result.recommendations.fable).toBeNull();
  });

  it("filters chart points by each limit's selected quota periods", () => {
    const snapshot = claudeSnapshot({
      sessionRemainingMinutes: 120,
      weeklyRemainingMinutes: 3_000,
    });
    const resetAt = resetAfter(3_000);
    const historicalSeries = [
      {
        ...series("base.session", [], resetAfter(120)),
        points: [
          point(minutesBeforeNow(360), 5, resetAfter(120)),
          point(minutesBeforeNow(300), 10, resetAfter(120)),
          point(minutesBeforeNow(60), 15, resetAfter(120)),
        ],
      },
      {
        ...series("base.weekly", [], resetAt),
        points: [
          point(minutesBeforeNow(8 * 24 * 60), 5, resetAt),
          point(minutesBeforeNow(6 * 24 * 60), 10, resetAt),
          point(minutesBeforeNow(60), 15, resetAt),
        ],
      },
    ];
    const result = buildHistoryAnalytics({
      snapshots: [snapshot],
      series: historicalSeries,
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 10 * 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      periodMultiplier: 1,
      timeZone: "America/Los_Angeles",
    });

    const limits = result.accounts[0]?.limits;
    expect(result.periodMultiplier).toBe(1);
    expect(
      limits?.find((limit) => limit.key === "base.session")?.points,
    ).toHaveLength(2);
    expect(
      limits?.find((limit) => limit.key === "base.weekly")?.points,
    ).toHaveLength(2);

    const halfPeriodResult = buildHistoryAnalytics({
      snapshots: [snapshot],
      series: historicalSeries,
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 10 * 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      periodMultiplier: 0.5,
      timeZone: "America/Los_Angeles",
    });
    expect(halfPeriodResult.periodMultiplier).toBe(0.5);
    expect(
      halfPeriodResult.accounts[0]?.limits.find(
        (limit) => limit.key === "base.session",
      )?.points,
    ).toHaveLength(1);
    expect(
      halfPeriodResult.accounts[0]?.limits.find(
        (limit) => limit.key === "base.weekly",
      )?.points,
    ).toHaveLength(1);
  });

  it("sorts accounts by their latest observed usage increase", () => {
    const older = claudeSnapshot({ alias: "claude-older@example.com" });
    const recent = claudeSnapshot({ alias: "claude-recent@example.com" });
    const resetAt = resetAfter(300);
    const result = buildHistoryAnalytics({
      snapshots: [older, recent],
      series: [
        {
          ...series("base.session", [], resetAt),
          accountAlias: "claude-older@example.com",
          points: [
            point(minutesBeforeNow(180), 0, resetAt),
            point(minutesBeforeNow(120), 5, resetAt),
            point(minutesBeforeNow(60), 5, resetAt),
          ],
        },
        {
          ...series("base.session", [], resetAt),
          accountAlias: "claude-recent@example.com",
          points: [
            point(minutesBeforeNow(180), 0, resetAt),
            point(minutesBeforeNow(30), 10, resetAt),
            point(minutesBeforeNow(0), 10, resetAt),
          ],
        },
      ],
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      lastScanAt: new Date(nowMilliseconds).toISOString(),
      scanIntervalSeconds: 60,
      timeZone: "America/Los_Angeles",
    });

    expect(result.accounts.map((account) => account.accountAlias)).toEqual([
      "claude-recent@example.com",
      "claude-older@example.com",
    ]);
    expect(result.accounts.map((account) => account.lastActivityAt)).toEqual([
      minutesBeforeNow(30),
      minutesBeforeNow(120),
    ]);
    expect(result.lastScanAt).toBe(new Date(nowMilliseconds).toISOString());
    expect(result.scanIntervalSeconds).toBe(60);
  });

  it("builds account weekly quota overlays and total vendor burn series", () => {
    const claudeOne = claudeSnapshot({ alias: "claude-one@example.com" });
    const claudeTwo = claudeSnapshot({ alias: "claude-two@example.com" });
    const codex = codexSnapshot("codex-one@example.com");
    const result = buildHistoryAnalytics({
      snapshots: [claudeOne, claudeTwo, codex],
      series: [
        accountThroughputSeries(
          "claude-one@example.com",
          "Claude",
          "base.session",
          [0, 40, 80],
        ),
        accountThroughputSeries(
          "claude-one@example.com",
          "Claude",
          "fable.weekly",
          [0, 30, 60],
        ),
        accountThroughputSeries(
          "claude-one@example.com",
          "Claude",
          "base.weekly",
          [0, 10, 15],
        ),
        accountThroughputSeries(
          "claude-two@example.com",
          "Claude",
          "base.weekly",
          [0, 20, 30],
        ),
        accountThroughputSeries(
          "codex-one@example.com",
          "Codex",
          "codex.primary",
          [10, 15, 20],
        ),
      ],
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      periodMultiplier: 1,
      scanIntervalSeconds: 60,
      timeZone: "America/Los_Angeles",
    });

    expect(result.fleetThroughput.sessions).toEqual([
      expect.objectContaining({
        accountAlias: "claude-one@example.com",
        platform: "Claude",
        limitKey: "base.weekly",
      }),
      expect.objectContaining({
        accountAlias: "claude-two@example.com",
        platform: "Claude",
        limitKey: "base.weekly",
      }),
      expect.objectContaining({
        accountAlias: "codex-one@example.com",
        platform: "Codex",
        limitKey: "codex.primary",
      }),
    ]);
    expect(result.fleetThroughput.from).toBe(minutesBeforeNow(315));
    expect(
      result.fleetThroughput.sessions[0]?.points.map(
        (point) => point.usedPercent,
      ),
    ).toContain(15);
    expect(
      result.fleetThroughput.vendors
        .find((vendor) => vendor.platform === "Claude")
        ?.points.at(-1),
    ).toEqual(
      expect.objectContaining({
        ratePercentPerHour: 105,
        accountCount: 2,
      }),
    );
    expect(
      result.fleetThroughput.vendors
        .find((vendor) => vendor.platform === "Codex")
        ?.points.at(-1),
    ).toEqual(
      expect.objectContaining({
        ratePercentPerHour: 20,
        accountCount: 1,
      }),
    );
    expect(result.fleetThroughput.smoothingWindowMinutes).toBe(60);
  });

  it("carries each account's latest burn rate forward between its readings, up to 30 minutes", () => {
    // Two accounts refreshing every 15 minutes, offset by 5: each 1-min bucket holds a fresh reading of only one of them.
    const series = (
      alias: string,
      minutesAgo: readonly number[],
      values: readonly number[],
    ): HistoryLimitSeries => ({
      accountAlias: alias,
      platform: "Claude",
      plan: "max",
      limit: {
        key: "base.weekly",
        label: "base.weekly",
        scope: "window",
        availability: "available",
      },
      points: minutesAgo.map((minutes, index) =>
        point(minutesBeforeNow(minutes), values[index] ?? 0, null),
      ),
    });
    const build = (extra: HistoryLimitSeries[]) =>
      buildHistoryAnalytics({
        snapshots: [
          claudeSnapshot({ alias: "a@example.com" }),
          claudeSnapshot({ alias: "b@example.com" }),
        ],
        series: [
          series("a@example.com", [30, 15, 0], [0, 10, 20]),
          series("b@example.com", [35, 20, 5], [0, 5, 10]),
          ...extra,
        ],
        historyHealth: "ready",
        nowMilliseconds,
        fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
        toMilliseconds: nowMilliseconds,
        requestedResolution: "raw",
        periodMultiplier: 1,
        scanIntervalSeconds: 60,
        timeZone: "America/Los_Angeles",
      });
    const latest = (result: ReturnType<typeof build>) =>
      result.fleetThroughput.vendors
        .find((vendor) => vendor.platform === "Claude")
        ?.points.at(-1);
    // Before the fix the last bucket held only a@ (one account); now b@'s reading 5 minutes ago still counts.
    expect(latest(build([]))).toEqual(
      expect.objectContaining({ accountCount: 2 }),
    );
    // An account silent for longer than 30 minutes drops out of the total.
    const stale = build([series("c@example.com", [75, 60, 45], [0, 10, 20])]);
    expect(latest(stale)).toEqual(expect.objectContaining({ accountCount: 2 }));
  });

  it("keeps small provider regressions in the total burn calculation", () => {
    const active = claudeSnapshot({ alias: "claude-active@example.com" });
    const idle = claudeSnapshot({ alias: "claude-idle@example.com" });
    const result = buildHistoryAnalytics({
      snapshots: [active, idle],
      series: [
        accountThroughputSeries(
          "claude-active@example.com",
          "Claude",
          "base.weekly",
          [56, 60, 59, 64],
        ),
        accountThroughputSeries(
          "claude-idle@example.com",
          "Claude",
          "base.weekly",
          [0, 0, 0, 0],
        ),
      ],
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      periodMultiplier: 1,
      scanIntervalSeconds: 60,
      timeZone: "America/Los_Angeles",
    });
    const rates = result.fleetThroughput.vendors.find(
      (vendor) => vendor.platform === "Claude",
    )?.points;

    expect(rates?.map((point) => point.ratePercentPerHour)).toEqual([
      16, 12, 10.667,
    ]);
    expect(rates?.map((point) => point.accountCount)).toEqual([2, 2, 2]);
  });

  it("does not calculate a fleet rate across a weekly reset", () => {
    const snapshot = claudeSnapshot({ alias: "claude-reset@example.com" });
    const result = buildHistoryAnalytics({
      snapshots: [snapshot],
      series: [
        accountThroughputSeries(
          "claude-reset@example.com",
          "Claude",
          "base.weekly",
          [80, 90, 5, 10],
        ),
      ],
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      periodMultiplier: 1,
      scanIntervalSeconds: 60,
      timeZone: "America/Los_Angeles",
    });
    const rates = result.fleetThroughput.vendors.find(
      (vendor) => vendor.platform === "Claude",
    )?.points;

    expect(rates?.map((point) => point.ratePercentPerHour)).toEqual([40, 30]);
  });

  it("honors a provider reset when the usage drop is small", () => {
    const snapshot = claudeSnapshot({ alias: "claude-low-reset@example.com" });
    const resetSeries = accountThroughputSeries(
      "claude-low-reset@example.com",
      "Claude",
      "base.weekly",
      [3, 4, 1, 2],
    );
    const previousReset = minutesBeforeNow(20);
    const nextReset = resetAfter(300);
    resetSeries.points = resetSeries.points.map((historyPoint, index) => ({
      ...historyPoint,
      resetAt: index < 2 ? previousReset : nextReset,
    }));
    const result = buildHistoryAnalytics({
      snapshots: [snapshot],
      series: [resetSeries],
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      periodMultiplier: 1,
      scanIntervalSeconds: 60,
      timeZone: "America/Los_Angeles",
    });
    const rates = result.fleetThroughput.vendors.find(
      (vendor) => vendor.platform === "Claude",
    )?.points;

    expect(rates?.map((point) => point.ratePercentPerHour)).toEqual([4, 4]);
  });

  it.each([
    [1, 60],
    [7, 6 * 60],
    [30, 24 * 60],
    [365, 7 * 24 * 60],
  ])(
    "uses scale-aware smoothing for a %d-day fleet range",
    (days, expectedSmoothingMinutes) => {
      const snapshot = claudeSnapshot({ alias: "claude-scale@example.com" });
      const result = buildHistoryAnalytics({
        snapshots: [snapshot],
        series: [
          accountThroughputSeries(
            "claude-scale@example.com",
            "Claude",
            "base.weekly",
            [0, 5, 10],
          ),
        ],
        historyHealth: "ready",
        nowMilliseconds,
        fromMilliseconds: nowMilliseconds - days * 86_400_000,
        toMilliseconds: nowMilliseconds,
        requestedResolution: "auto",
        scanIntervalSeconds: 60,
        timeZone: "America/Los_Angeles",
      });

      expect(result.fleetThroughput.from).toBe(
        new Date(nowMilliseconds - days * 86_400_000).toISOString(),
      );
      expect(result.fleetThroughput.smoothingWindowMinutes).toBe(
        expectedSmoothingMinutes,
      );
    },
  );

  it("can hide Spark without changing the raw Codex snapshot", () => {
    const snapshot = codexSnapshotWithSpark();
    const result = buildHistoryAnalytics({
      snapshots: [snapshot],
      series: [],
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      showSpark: false,
      timeZone: "America/Los_Angeles",
    });

    expect(result.accounts[0]?.limits.map((limit) => limit.key)).toEqual([
      "codex.primary",
    ]);
    expect(snapshot.status === "ok" ? snapshot.limits : []).toHaveLength(2);
    expect(result.fleetThroughput.sessions).toEqual([
      expect.objectContaining({ limitKey: "codex.primary" }),
    ]);
  });

  it("suppresses rolling resets but preserves boundaries and adjustments", () => {
    const start = Date.parse("2026-09-02T18:00:00.000Z");
    const rolling = [0, 60, 120].map((minutes) =>
      point(
        new Date(start + minutes * 60_000).toISOString(),
        0,
        new Date(start + (minutes + 300) * 60_000).toISOString(),
      ),
    );
    expect(providerResetMarkers(rolling)).toEqual([]);

    const boundary = providerResetMarkers([
      point("2026-09-02T18:59:00.000Z", 80, "2026-09-02T19:00:00.000Z"),
      point("2026-09-02T19:01:00.000Z", 0, "2026-09-09T19:00:00.000Z"),
    ]);
    expect(boundary).toEqual([
      { at: "2026-09-02T19:00:00.000Z", kind: "provider" },
    ]);

    const adjustment = providerResetMarkers([
      point("2026-09-02T18:00:00.000Z", 10, "2026-09-02T23:00:00.000Z"),
      point("2026-09-02T19:00:00.000Z", 10, "2026-09-03T01:00:00.000Z"),
    ]);
    expect(adjustment).toEqual([
      { at: "2026-09-02T19:00:00.000Z", kind: "adjustment" },
    ]);
  });
});

describe("an unknown latest Claude session (PR 80, #82)", () => {
  const historicalReset = resetAfter(300);
  const withSession = (
    snapshot: QuotaSnapshot,
    session: { usedPercent: number | null },
  ): QuotaSnapshot => {
    if (snapshot.status !== "ok") {
      throw new TypeError("Expected a successful quota fixture.");
    }
    return quotaSuccessSchema.parse({
      ...snapshot,
      limits: snapshot.limits.map((limit) =>
        limit.key === "base.session"
          ? {
              ...limit,
              usedPercent: session.usedPercent,
              resetAt: session.usedPercent === null ? null : limit.resetAt,
            }
          : limit,
      ),
    });
  };
  const analyze = (snapshot: QuotaSnapshot) =>
    buildHistoryAnalytics({
      snapshots: [snapshot],
      series: [
        series("base.session", [60, 75, 90], historicalReset),
        series("base.weekly", [30, 40, 50], resetAfter(6_700)),
      ],
      resetEvents: [resetEvent("base.session", historicalReset)],
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      timeZone: "America/Los_Angeles",
    });
  const limitOf = (
    analytics: ReturnType<typeof analyze>,
    key: string,
  ): (typeof analytics.accounts)[number]["limits"][number] | undefined =>
    analytics.accounts[0]?.limits.find((limit) => limit.key === key);

  it("leaves the session reading, headroom, forecast and reset UNKNOWN while chart history and the weekly forecast stay", () => {
    const analytics = analyze(
      withSession(claudeSnapshot(), { usedPercent: null }),
    );
    const session = limitOf(analytics, "base.session");
    const weekly = limitOf(analytics, "base.weekly");

    expect(session?.points.map((candidate) => candidate.usedPercent)).toEqual([
      60, 75, 90,
    ]);
    expect(session?.currentUsedPercent).toBeNull();
    expect(session?.headroomPercent).toBeNull();
    expect(session?.projection.status).toBe("insufficient_history");
    expect(session?.projection.ratePercentPerHour).toBeNull();
    expect(session?.projection.projectedExhaustionAt).toBeNull();
    expect(session?.resetAt).toBeNull();
    expect(session?.resetSource).toBeNull();
    expect(session?.minutesUntilReset).toBeNull();

    expect(weekly?.currentUsedPercent).toBe(89);
    expect(weekly?.projection.status).not.toBe("insufficient_history");
    expect(weekly?.resetAt).not.toBeNull();
  });

  it("gives a known session the normal forecast and reset from the same history (positive control)", () => {
    const analytics = analyze(
      withSession(claudeSnapshot(), { usedPercent: 90 }),
    );
    const session = limitOf(analytics, "base.session");

    expect(session?.currentUsedPercent).toBe(90);
    expect(session?.headroomPercent).toBe(10);
    expect(session?.projection.status).toBe("exhausts_before_reset");
    expect(session?.projection.projectedExhaustionAt).not.toBeNull();
    expect(session?.resetAt).not.toBeNull();
  });

  it("treats an actually observed zero session as a valid current reading, not unknown", () => {
    const analytics = analyze(
      withSession(claudeSnapshot(), { usedPercent: 0 }),
    );
    const session = limitOf(analytics, "base.session");

    expect(session?.currentUsedPercent).toBe(0);
    expect(session?.headroomPercent).toBe(100);
    expect(session?.resetAt).not.toBeNull();
  });

  it("does not turn an unknown session into a CLI forecast risk or exhaustion estimate", () => {
    const forecast = buildCliForecast(
      analyze(withSession(claudeSnapshot(), { usedPercent: null })),
    );
    const limit = forecast.accounts[0]?.limits.find(
      (candidate) => candidate.key === "base.session",
    );

    expect(limit?.usedPercent).toBeNull();
    expect(limit?.projectionStatus).toBe("insufficient_history");
    expect(
      forecast.riskRanking.some((entry) =>
        JSON.stringify(entry).includes("base.session"),
      ),
    ).toBe(false);
  });
});

describe("a latest unauthorized snapshot (#84)", () => {
  const historicalReset = resetAfter(300);
  const unauthorized: QuotaSnapshot = {
    accountAlias: "claude-ops@example.com",
    platform: "Claude",
    status: "error",
    plan: null,
    limits: [],
    observedAt: new Date(nowMilliseconds).toISOString(),
    error: { code: "unauthorized", message: "Claude is not logged in." },
  };
  const analyze = (snapshot: QuotaSnapshot) =>
    buildHistoryAnalytics({
      snapshots: [snapshot],
      series: [
        series("base.session", [60, 75, 90], historicalReset),
        series("base.weekly", [30, 40, 50], resetAfter(6_700)),
      ],
      resetEvents: [resetEvent("base.session", historicalReset)],
      historyHealth: "ready",
      nowMilliseconds,
      fromMilliseconds: nowMilliseconds - 24 * 60 * 60_000,
      toMilliseconds: nowMilliseconds,
      requestedResolution: "raw",
      timeZone: "America/Los_Angeles",
    });
  const limitOf = (
    analytics: ReturnType<typeof analyze>,
    key: string,
  ): (typeof analytics.accounts)[number]["limits"][number] | undefined =>
    analytics.accounts[0]?.limits.find((limit) => limit.key === key);

  it("keeps the chart points and the error but leaves every current reading, projection and reset UNKNOWN", () => {
    const analytics = analyze(unauthorized);
    expect(analytics.accounts[0]?.status).toBe("error");
    expect(analytics.accounts[0]?.error?.code).toBe("unauthorized");
    for (const key of ["base.session", "base.weekly"]) {
      const limit = limitOf(analytics, key);
      expect(limit?.points.length).toBeGreaterThan(0);
      expect(limit?.currentUsedPercent).toBeNull();
      expect(limit?.headroomPercent).toBeNull();
      expect(limit?.projection.status).toBe("insufficient_history");
      expect(limit?.projection.ratePercentPerHour).toBeNull();
      expect(limit?.projection.projectedExhaustionAt).toBeNull();
      expect(limit?.resetAt).toBeNull();
      expect(limit?.resetSource).toBeNull();
      expect(limit?.minutesUntilReset).toBeNull();
    }
  });

  it("gives the CLI forecast no rate, exhaustion or risk entry for the account", () => {
    const forecast = buildCliForecast(analyze(unauthorized));
    for (const limit of forecast.accounts[0]?.limits ?? []) {
      expect(limit.usedPercent).toBeNull();
      expect(limit.ratePercentPerHour).toBeNull();
      expect(limit.projectedExhaustionAt).toBeNull();
      expect(limit.projectionStatus).toBe("insufficient_history");
    }
    expect(forecast.accounts[0]?.limits.length).toBeGreaterThan(0);
    expect(forecast.riskRanking).toEqual([]);
  });

  it("leaves an ok latest snapshot with the same history unchanged (positive control)", () => {
    const analytics = analyze(claudeSnapshot({ sessionUsed: 90 }));
    const session = limitOf(analytics, "base.session");
    expect(session?.currentUsedPercent).not.toBeNull();
    expect(session?.projection.status).toBe("exhausts_before_reset");
    expect(session?.resetAt).not.toBeNull();
    expect(
      buildCliForecast(analytics).riskRanking.some((entry) =>
        JSON.stringify(entry).includes("base.session"),
      ),
    ).toBe(true);
  });

  it("keeps a genuinely observed zero as 0% when the latest snapshot is ok (control)", () => {
    const session = limitOf(
      analyze(claudeSnapshot({ sessionUsed: 0 })),
      "base.session",
    );
    expect(session?.currentUsedPercent).toBe(0);
    expect(session?.headroomPercent).toBe(100);
  });

  it("still preserves the historical projection boundary after a non-authentication scan error (control)", () => {
    const timeout: QuotaSnapshot = {
      ...unauthorized,
      error: { code: "timeout", message: "Claude usage check timed out." },
    };
    const session = limitOf(analyze(timeout), "base.session");
    expect(session?.resetAt).toBe(historicalReset);
    expect(session?.projection.status).toBe("exhausts_before_reset");
  });
});

describe("a reset in the past is relief only once usage was seen to drop (seat-monitor #88)", () => {
  // 2026-11-01 01:10 PDT is 08:10Z; the clocks fall back at 02:00 PDT, so 01:30 occurs twice (PDT 08:30Z and PST 09:30Z).
  const rising = (resetAt: string, endAt: string): HistorySeriesPoint[] => {
    const end = Date.parse(endAt);
    return [
      point(new Date(end - 60 * 60_000).toISOString(), 70, resetAt),
      point(new Date(end - 30 * 60_000).toISOString(), 79, resetAt),
      point(endAt, 88, resetAt),
    ];
  };

  it("reports a past reset with no observed drop as unconfirmed and projects exhaustion as if no reset happened", () => {
    const resetAt = "2026-11-01T08:10:00.000Z";
    const unconfirmed = projectExhaustion(
      rising(resetAt, "2026-11-01T08:19:21.000Z"),
      resetAt,
    );
    const noReset = projectExhaustion(
      rising(resetAt, "2026-11-01T08:19:21.000Z"),
      null,
    );

    expect(unconfirmed.status).toBe("reset_unconfirmed");
    expect(unconfirmed.status).not.toBe("reset_before_exhaustion");
    expect(unconfirmed.projectedExhaustionAt).not.toBeNull();
    expect(unconfirmed.projectedExhaustionAt).toBe(
      noReset.projectedExhaustionAt,
    );
    expect(noReset.status).toBe("exhaustion_projected");
  });

  it("treats a past reset followed by an observed usage drop as confirmed", () => {
    const resetAt = "2026-11-01T08:10:00.000Z";
    const result = projectExhaustion(
      [
        point("2026-11-01T08:00:00.000Z", 90, resetAt),
        point("2026-11-01T08:15:00.000Z", 5, resetAt),
        point("2026-11-01T08:30:00.000Z", 10, resetAt),
        point("2026-11-01T08:45:00.000Z", 15, resetAt),
      ],
      resetAt,
    );

    expect(result.status).toBe("exhaustion_projected");
    expect(result.sampleCount).toBe(3);
  });

  it("does not read a later epoch created by changed or null reset metadata as a usage drop", () => {
    // The 08:00 sample carries no resetAt, so epoch filtering drops it and the epoch starts after the reset with usage only rising: no drop was observed.
    const resetAt = "2026-11-01T08:10:00.000Z";
    const noDrop = projectExhaustion(
      [
        point("2026-11-01T08:00:00.000Z", 70, null),
        point("2026-11-01T08:15:00.000Z", 80, resetAt),
        point("2026-11-01T08:30:00.000Z", 85, resetAt),
        point("2026-11-01T08:45:00.000Z", 90, resetAt),
      ],
      resetAt,
    );
    // Beside it: the same shape with an actual drop after the reset is confirmed.
    const actualDrop = projectExhaustion(
      [
        point("2026-11-01T08:00:00.000Z", 90, null),
        point("2026-11-01T08:15:00.000Z", 5, resetAt),
        point("2026-11-01T08:30:00.000Z", 10, resetAt),
        point("2026-11-01T08:45:00.000Z", 15, resetAt),
      ],
      resetAt,
    );

    expect(noDrop.status).toBe("reset_unconfirmed");
    expect(actualDrop.status).toBe("exhaustion_projected");
  });

  it("does not count a drop that happened before the reset as confirmation", () => {
    const resetAt = "2026-11-01T08:10:00.000Z";
    const result = projectExhaustion(
      [
        point("2026-11-01T07:00:00.000Z", 90, resetAt),
        point("2026-11-01T07:20:00.000Z", 5, resetAt),
        point("2026-11-01T07:50:00.000Z", 20, resetAt),
        point("2026-11-01T08:20:00.000Z", 35, resetAt),
      ],
      resetAt,
    );

    expect(result.status).toBe("reset_unconfirmed");
  });

  it("keeps a future reset as relief or a warning exactly as before", () => {
    const resetAt = "2026-11-01T13:10:00.000Z";
    const farReset = projectExhaustion(
      rising(resetAt, "2026-11-01T08:19:21.000Z"),
      resetAt,
    );
    const nearReset = projectExhaustion(
      rising(resetAt, "2026-11-01T08:19:21.000Z"),
      "2026-11-01T08:50:00.000Z",
    );

    expect(farReset.status).toBe("exhausts_before_reset");
    expect(nearReset.status).toBe("reset_before_exhaustion");
  });

  it("compares instants across the DST fallback, not wall-clock strings", () => {
    // Observed 01:05 PST (09:05Z) is a LATER instant than the reset at 01:10 PDT (08:10Z), though its wall-clock time reads earlier.
    const pastByInstant = projectExhaustion(
      rising("2026-11-01T08:10:00.000Z", "2026-11-01T09:05:00.000Z"),
      "2026-11-01T08:10:00.000Z",
    );
    // Observed 01:19 PDT (08:19Z) is an EARLIER instant than a reset at 01:10 PST (09:10Z), though its wall-clock time reads later.
    const futureByInstant = projectExhaustion(
      rising("2026-11-01T09:10:00.000Z", "2026-11-01T08:19:21.000Z"),
      "2026-11-01T09:10:00.000Z",
    );

    expect(pastByInstant.status).toBe("reset_unconfirmed");
    expect(futureByInstant.status).toBe("exhausts_before_reset");
    expect(futureByInstant.status).not.toBe("reset_unconfirmed");
  });
});
