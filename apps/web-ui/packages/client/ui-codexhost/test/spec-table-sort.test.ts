import { expect, it } from "vitest";
import { parseSortableNumber } from "../src/client/ui-cards/spec-table-sort.ts";

it("keeps the sign of formatted numbers in the table sort key", () => {
  const cells = ["+3%", "-12%", "$1,200", "-$1,500", "$-5", "−0.5 ms", ".5%", "18 ms", "n/a"];
  expect(cells.map((cell) => parseSortableNumber(cell, cell))).toEqual([
    3,
    -12,
    1200,
    -1500,
    -5,
    -0.5,
    0.5,
    18,
    null,
  ]);
});
