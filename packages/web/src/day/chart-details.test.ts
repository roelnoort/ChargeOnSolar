import { describe, expect, it } from "vitest";
import { chartDetails, widestChartDetails } from "./chart-details.ts";
import type { RealChartBucket } from "./real-chart.ts";

const tenOClock: RealChartBucket = {
  kind: "solar-fetched",
  start: "2026-06-01T08:00:00.000Z",
  end: "2026-06-01T08:05:00.000Z",
  houseFromSolarW: 1500,
  houseFromGridW: 0,
  carFromSolarW: 1500,
  carFromGridW: 250,
  toGridW: 1000,
};

describe("the details line under a Day chart", () => {
  it("gives the five values of the hovered bucket", () => {
    expect(
      chartDetails([tenOClock], [], Date.parse("2026-06-01T08:02:00Z"), "-")
    ).toBe(
      "House from solar 1.5 kW · House from grid 0.0 kW · Car from solar 1.5 kW · Car from grid 0.3 kW · To grid 1.0 kW"
    );
  });

  it("names a Shadow start or Manual override in the hovered bucket before the values", () => {
    expect(
      chartDetails(
        [tenOClock],
        [
          { at: Date.parse("2026-06-01T08:01:00Z"), text: "▲ 8 A" },
          { at: Date.parse("2026-06-01T08:05:00Z"), text: "▼ 8 A" },
        ],
        Date.parse("2026-06-01T08:04:00Z"),
        "-"
      )
    ).toMatch(/^▲ 8 A · House from solar 1\.5 kW · /);
  });

  it("says the chart has nothing where no bucket is hovered", () => {
    expect(
      chartDetails(
        [tenOClock],
        [],
        Date.parse("2026-06-01T09:00:00Z"),
        "No Shadow decision"
      )
    ).toBe("No Shadow decision");
  });
});

describe("the space kept under a Day chart for its details line", () => {
  it("fits the five values at the top of the kW scale", () => {
    expect(widestChartDetails([tenOClock], [], 12_000, "No Readings")).toBe(
      "House from solar 12.0 kW · House from grid 12.0 kW · Car from solar 12.0 kW · Car from grid 12.0 kW · To grid 12.0 kW"
    );
  });

  it("fits the most label text any one bucket holds", () => {
    const nextBucket = {
      ...tenOClock,
      start: "2026-06-01T08:05:00.000Z",
      end: "2026-06-01T08:10:00.000Z",
    };
    expect(
      widestChartDetails(
        [tenOClock, nextBucket],
        [
          { at: Date.parse("2026-06-01T08:01:00Z"), text: "⚑ Pause · Alex" },
          { at: Date.parse("2026-06-01T08:03:00Z"), text: "▼ 8 A" },
          { at: Date.parse("2026-06-01T08:06:00Z"), text: "▲ 16 A" },
        ],
        3000,
        "No Readings"
      )
    ).toMatch(/^⚑ Pause · Alex · ▼ 8 A · House from solar 3\.0 kW · /);
  });

  it("is never shorter than the line at any moment of the day", () => {
    const buckets: RealChartBucket[] = [
      { ...tenOClock, houseFromSolarW: 9400 },
      {
        kind: "solar-not-fetched",
        start: "2026-06-01T08:05:00.000Z",
        end: "2026-06-01T08:10:00.000Z",
        carW: 11_000,
        fromGridW: 11_000,
        toGridW: 0,
      },
      {
        kind: "no-readings",
        start: "2026-06-01T08:10:00.000Z",
        end: "2026-06-01T08:15:00.000Z",
      },
    ];
    const labels = [
      { at: Date.parse("2026-06-01T08:11:00Z"), text: "⚑ Resume · Alexandra" },
      { at: Date.parse("2026-06-01T08:12:00Z"), text: "▲ 16 A" },
    ];
    const empty =
      "No Shadow decision, a much longer text than any of the values would be";
    const widest = widestChartDetails(buckets, labels, 12_000, empty);
    for (let minute = 0; minute < 15; minute++) {
      const at = Date.parse("2026-06-01T08:00:00Z") + minute * 60_000;
      expect(
        chartDetails(buckets, labels, at, empty).length
      ).toBeLessThanOrEqual(widest.length);
    }
  });
});
