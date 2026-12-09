import { describe, it, expect } from "@jest/globals";
import { axeVersionWarning, AXE_MIN_VERSION } from "../../core/ios.js";

describe("axeVersionWarning", () => {
    it.each(["1.6.0", "1.8.0", "2.1.9"])("warns for %s", (v) => {
        const warning = axeVersionWarning(v);
        expect(warning).toContain(`AXe ${v} is older than ${AXE_MIN_VERSION}`);
        expect(warning).toContain("brew upgrade cameroncooke/axe/axe");
    });

    it.each(["2.2.0", "2.3.1", "10.0.0"])("is silent for %s", (v) => expect(axeVersionWarning(v)).toBeNull());

    it("is silent when the version is not known", () => expect(axeVersionWarning(null)).toBeNull());
});
