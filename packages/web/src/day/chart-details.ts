import { covers, pointAt } from "./day-points.ts";
import { oneDecimal } from "./one-decimal.ts";
import { type RealChartBucket, realChartAreas } from "./real-chart.ts";

/** A Shadow start or stop, or a Manual override, as the details line names it. */
export interface DetailsLabel {
  at: number;
  text: string;
}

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

const noTimes = { start: "", end: "" };

/** A bucket of each kind `describeBucket` gives values for, all at `scaleW`. */
function bucketsAtTheTop(scaleW: number): RealChartBucket[] {
  return [
    {
      kind: "solar-fetched",
      ...noTimes,
      houseFromSolarW: scaleW,
      houseFromGridW: scaleW,
      carFromSolarW: scaleW,
      carFromGridW: scaleW,
      toGridW: scaleW,
    },
    {
      kind: "solar-not-fetched",
      ...noTimes,
      carW: scaleW,
      fromGridW: scaleW,
      toGridW: scaleW,
    },
  ];
}

/**
 * The lines the details line is kept room for, stacked out of sight: each
 * bucket's labels with each kind of values, every value at the top of the kW
 * scale. A hovered line has the same words as one of them, none wider, so it
 * never wraps onto more lines than the tallest.
 */
export function detailsRoom(
  buckets: RealChartBucket[],
  labels: DetailsLabel[],
  scaleW: number,
  empty: string
): string[] {
  const labelSets = [[], ...buckets.map((bucket) => labelsIn(bucket, labels))];
  const valueSets = [...bucketsAtTheTop(scaleW), undefined].map((bucket) =>
    describeBucket(bucket, empty)
  );
  return [
    ...new Set(
      labelSets.flatMap((labelSet) =>
        valueSets.map((values) => joined([...labelSet, ...values]))
      )
    ),
  ];
}
