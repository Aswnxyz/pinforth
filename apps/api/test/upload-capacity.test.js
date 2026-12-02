import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { uploadCapacity } from "../src/modules/attachments/attachments.routes.js";

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function response() {
  const res = new EventEmitter();
  res.set = vi.fn(() => res);
  res.status = vi.fn(() => res);
  res.json = vi.fn(() => res);
  return res;
}

describe("upload capacity follows processing lifetime", () => {
  it.each(["success", "error", "abort"])("holds disconnected slots through multipart, image and storage work: %s", async outcome => {
    const gates = Array.from({ length: 3 }, deferred);
    const entered = Array.from({ length: 3 }, deferred);
    const failure = new Error(outcome === "abort" ? "Upload aborted" : "Storage failed");
    let started = 0;
    const handler = uploadCapacity(async () => {
      started++;
      for (let phase = 0; phase < gates.length; phase++) {
        entered[phase].resolve();
        await gates[phase].promise;
        if (outcome === "abort" && phase === 0) throw failure;
      }
      if (outcome === "error") throw failure;
    });
    const responses = Array.from({ length: 4 }, response);
    // Attach rejection handlers immediately, including for the abort path.
    const work = Promise.allSettled(responses.map(res => handler({}, res, vi.fn())));
    const assertBusy = async () => {
      const res = response();
      await handler({}, res, vi.fn());
      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.set).toHaveBeenCalledWith("Retry-After", "5");
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "UPLOAD_BUSY" }));
      expect(started).toBe(4);
    };
    try {
      await entered[0].promise;
      for (const res of responses) {
        res.emit("close"); res.emit("finish"); res.emit("close");
      }
      await assertBusy();
      gates[0].resolve();
      if (outcome !== "abort") {
        await entered[1].promise;
        await assertBusy();
        gates[1].resolve();
        await entered[2].promise;
        await assertBusy();
      }
    } finally {
      for (const gate of gates) gate.resolve();
    }
    const results = await work;
    expect(results.map(r => r.status)).toEqual(Array(4).fill(outcome === "success" ? "fulfilled" : "rejected"));
    if (outcome !== "success") for (const result of results) expect(result.reason).toBe(failure);

    // Exactly four slots must be available again: no leak or double release,
    // even if HTTP events repeat after processing has completed.
    for (const res of responses) { res.emit("finish"); res.emit("close"); }
    const release = deferred();
    let replacements = 0;
    const replacement = uploadCapacity(async () => { replacements++; await release.promise; });
    const resumed = Promise.allSettled(Array.from({ length: 4 }, () => replacement({}, response(), vi.fn())));
    try {
      const fifth = response();
      await replacement({}, fifth, vi.fn());
      expect(replacements).toBe(4);
      expect(fifth.status).toHaveBeenCalledWith(503);
    } finally { release.resolve(); await resumed; }
  });
});
