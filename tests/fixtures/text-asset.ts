import { readFileSync } from "node:fs";

export function readTextAsset(url: URL): string {
  return readFileSync(url, "utf8");
}
