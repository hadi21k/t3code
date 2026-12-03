import { FactoryRequestError } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { describe, expect, it } from "vite-plus/test";

import { factoryFailureReason } from "./factoryFailure";

describe("factoryFailureReason", () => {
  it("shows nothing for an interrupted request", () => {
    expect(factoryFailureReason(Cause.interrupt())).toBeNull();
    expect(factoryFailureReason(Cause.combine(Cause.interrupt(), Cause.interrupt()))).toBeNull();
  });

  it("gives the server's sentence for a refused request", () => {
    const refused = new FactoryRequestError({
      reason: "not-found",
      message: "This task does not exist.",
    });
    expect(factoryFailureReason(Cause.fail(refused))).toBe("This task does not exist.");
  });

  it("never shows Effect's own wording or a programmer's message", () => {
    for (const cause of [
      Cause.interrupt(),
      Cause.die(new TypeError("Cannot read properties of undefined (reading 'files')")),
      Cause.combine(Cause.interrupt(), Cause.die("boom")),
    ]) {
      const reason = factoryFailureReason(cause) ?? "";
      expect(reason).not.toMatch(/fiber|interrupt|Cause|TypeError|undefined/i);
    }
    expect(factoryFailureReason(Cause.die("boom"))).toBe("The environment request failed.");
  });
});
