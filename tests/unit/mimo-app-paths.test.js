import { describe, expect, it } from "vitest";
import { isAccountProxyPath } from "../../src/lib/mimoLoginSession.js";

// While a MiMo login is open, only foreign paths may be forwarded to Xiaomi.
describe("isAccountProxyPath", () => {
  it.each(["/v1", "/V1beta", "/v1/models", "/V1/models", "/V1Beta/models", "/Codex/responses", "/Responses", "/systemone", "/api/keys", "/Dashboard"])(
    "keeps %s in 9router", (path) => expect(isAccountProxyPath(path)).toBe(false));
  it.each(["/pass2/config", "/v3/login", "/fe/service/login"])("forwards %s", (path) => expect(isAccountProxyPath(path)).toBe(true));
});
