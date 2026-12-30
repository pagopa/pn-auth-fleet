const { expect } = require("chai");

const {
  getSpidLevelFromAssertion,
} = require("../../app/modules/lollipop/assertionSpidLevel");
const LollipopValidationError = require("../../app/modules/lollipop/LollipopValidationError");

const SPID_L2 = "https://www.spid.gov.it/SpidL2";
const SPID_L3 = "https://www.spid.gov.it/SpidL3";

const authnStatement = (level) => `
  <saml:AuthnStatement>
    <saml:AuthnContext>
      <saml:AuthnContextClassRef>
        ${level}
      </saml:AuthnContextClassRef>
    </saml:AuthnContext>
  </saml:AuthnStatement>`;

const signature = '<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#"/>';

const assertion = (id, content) =>
  `<saml:Assertion ID="${id}">${content}</saml:Assertion>`;

const response = (...assertions) =>
  `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">${assertions.join("")}</samlp:Response>`;

describe("getSpidLevelFromAssertion", () => {
  for (const level of [SPID_L2, SPID_L3]) {
    it(`returns ${level}, trimmed`, () => {
      const xml = response(assertion("a1", signature + authnStatement(level)));

      expect(getSpidLevelFromAssertion(xml)).to.equal(level);
    });
  }

  it("ignores the level of an unsigned assertion", () => {
    const xml = response(
      assertion("a1", authnStatement(SPID_L3)),
      assertion("a2", signature + authnStatement(SPID_L2)),
    );

    expect(getSpidLevelFromAssertion(xml)).to.equal(SPID_L2);
  });

  it("returns undefined when the level is missing", () => {
    expect(getSpidLevelFromAssertion(response(assertion("a1", signature)))).to.be
      .undefined;
  });

  it("throws when there is no signed assertion", () => {
    const xml = response(assertion("a1", authnStatement(SPID_L2)));

    expect(() => getSpidLevelFromAssertion(xml)).to.throw(LollipopValidationError);
  });
});
