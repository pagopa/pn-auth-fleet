import { buildSessionTokenResponse } from "../SessionTokenModels";
import { SpidLevel } from "../SpidLevel";

const input = {
  sessionToken: "signed.session.token",
  payload: { iat: 1, exp: 2, uid: "uid", iss: "iss", aud: "aud", jti: "jti" },
  name: "Mario",
  family_name: "Rossi",
  fiscal_number: "RRRPRR50L17C282Y",
};

describe("buildSessionTokenResponse", () => {
  it.each([
    [SpidLevel.L2, "L2"],
    [SpidLevel.L3, "L3"],
  ])("with spid_level %s returns level %s", (spid_level, level) => {
    const response = buildSessionTokenResponse({
      ...input,
      payload: { ...input.payload, spid_level },
    });
    expect(response.level).toBe(level);
  });
});
