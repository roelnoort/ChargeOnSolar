import { covers, pointAt } from "./day-points.ts";
import { type RealChartBucket, realChartAreas } from "./real-chart.ts";

/** A Shadow start or stop, or a Manual override, as the details line names it. */
export interface DetailsLabel {
  at: number;
  text: string;
}

export const oneDecimal = new Intl.NumberFormat("en-GB", {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const kw = (watts: number) => `${oneDecimal.format(watts / 1000)} kW`;

function describeBucket(bucket: RealChartBucket | undefined, empty: string) {
  switch (bucket?.kind) {
    case "solar-fetched":
      return realChartAreas.map(
        ({ key, label }) => `${label} ${kw(bucket[key])}`
      );
    case "solar-not-fetched":
      return [
        `Car ${kw(bucket.carW)}`,
        `From grid ${kw(bucket.fromGridW)}`,
        `To grid ${kw(bucket.toGridW)}`,
      ];
    default:
      return [empty];
  }
}

function labelsIn(
  bucket: RealChartBucket | undefined,
  labels: DetailsLabel[]
): string[] {
  return bucket
    ? labels.filter(({ at }) => covers(bucket, at)).map(({ text }) => text)
    : [];
}

const joined = (parts: string[]) => parts.join(" · ");
const longest = (lines: string[]) =>
  lines.reduce((widest, line) => (line.length > widest.length ? line : widest));

/** What the details line says about the moment `at`, after its clock time. */
export function chartDetails(
  buckets: RealChartBucket[],
  labels: DetailsLabel[],
  at: number,
  empty: string
): string {
  const hovered = pointAt(buckets, at);
  return joined([
    ...labelsIn(hovered, labels),
    ...describeBucket(hovered, empty),
  ]);
}

/**
 * The longest line `chartDetails` can give for the day: the most label text
 * one bucket holds, then the longest values. No value is above the top of the
 * kW scale, and every digit is as wide as the next.
 */
export function widestChartDetails(
  buckets: RealChartBucket[],
  labels: DetailsLabel[],
  scaleW: number,
  empty: string
): string {
  const atTheTop = { start: "", end: "" };
  const values = longest([
    joined(
      describeBucket(
        {
          kind: "solar-fetched",
          ...atTheTop,
          houseFromSolarW: scaleW,
          houseFromGridW: scaleW,
          carFromSolarW: scaleW,
          carFromGridW: scaleW,
          toGridW: scaleW,
        },
        empty
      )
    ),
    joined(
      describeBucket(
        {
          kind: "solar-not-fetched",
          ...atTheTop,
          carW: scaleW,
          fromGridW: scaleW,
          toGridW: scaleW,
        },
        empty
      )
    ),
    empty,
  ]);
  const labelText = longest([
    "",
    ...buckets.map((bucket) => joined(labelsIn(bucket, labels))),
  ]);
  return joined(labelText === "" ? [values] : [labelText, values]);
}
