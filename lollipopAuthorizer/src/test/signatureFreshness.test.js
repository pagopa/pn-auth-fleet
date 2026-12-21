import crypto from "crypto";
import { expect } from "chai";
import sinon from "sinon";
import esmock from "esmock";

import * as signatureFreshness from "../app/signatureFreshness.js";
import { VERIFY_HTTP_ERROR_CODES } from "../app/constants/lollipopErrorsConstants.js";
import { PROD_AUTHORIZER_CONFIG, buildProdRequest } from "./constants/lollipopProdEventTest.js";

const { findFreshnessViolation, resolveSignatureFreshnessConfig } = signatureFreshness;

const DEFAULTS = { mode: "log", maxAgeSec: 300, maxFutureSec: 60 };

function freshnessMock(mode) {
  return { ...signatureFreshness, signatureFreshnessConfig: { ...DEFAULTS, mode } };
}

describe("signatureFreshness - findFreshnessViolation", () => {
  const NOW_MS = 1_800_000_000_500;
  const NOW = 1_800_000_000;

  [
    ["appena firmata: nessuna violazione", NOW, null],
    ["al limite dell'età massima: nessuna violazione", NOW - 300, null],
    ["oltre l'età massima: too_old", NOW - 301, { reason: "too_old", skewSec: 301 }],
    ["al limite della tolleranza nel futuro: nessuna violazione", NOW + 60, null],
    ["oltre la tolleranza nel futuro: future", NOW + 61, { reason: "future", skewSec: -61 }],
    ["assente: missing, senza scarto", null, { reason: "missing" }],
    ["in millisecondi anziché in secondi: future", NOW * 1000, { reason: "future", skewSec: NOW - NOW * 1000 }],
    ["fuori scala: future", Infinity, { reason: "future", skewSec: -Infinity }],
  ].forEach(([title, created, expected]) => {
    it(title, () => {
      expect(findFreshnessViolation(created, DEFAULTS, NOW_MS)).to.deep.equal(expected);
    });
  });

  it("off: nessuna violazione, neanche con created vecchio o assente", () => {
    const off = { ...DEFAULTS, mode: "off" };

    expect(findFreshnessViolation(1, off, NOW_MS)).to.be.null;
    expect(findFreshnessViolation(null, off, NOW_MS)).to.be.null;
  });
});

describe("signatureFreshness - resolveSignatureFreshnessConfig", () => {
  [
    { title: "variabili assenti: default, nessun warn", env: {}, expected: DEFAULTS, warnings: 0 },
    {
      title: "variabili vuote: default, nessun warn",
      env: {
        LOLLIPOP_SIGNATURE_FRESHNESS_MODE: " ",
        LOLLIPOP_SIGNATURE_MAX_AGE_SEC: "",
        LOLLIPOP_SIGNATURE_MAX_FUTURE_SEC: "",
      },
      expected: DEFAULTS,
      warnings: 0,
    },
    {
      title: "valori validi, con maiuscole e spazi",
      env: {
        LOLLIPOP_SIGNATURE_FRESHNESS_MODE: " Enforce ",
        LOLLIPOP_SIGNATURE_MAX_AGE_SEC: " 120 ",
        LOLLIPOP_SIGNATURE_MAX_FUTURE_SEC: "0",
      },
      expected: { mode: "enforce", maxAgeSec: 120, maxFutureSec: 0 },
      warnings: 0,
    },
    {
      title: "valori non validi: default, un warn ciascuno",
      env: {
        LOLLIPOP_SIGNATURE_FRESHNESS_MODE: "on",
        LOLLIPOP_SIGNATURE_MAX_AGE_SEC: "0",
        LOLLIPOP_SIGNATURE_MAX_FUTURE_SEC: "-1",
      },
      expected: DEFAULTS,
      warnings: 3,
    },
  ].forEach(({ title, env, expected, warnings }) => {
    it(title, () => {
      const logger = { warn: sinon.spy() };

      expect(resolveSignatureFreshnessConfig(env, logger)).to.deep.equal(expected);
      expect(logger.warn.callCount).to.equal(warnings);
    });
  });
});

