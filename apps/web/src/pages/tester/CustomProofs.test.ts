import { SubmitClaimBody, customEvidenceSha256, type ProofConfig } from "@proba/shared";
import { describe, expect, it } from "vitest";
import { handIn, missingText, proofReady } from "./CustomProofs";

const proofs: ProofConfig[] = [
  { id: "p2", type: "text", label: "Your score", format: "number" },
  { id: "p1", type: "recording", label: "The level", minS: 30, maxS: 90, voice: false },
  { id: "p3", type: "payment", label: "The extra life", requireCode: true },
];
const upload = { uploadId: "6f1c1f64-5717-4562-b3fc-2c963f66afa6", sha256: "ab".repeat(32), bytes: 10, durationS: 40 };
const payment = { invoice: " fibt1000xyz ", preimage: "AB".repeat(32), paymentHash: "0x1", evidenceSha256: "x" };
const claim = "3fa85f64-5717-4562-b3fc-2c963f66afa6";

describe("handing in several proofs", () => {
  it("names what is still missing", () => {
    expect(missingText(proofs, {})).toBe("Still missing: a number, a screen recording of 30 to 90 seconds, proof of a payment made in the app.");
    expect(missingText(proofs, { p1: { upload }, p3: { payment } })).toBe("Still missing: a number.");
    expect(missingText(proofs, { p1: { upload }, p2: { text: "12" }, p3: { payment } })).toBeNull();
  });

  it("waits for the app's own word, and hashes it as the server does", async () => {
    const mixed: ProofConfig[] = [{ id: "p1", type: "confirm", label: "The app sees it", event: "level_3" }, proofs[0]!];
    const said = { event: "level_3", at: "2026-12-22T10:00:00.000Z", signature: "cd".repeat(32) };
    expect(missingText(mixed, { p2: { text: "3" } })).toBe("Still missing: the app's confirmation.");
    expect(missingText(mixed, { p2: { text: "3" } }, said)).toBeNull();
    const h = await handIn(claim, mixed, { p2: { text: "3" } }, said);
    expect(h.proofs).toEqual([{ id: "p1" }, { id: "p2", text: "3" }]);
    expect(h.evidenceSha256).toBe(await customEvidenceSha256(claim, [{ id: "p1", type: "confirm", ...said }, { id: "p2", type: "text", value: "3" }]));
  });

  it("does not count an answer of the wrong form as ready", () => {
    expect(proofReady(proofs[0]!, { text: "twelve" })).toBe(false);
    expect(proofReady({ id: "p1", type: "link", label: "Page", host: "a.example" }, { text: "https://b.example/x" })).toBe(false);
    expect(proofReady({ id: "p1", type: "link", label: "Page" }, { text: "javascript:alert(1)" })).toBe(false);
    expect(proofReady({ id: "p1", type: "link", label: "Page", host: "a.example" }, { text: "https://x.a.example/x" })).toBe(true);
  });

  it("hashes the same proofs the server will, spaces and letter case aside", async () => {
    const h = await handIn(claim, proofs, { p1: { upload }, p2: { text: " 4120 " }, p3: { payment } });
    const preimage = `0x${"ab".repeat(32)}`;
    expect(h.proofs).toEqual([
      { id: "p2", text: "4120" },
      { id: "p1", uploadIds: [upload.uploadId] },
      { id: "p3", payment: { invoice: "fibt1000xyz", preimage } },
    ]);
    expect(h.evidenceSha256).toBe(
      await customEvidenceSha256(claim, [
        { id: "p1", type: "recording", sha256: [upload.sha256] },
        { id: "p2", type: "text", value: "4120" },
        { id: "p3", type: "payment", invoice: "fibt1000xyz", preimage },
      ]),
    );
    expect(SubmitClaimBody.safeParse({ evidenceSha256: h.evidenceSha256, proofs: h.proofs, payoutInvoice: "fibt1234567890" }).success).toBe(true);
  });
});
