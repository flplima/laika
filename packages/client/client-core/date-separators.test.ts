import { test } from "node:test";
import assert from "node:assert/strict";

import { dateSeparatorLabel, dateSeparators, dayName } from "./date-separators";

/** Local time, so the test holds in any time zone. */
const at = (y: number, m: number, d: number, h = 0, min = 0): number =>
  new Date(y, m - 1, d, h, min).getTime();

const NOW = at(2026, 12, 30, 15, 0);

test("dayName says Today and Yesterday by calendar day, not by 24 hours", () => {
  assert.equal(dayName(at(2026, 12, 30, 0, 1), NOW), "Today");
  assert.equal(dayName(at(2026, 12, 29, 23, 59), NOW), "Yesterday");
  assert.equal(dayName(at(2026, 12, 29, 0, 0), NOW), "Yesterday");
});

test("dayName names the weekday for the rest of the last week", () => {
  assert.equal(dayName(at(2026, 12, 28), NOW), "Monday");
  assert.equal(dayName(at(2026, 12, 24), NOW), "Thursday");
});

test("dayName gives the date after a week, with the year when it differs", () => {
  assert.equal(dayName(at(2026, 12, 23), NOW), "Dec 23");
  assert.equal(dayName(at(2026, 3, 5), NOW), "Mar 5");
  assert.equal(dayName(at(2025, 12, 31), NOW), "Dec 31, 2025");
});

test("dayName gives the date for a time after today", () => {
  assert.equal(dayName(at(2026, 12, 31), NOW), "Dec 31");
});

test("dateSeparatorLabel adds the time of the entry", () => {
  assert.equal(
    dateSeparatorLabel(at(2026, 12, 29, 8, 49), NOW),
    "Yesterday 08:49",
  );
  assert.equal(dateSeparatorLabel(at(2026, 12, 30, 8, 0), NOW), "Today 08:00");
});

test("dateSeparators puts one before the first entry of each day", () => {
  const result = dateSeparators(
    [
      at(2026, 12, 29, 8, 49),
      at(2026, 12, 29, 9, 10),
      at(2026, 12, 30, 8, 0),
      at(2026, 12, 30, 8, 1),
    ],
    NOW,
  );
  assert.deepEqual(
    result.map((s) => s?.label ?? null),
    ["Yesterday 08:49", null, "Today 08:00", null],
  );
  assert.notEqual(result[0]?.id, result[2]?.id);
});

test("dateSeparators skips an entry without a time", () => {
  const result = dateSeparators([null, Number.NaN, at(2026, 12, 30, 8, 0)], NOW);
  assert.deepEqual(
    result.map((s) => s?.label ?? null),
    [null, null, "Today 08:00"],
  );
});

test("dateSeparators returns nothing for no entries", () => {
  assert.deepEqual(dateSeparators([], NOW), []);
});
