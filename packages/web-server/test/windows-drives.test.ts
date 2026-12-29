import assert from "node:assert/strict";
import { test } from "node:test";

import { parseWindowsDrives } from "../src/windows-drives.ts";

test("parses drive roots whatever the localized fsutil label is", () => {
  assert.deepEqual(parseWindowsDrives("\r\nDrives: C:\\ D:\\ G:\\ \r\n"), ["C:\\", "D:\\", "G:\\"]);
  const gbkReadAsLatin1 = "\r\n\u00c7\u00fd\u00b6\u00af\u00c6\u00f7: C:\\ D:\\ \r\n";
  assert.deepEqual(parseWindowsDrives(gbkReadAsLatin1), ["C:\\", "D:\\"]);
  assert.deepEqual(parseWindowsDrives("Access is denied.\r\n"), []);
});