describe("verifyHttpSignature - freschezza di created", () => {
  const METHOD = "GET";
  const URL = "https://api-app.io.pagopa.it/x";
  const COMPONENTS = '("x-pagopa-lollipop-original-method" "x-pagopa-lollipop-original-url")';
  const { INVALID_SIGNATURE, INVALID_SIGNATURE_CREATED } = VERIFY_HTTP_ERROR_CODES;

  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const headers = {
    "x-pagopa-lollipop-public-key": Buffer.from(JSON.stringify(publicKey.export({ format: "jwk" }))).toString("base64"),
    "x-pagopa-lollipop-original-method": METHOD,
    "x-pagopa-lollipop-original-url": URL,
  };

  const verifyByMode = {};
  let warn;

  const nowSec = () => Math.floor(Date.now() / 1000);
  const fresh = () => `created=${nowSec()};`;
  const stale = () => `created=${nowSec() - 3600};`;
  const future = () => `created=${nowSec() + 3600};`;

  // Firma reale su parametri che iniziano con createdParam ("" per un created assente)
  function sign(createdParam, label = "sig1") {
    return signParams(`${createdParam}nonce="n";alg="ecdsa-p256-sha256";keyid="k"`, label);
  }

  // Firma reale sui parametri indicati
  function signParams(params, label = "sig1") {
    const base = [
      `"x-pagopa-lollipop-original-method": ${METHOD}`,
      `"x-pagopa-lollipop-original-url": ${URL}`,
      `"@signature-params": ${COMPONENTS};${params}`,
    ].join("\n");
    const value = crypto.sign("sha256", Buffer.from(base), privateKey).toString("base64");
    return { signature: `${label}=:${value}:`, params, input: `${label}=${COMPONENTS};${params}` };
  }

  // true se la firma è accettata, altrimenti il codice di errore
  async function outcome(mode, signature, input) {
    try {
      return await verifyByMode[mode](signature, input, headers);
    } catch (error) {
      return error.errorCode;
    }
  }

  function loggedViolations() {
    return warn
      .getCalls()
      .map((call) => String(call.args[0]))
      .filter((line) => line.includes("SignatureFreshnessViolation"))
      .map((line) => JSON.parse(line));
  }

  before(async () => {
    for (const mode of ["off", "log", "enforce"]) {
      const module = await esmock("../app/verifyHttpSignature.js", {
        "../app/signatureFreshness.js": freshnessMock(mode),
      });
      verifyByMode[mode] = module.verifyHttpSignature;
    }
  });

  beforeEach(() => {
    warn = sinon.stub(console, "warn");
  });

  afterEach(() => {
    sinon.restore();
  });

  [
    { title: "recente", created: fresh, reasons: [], enforced: true },
    { title: "troppo vecchio", created: stale, reasons: ["too_old"], enforced: INVALID_SIGNATURE_CREATED },
    { title: "nel futuro", created: future, reasons: ["future"], enforced: INVALID_SIGNATURE_CREATED },
    { title: "assente", created: () => "", reasons: ["missing"], enforced: INVALID_SIGNATURE_CREATED },
  ].forEach(({ title, created, reasons, enforced }) => {
    it(`${title}, off: firma accettata, nessun log`, async () => {
      const { signature, input } = sign(created());

      expect(await outcome("off", signature, input)).to.equal(true);
      expect(loggedViolations()).to.deep.equal([]);
    });

    it(`${title}, log: firma accettata${reasons.length ? `, log ${reasons[0]}` : ", nessun log"}`, async () => {
      const { signature, input } = sign(created());

      expect(await outcome("log", signature, input)).to.equal(true);
      expect(loggedViolations().map(({ reason }) => reason)).to.deep.equal(reasons);
    });

    it(`${title}, enforce: ${enforced === true ? "firma accettata" : `${enforced} e log ${reasons[0]}`}`, async () => {
      const { signature, input } = sign(created());

      expect(await outcome("enforce", signature, input)).to.equal(enforced);
      expect(loggedViolations().map(({ reason }) => reason)).to.deep.equal(reasons);
    });
  });

  it("il log contiene solo evento, motivo e scarto", async () => {
    const { signature, input } = sign(stale());

    await outcome("log", signature, input);

    expect(loggedViolations()).to.have.length(1);
    expect(loggedViolations()[0]).to.have.all.keys("event", "reason", "skewSec");
  });

  [
    ["dopo la parentesi", (params) => `sig1=${COMPONENTS}${fresh().slice(0, -1)};${params}`],
    ["prima della parentesi", (params) => `sig1=${fresh().slice(0, -1)}${COMPONENTS};${params}`],
  ].forEach(([position, tamper]) => {
    it(`created recente aggiunto fuori dai parametri firmati, ${position}: vale quello firmato`, async () => {
      const { signature, params } = sign(stale());
      const tampered = tamper(params);

      // la firma resta valida: solo il controllo di freschezza può fermare la richiesta
      expect(await outcome("off", signature, tampered)).to.equal(true);
      expect(await outcome("enforce", signature, tampered)).to.equal(INVALID_SIGNATURE_CREATED);
    });
  });

  [
    {
      title: "created dentro il nonce, prima di quello vero: vale quello vero",
      params: () => `nonce="n;created=1;opaque";${fresh()}alg="ecdsa-p256-sha256";keyid="k"`,
      enforced: true,
      reasons: [],
    },
    {
      title: "virgolette con escape nel nonce: vale il created vero",
      params: () => String.raw`nonce="a\";created=1;\"b";${fresh()}alg="ecdsa-p256-sha256";keyid="k"`,
      enforced: true,
      reasons: [],
    },
    {
      title: "created solo dentro il nonce: missing",
      params: () => `nonce="x;created=${nowSec()};y";alg="ecdsa-p256-sha256";keyid="k"`,
      enforced: INVALID_SIGNATURE_CREATED,
      reasons: ["missing"],
    },
  ].forEach(({ title, params, enforced, reasons }) => {
    it(`${title}, enforce`, async () => {
      const { signature, input } = signParams(params());

      expect(await outcome("enforce", signature, input)).to.equal(enforced);
      expect(loggedViolations().map(({ reason }) => reason)).to.deep.equal(reasons);
    });
  });

  it("due firme valide, la seconda vecchia: rifiutata in enforce", async () => {
    const first = sign(fresh(), "sig1");
    const second = sign(stale(), "sig2");
    const signature = `${first.signature},${second.signature}`;
    const input = `${first.input},${second.input}`;

    expect(await outcome("off", signature, input)).to.equal(true);
    expect(await outcome("enforce", signature, input)).to.equal(INVALID_SIGNATURE_CREATED);
  });

  it("firma non valida e created vecchio: INVALID_SIGNATURE, nessun log di freschezza", async () => {
    const { input } = sign(stale());
    const { signature } = sign(fresh());

    expect(await outcome("enforce", signature, input)).to.equal(INVALID_SIGNATURE);
    expect(loggedViolations()).to.deep.equal([]);
  });
});

