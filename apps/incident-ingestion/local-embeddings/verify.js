import assert from "node:assert/strict";
import { embed } from "./provider.js";
import { verifyFiles } from "./manifest.js";

await verifyFiles();
await assert.rejects(embed(" "), { code: "EMBEDDING_FAILED" });
await assert.rejects(embed("x".repeat(2049)), { code: "EMBEDDING_FAILED" });
const sample = "Payment checkout requests are failing.";
const vector = await embed(sample);
assert.equal(vector.length, 384);
assert.ok(vector.every(Number.isFinite));
assert.ok(Math.abs(Math.hypot(...vector) - 1) < 0.00001);
assert.deepEqual(await embed(sample), vector);
console.log("Local MiniLM returned deterministic, normalized 384-dimensional output.");
