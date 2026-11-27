/**
 * Does time parsing still behave?  npx tsx tools/parse-check.ts  (in packages/core)
 *
 * Fast — no model to load, unlike tools/route-check.ts.
 *
 * It asserts two things, and the second is the unobvious one:
 *
 *  1. The English cases the skills' own regexes got wrong.
 *  2. That Portuguese returns **null**. Three skills call these as a first pass
 *     and fall back to their existing regex (`parseClockTime(t) ?? loose(t)`),
 *     and that arrangement is only correct while the parser declines rather
 *     than guesses. If compromise ever gains pt support, these cases flip and
 *     the fallbacks need revisiting rather than silently being shadowed.
 */
import {
  extractWhenPhrase,
  hasTimeExpression,
  parseClockTime,
  parseIsoDate,
} from "../core/entities";

let failed = 0;
const check = (label: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${String(JSON.stringify(got)).padEnd(24)}` +
      `${ok ? "" : `want ${JSON.stringify(want)} `}| ${label}`,
  );
};

console.log("— parseClockTime: the cases alarm's regex got wrong —");
check("set my alarm for 7am", parseClockTime("set my alarm for 7am"), "07:00");
check("wake me up at 6:30", parseClockTime("wake me up at 6:30"), "06:30");
check("set the alarm to 8pm", parseClockTime("set the alarm to 8pm"), "20:00");
// regex said 07:00 — twelve hours early
check("alarm at 7 in the evening", parseClockTime("alarm at 7 in the evening"), "19:00");
// regex said 07:00
check("set the alarm for half past 7", parseClockTime("set the alarm for half past 7"), "07:30");
// regex said 08:00
check("wake me at quarter to 8", parseClockTime("wake me at quarter to 8"), "07:45");
// regex matched "1st" and said 01:00
check("set the 1st alarm to 7am", parseClockTime("set the 1st alarm to 7am"), "07:00");
// regex took the FIRST time and confirmed the alarm being moved
check("change my 6am alarm to 7am", parseClockTime("change my 6am alarm to 7am"), "07:00");
check("turn the alarm off", parseClockTime("turn the alarm off"), null);

console.log("\n— parseClockTime: Portuguese must DECLINE so the skill can fall back —");
check("me acorda às 7", parseClockTime("me acorda às 7"), null);
check("alarme para as 8 da manhã", parseClockTime("alarme para as 8 da manhã"), null);

console.log("\n— extractWhenPhrase: the words to hand to Todoist's due_string —");
check("pay the bill next friday", extractWhenPhrase("I need to pay the bill next friday"), "next friday");
check("book the car service …", extractWhenPhrase("I need to book the car service before the end of the month"), "before the end of the month");
check("no date at all", extractWhenPhrase("I need to renew the car insurance"), null);

console.log("\n— parseIsoDate: mail's rescue of a non-ISO due date —");
check("already ISO passes through untouched", parseIsoDate("2026-10-01"), "2026-10-01");
check("unparseable", parseIsoDate("sometime, whenever"), null);
// Relative dates are checked for SHAPE, not value — the value moves every day.
const rel = parseIsoDate("next friday");
check("next friday is a date", /^\d{4}-\d{2}-\d{2}$/.test(rel ?? ""), true);

console.log("\n— hasTimeExpression: the slot-filling gate —");
check("dated reminder", hasTimeExpression("remind me to buy milk tomorrow"), true);
// the month-abbreviation false positives the old regex produced
check("…call the janitor (jan)", hasTimeExpression("remind me to call the janitor"), false);
check("maybe remind me… (may)", hasTimeExpression("maybe remind me to stretch"), false);
check("mark the laundry… (mar)", hasTimeExpression("mark the laundry task as done"), false);

console.log(failed === 0 ? "\nall parsers behave" : `\n${failed} failing`);
process.exit(failed === 0 ? 0 : 1);
