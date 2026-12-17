import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { rpConfig } from "../src/services/webauthn.js";

/** A site that moved to a new domain: the new one first, the old address still served. */
const env = loadEnv({ NODE_ENV: "test", PROBA_LAB: "0", PUBLIC_ORIGIN: "https://proba.example", PUBLIC_ORIGINS_EXTRA: "https://old-proba.example, https://proba.example" });

describe("passkey RP ID per site", () => {
  it("binds a new passkey to the site that asked, when it is one of ours", () => {
    expect(rpConfig(env, "https://proba.example").rpID).toBe("proba.example");
    expect(rpConfig(env, "https://old-proba.example").rpID).toBe("old-proba.example");
  });

  it("falls back to the primary site for an unknown or missing origin", () => {
    expect(rpConfig(env, "https://elsewhere.example").rpID).toBe("proba.example");
    expect(rpConfig(env).rpID).toBe("proba.example");
  });

  it("verifies passkeys from every site it serves, each listed once", () => {
    const { origins, rpIDs } = rpConfig(env);
    expect(origins).toEqual(["https://proba.example", "https://old-proba.example"]);
    expect(rpIDs).toEqual(["proba.example", "old-proba.example"]);
  });
});
