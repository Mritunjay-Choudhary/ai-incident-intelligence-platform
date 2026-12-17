import { createHash } from "node:crypto";

export function sourceInput(snapshot, source) {
  return {
    status: snapshot[source + "Status"] ?? null,
    data: snapshot[source + "Data"] ?? null,
    error: snapshot[source + "Error"] ?? null,
  };
}

// A retry can replace or reorder a source array. Check only the referenced
// sources, once per batch, and fail closed even if an old index still exists.
export function resolveEvidence(snapshot, result, refs) {
  return refs.map(createEvidenceResolver(snapshot, result).resolve);
}

export function createEvidenceResolver(snapshot, result) {
  const matches = new Map();
  function matchesSource(source) {
    if (!matches.has(source)) {
      matches.set(source, result.collection.collectionId === snapshot.collectionId &&
        digest(sourceInput(snapshot, source)) === result.sourceHashes[source]);
    }
    return matches.get(source);
  }
  function resolve(ref) {
    const match = typeof ref === "string" &&
      /^\/(metrics|logs|traces)Data\/(?:queries|entries|traces)\/\d+(?:\/(?:series|samples|spans)\/\d+)*$/.exec(ref);
    if (!match || result.collection.collectionId !== snapshot.collectionId) throw new Error("Invalid evidence reference");
    const source = match[1];
    if (!matchesSource(source)) throw new Error("Evidence revision changed");
    const target = ref.slice(1).split("/").reduce((object, key) => object?.[key], snapshot);
    if (!target) throw new Error("Missing evidence");
    return target;
  }
  return { matchesSource, resolve };
}

// Hash all evidence, including tails omitted by analyzer limits. Reject inputs
// outside the hard envelope instead of assigning a hash to a prefix.
export function digest(value) {
  const hash = createHash("sha256");
  let remainingBytes = 64 * 1024 * 1024;
  let remainingNodes = 1_000_000;
  function append(text) {
    remainingBytes -= Buffer.byteLength(text);
    if (remainingBytes < 0) throw new RangeError("Analysis input too large");
    hash.update(text);
  }
  function visit(item, depth) {
    if (depth > 32 || --remainingNodes < 0) throw new RangeError("Analysis input too complex");
    if (Array.isArray(item)) {
      append("[");
      for (let i = 0; i < item.length; i++) {
        if (i) append(",");
        visit(item[i], depth + 1);
      }
      append("]");
    } else if (item && typeof item === "object" && !(item instanceof Date)) {
      append("{");
      const keys = Object.keys(item);
      if (keys.length > 10_000) throw new RangeError("Analysis object too large");
      keys.sort().forEach((key, i) => {
        if (i) append(",");
        append(JSON.stringify(key));
        append(":");
        visit(item[key], depth + 1);
      });
      append("}");
    } else {
      if (typeof item === "string" && item.length > remainingBytes) throw new RangeError("Analysis input too large");
      append(JSON.stringify(item ?? null));
    }
  }
  visit(value, 0);
  return hash.digest("hex");
}
