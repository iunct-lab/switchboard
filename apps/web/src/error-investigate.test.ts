import { expect, test } from "bun:test";
import { investigateArgs, investigatePress, type ErrorRow } from "./error-investigate.ts";

const kinds: ErrorRow["kind"][] = ["release", "archive", "uplink", "error"];

for (const kind of kinds) {
  test(`${kind} の行は文と画面をそのまま渡す`, () => {
    const row: ErrorRow = { kind, text: `could not take the database snapshot (${kind})` };
    expect(investigateArgs(row, "Settings")).toEqual({ text: row.text, screen: "Settings" });
  });
}

test("a second press on the same text opens the started Task by its id; another text starts afresh", () => {
  expect(investigatePress(null, "x")).toBe("start");
  expect(investigatePress({ text: "x", taskId: "t1" }, "x")).toEqual({ open: "t1" });
  expect(investigatePress({ text: "x", taskId: "t1" }, "y")).toBe("start");
});