describe("validateLollipopAuthorizer - created troppo vecchio in enforce", () => {
  let previousAuthorizerConfig;

  beforeEach(() => {
    previousAuthorizerConfig = process.env.LOLLIPOP_AUTHORIZER_CONFIG;
    process.env.LOLLIPOP_AUTHORIZER_CONFIG = PROD_AUTHORIZER_CONFIG;
  });

  afterEach(() => {
    if (previousAuthorizerConfig === undefined) {
      delete process.env.LOLLIPOP_AUTHORIZER_CONFIG;
    } else {
      process.env.LOLLIPOP_AUTHORIZER_CONFIG = previousAuthorizerConfig;
    }
  });

  it("statusCode 402 come una firma non valida, assertion non richiesta", async function () {
    this.timeout(15000);
    const validateLollipopAssertion = sinon.stub();
    const { validateLollipopAuthorizer } = await esmock(
      "../app/lollipopAuthorizerValidation.js",
      { "../app/lollipopAssertionValidation.js": { validateLollipopAssertion } },
      { "../app/signatureFreshness.js": freshnessMock("enforce") }
    );

    const result = await validateLollipopAuthorizer(buildProdRequest());

    expect(result.statusCode).to.equal(402);
    expect(result.resultCode).to.equal("REQUEST_VALIDATION_ERROR");
    expect(result.resultMessage).to.include(VERIFY_HTTP_ERROR_CODES.INVALID_SIGNATURE_CREATED);
    expect(validateLollipopAssertion.called).to.be.false;
  });
});
