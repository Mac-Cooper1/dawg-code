/**
 * A search service on this Mac with fixed results, as a person's own SearXNG would be:
 * `search.ts <results.json>`. It prints its address, then answers every search with that file until
 * it is stopped. WebFetch refuses addresses on this Mac, so what a web page could plant comes to a
 * dawg here as a result of its WebSearch.
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

const results = readFileSync(process.argv[2] ?? "", "utf8");
const server = createServer((_request, response) => {
  response.setHeader("content-type", "application/json");
  response.end(results);
});
server.listen(0, "127.0.0.1", () => {
  console.log(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
});
