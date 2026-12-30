const { buildDocumentFromAssertion } = require("./assertionValidation");
const { extractAssertion } = require("./signatureValidation");
const { lollipopConfig } = require("./lollipopConfig");

/**
 * Reads the authentication level (AuthnContextClassRef) from the signed SAML
 * assertion, e.g. "https://www.spid.gov.it/SpidL2".
 *
 * It does not verify the signature: call it after validateLollipop.
 *
 * @param {string} assertionXml - SAML assertion XML
 * @returns {string|undefined} the level, undefined when missing
 */
function getSpidLevelFromAssertion(assertionXml) {
  const assertion = extractAssertion(buildDocumentFromAssertion(assertionXml));
  const authnContextClassRef = assertion.getElementsByTagNameNS(
    lollipopConfig.samlNamespaceAssertion,
    lollipopConfig.authnContextClassRefTag,
  )[0];

  return authnContextClassRef?.textContent?.trim() || undefined;
}

module.exports = { getSpidLevelFromAssertion };
