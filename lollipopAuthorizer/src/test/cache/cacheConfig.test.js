import { expect } from "chai";
import sinon from "sinon";
import {
    resolveCacheConfig,
    KEY_PREFIX,
    CACHE_MODES,
    DISABLED_REASONS,
} from "../../app/cache/cacheConfig.js";

const VALID_KEY = Buffer.alloc(32, 7).toString("base64");
const LONG_KEY = Buffer.alloc(64, 9).toString("base64");
const SHORT_KEY = Buffer.alloc(16, 7).toString("base64");

const ALL_ON = {
    LOLLIPOP_CACHE_ASSERTION_MODE: "on",
    LOLLIPOP_CACHE_IDP_MODE: "on",
    LOLLIPOP_CACHE_DATAVAULT_MODE: "on",
};

function newLogger() {
    return { info: sinon.spy(), warn: sinon.spy() };
}

function loggedText(logger) {
    return [...logger.info.getCalls(), ...logger.warn.getCalls()].map((call) => call.args.join(" ")).join("\n");
}

describe("cacheConfig - resolveCacheConfig", () => {
    it("KEY_PREFIX è pn-session::lollipop::", () => {
        expect(KEY_PREFIX).to.equal("pn-session::lollipop::");
    });

    describe("modalità e chiave HMAC (scenario 23)", () => {
        const cases = [
            {
                title: "variabili assenti: tutte off, nessun warn",
                env: {},
                key: VALID_KEY,
                modes: { assertion: "off", idp: "off", datavault: "off" },
                disabled: [],
                warn: false,
            },
            {
                title: "variabili vuote: tutte off, nessun warn",
                env: { LOLLIPOP_CACHE_ASSERTION_MODE: "", LOLLIPOP_CACHE_IDP_MODE: "  ", LOLLIPOP_CACHE_DATAVAULT_MODE: "" },
                key: VALID_KEY,
                modes: { assertion: "off", idp: "off", datavault: "off" },
                disabled: [],
                warn: false,
            },
            {
                title: "valori validi con chiave: modalità configurate",
                env: { LOLLIPOP_CACHE_ASSERTION_MODE: "on", LOLLIPOP_CACHE_IDP_MODE: "shadow", LOLLIPOP_CACHE_DATAVAULT_MODE: "off" },
                key: VALID_KEY,
                modes: { assertion: "on", idp: "shadow", datavault: "off" },
                disabled: [],
                warn: false,
            },
            {
                title: "maiuscole e spazi ammessi",
                env: { LOLLIPOP_CACHE_ASSERTION_MODE: " ON ", LOLLIPOP_CACHE_IDP_MODE: "Shadow", LOLLIPOP_CACHE_DATAVAULT_MODE: "OFF" },
                key: VALID_KEY,
                modes: { assertion: "on", idp: "shadow", datavault: "off" },
                disabled: [],
                warn: false,
            },
            {
                title: "chiave più lunga di 32 byte: valida",
                env: ALL_ON,
                key: LONG_KEY,
                modes: { assertion: "on", idp: "on", datavault: "on" },
                disabled: [],
                warn: false,
            },
            {
                title: "valore non valido: off con invalid_mode",
                env: { LOLLIPOP_CACHE_ASSERTION_MODE: "enabled", LOLLIPOP_CACHE_IDP_MODE: "true", LOLLIPOP_CACHE_DATAVAULT_MODE: "on" },
                key: VALID_KEY,
                modes: { assertion: "off", idp: "off", datavault: "on" },
                disabled: [
                    { cache: "assertion", reason: DISABLED_REASONS.INVALID_MODE },
                    { cache: "idp", reason: DISABLED_REASONS.INVALID_MODE },
                ],
                warn: true,
            },
            {
                title: "chiave assente con cache configurate: assertion e pn-data-vault off, IdP secondo il flag",
                env: { LOLLIPOP_CACHE_ASSERTION_MODE: "on", LOLLIPOP_CACHE_IDP_MODE: "on", LOLLIPOP_CACHE_DATAVAULT_MODE: "shadow" },
                key: "",
                modes: { assertion: "off", idp: "on", datavault: "off" },
                disabled: [
                    { cache: "assertion", reason: DISABLED_REASONS.MISSING_HMAC_KEY },
                    { cache: "datavault", reason: DISABLED_REASONS.MISSING_HMAC_KEY },
                ],
                warn: true,
            },
            {
                title: "chiave undefined: come assente",
                env: { LOLLIPOP_CACHE_DATAVAULT_MODE: "on" },
                key: undefined,
                modes: { assertion: "off", idp: "off", datavault: "off" },
                disabled: [{ cache: "datavault", reason: DISABLED_REASONS.MISSING_HMAC_KEY }],
                warn: true,
            },
            {
                title: "chiave più corta di 32 byte: come assente",
                env: ALL_ON,
                key: SHORT_KEY,
                modes: { assertion: "off", idp: "on", datavault: "off" },
                disabled: [
                    { cache: "assertion", reason: DISABLED_REASONS.MISSING_HMAC_KEY },
                    { cache: "datavault", reason: DISABLED_REASONS.MISSING_HMAC_KEY },
                ],
                warn: true,
            },
            {
                title: "chiave non base64: come assente",
                env: ALL_ON,
                key: "this is not base64 but it is long enough!!!",
                modes: { assertion: "off", idp: "on", datavault: "off" },
                disabled: [
                    { cache: "assertion", reason: DISABLED_REASONS.MISSING_HMAC_KEY },
                    { cache: "datavault", reason: DISABLED_REASONS.MISSING_HMAC_KEY },
                ],
                warn: true,
            },
            {
                title: "chiave assente con cache in off: nessuna disattivazione, solo info",
                env: { LOLLIPOP_CACHE_ASSERTION_MODE: "off", LOLLIPOP_CACHE_IDP_MODE: "on" },
                key: "",
                modes: { assertion: "off", idp: "on", datavault: "off" },
                disabled: [],
                warn: false,
            },
            {
                title: "valore non valido e chiave assente: solo invalid_mode per quella cache",
                env: { LOLLIPOP_CACHE_ASSERTION_MODE: "yes", LOLLIPOP_CACHE_DATAVAULT_MODE: "on" },
                key: "",
                modes: { assertion: "off", idp: "off", datavault: "off" },
                disabled: [
                    { cache: "assertion", reason: DISABLED_REASONS.INVALID_MODE },
                    { cache: "datavault", reason: DISABLED_REASONS.MISSING_HMAC_KEY },
                ],
                warn: true,
            },
        ];

        for (const testCase of cases) {
            it(testCase.title, () => {
                const logger = newLogger();

                const config = resolveCacheConfig(testCase.env, testCase.key, logger);

                expect(config.modes).to.deep.equal(testCase.modes);
                expect(config.disabled).to.deep.equal(testCase.disabled);
                expect(logger.warn.called, "warn").to.equal(testCase.warn);
            });
        }

        it("chiave assente con cache in off: log info", () => {
            const logger = newLogger();

            resolveCacheConfig({}, "", logger);

            expect(logger.info.calledOnce).to.be.true;
            expect(logger.info.firstCall.args[0]).to.include("CacheHmacKey missing");
        });
    });

    describe("chiave HMAC", () => {
        it("è un Buffer decodificato dal base64, non enumerabile", () => {
            const config = resolveCacheConfig(ALL_ON, VALID_KEY, newLogger());

            expect(config.hasHmacKey).to.be.true;
            expect(Buffer.isBuffer(config.hmacKey)).to.be.true;
            expect(config.hmacKey.equals(Buffer.from(VALID_KEY, "base64"))).to.be.true;
            expect(Object.keys(config)).to.not.include("hmacKey");
            expect(JSON.stringify(config)).to.not.include(VALID_KEY);
        });

        it("assente: hmacKey null e hasHmacKey false", () => {
            const config = resolveCacheConfig({}, "", newLogger());

            expect(config.hasHmacKey).to.be.false;
            expect(config.hmacKey).to.be.null;
        });

        it("non compare mai nei log", () => {
            for (const key of [VALID_KEY, SHORT_KEY, "not base64 at all, but secret-ish!!"]) {
                const logger = newLogger();

                resolveCacheConfig({ ...ALL_ON, LOLLIPOP_CACHE_ASSERTION_TTL_SEC: "bad" }, key, logger);

                expect(loggedText(logger)).to.not.include(key);
            }
        });
    });

    describe("TTL e timeout", () => {
        it("default se le variabili sono assenti", () => {
            const config = resolveCacheConfig({}, VALID_KEY, newLogger());

            expect(config.ttlSec).to.deep.equal({
                assertion: 900,
                datavault: 3600,
                idpTaglist: 300,
                idpCert: 21600,
                idpCertLatest: 300,
            });
            expect(config.redis.connectTimeoutMs).to.equal(500);
            expect(config.redis.commandTimeoutMs).to.equal(100);
            expect(config.redis.backoffSec).to.equal(30);
        });

        it("valori validi dalle variabili", () => {
            const config = resolveCacheConfig(
                {
                    LOLLIPOP_CACHE_ASSERTION_TTL_SEC: "600",
                    LOLLIPOP_CACHE_DATAVAULT_TTL_SEC: " 7200 ",
                    IDP_TAGLIST_CACHE_TTL_SEC: "60",
                    IDP_CERT_CACHE_TTL_SEC: "3600",
                    IDP_CERT_LATEST_CACHE_TTL_SEC: "120",
                    LOLLIPOP_CACHE_COMMAND_TIMEOUT_MS: "50",
                    LOLLIPOP_CACHE_CONNECT_TIMEOUT_MS: "300",
                    LOLLIPOP_CACHE_BACKOFF_SEC: "10",
                },
                VALID_KEY,
                newLogger()
            );

            expect(config.ttlSec).to.deep.equal({
                assertion: 600,
                datavault: 7200,
                idpTaglist: 60,
                idpCert: 3600,
                idpCertLatest: 120,
            });
            expect(config.redis.commandTimeoutMs).to.equal(50);
            expect(config.redis.connectTimeoutMs).to.equal(300);
            expect(config.redis.backoffSec).to.equal(10);
        });

        it("0 ammesso solo per i TTL dei certificati IdP", () => {
            const logger = newLogger();

            const config = resolveCacheConfig(
                {
                    IDP_TAGLIST_CACHE_TTL_SEC: "0",
                    IDP_CERT_CACHE_TTL_SEC: "0",
                    IDP_CERT_LATEST_CACHE_TTL_SEC: "0",
                    LOLLIPOP_CACHE_ASSERTION_TTL_SEC: "0",
                    LOLLIPOP_CACHE_DATAVAULT_TTL_SEC: "0",
                    LOLLIPOP_CACHE_COMMAND_TIMEOUT_MS: "0",
                    LOLLIPOP_CACHE_CONNECT_TIMEOUT_MS: "0",
                    LOLLIPOP_CACHE_BACKOFF_SEC: "0",
                },
                VALID_KEY,
                logger
            );

            expect(config.ttlSec.idpTaglist).to.equal(0);
            expect(config.ttlSec.idpCert).to.equal(0);
            expect(config.ttlSec.idpCertLatest).to.equal(0);
            expect(config.ttlSec.assertion).to.equal(900);
            expect(config.ttlSec.datavault).to.equal(3600);
            expect(config.redis.commandTimeoutMs).to.equal(100);
            expect(config.redis.connectTimeoutMs).to.equal(500);
            expect(config.redis.backoffSec).to.equal(30);
            expect(logger.warn.callCount).to.equal(5);
        });

        for (const invalid of ["abc", "-1", "1.5", "1e3", "12s", "99999999999999999999"]) {
            it(`valore non valido "${invalid}": default con warn`, () => {
                const logger = newLogger();

                const config = resolveCacheConfig(
                    { LOLLIPOP_CACHE_ASSERTION_TTL_SEC: invalid, IDP_CERT_CACHE_TTL_SEC: invalid },
                    VALID_KEY,
                    logger
                );

                expect(config.ttlSec.assertion).to.equal(900);
                expect(config.ttlSec.idpCert).to.equal(21600);
                expect(logger.warn.callCount).to.equal(2);
                expect(logger.warn.firstCall.args[0]).to.include("LOLLIPOP_CACHE_ASSERTION_TTL_SEC");
            });
        }
    });

    describe("sezione redis", () => {
        it("legge endpoint, nome del cluster, utente e regione", () => {
            const config = resolveCacheConfig(
                {
                    REDIS_ENDPOINT: " cache.serverless.eus1.cache.amazonaws.com ",
                    REDIS_SERVER_NAME: "pn-cache",
                    USER_ID_REDIS: "auth-fleet-sessions-user",
                    AWS_REGION: "eu-south-1",
                },
                VALID_KEY,
                newLogger()
            );

            expect(config.redis).to.deep.include({
                endpoint: "cache.serverless.eus1.cache.amazonaws.com",
                serverName: "pn-cache",
                userId: "auth-fleet-sessions-user",
                region: "eu-south-1",
            });
        });

        it("variabili assenti: stringhe vuote", () => {
            const config = resolveCacheConfig({}, VALID_KEY, newLogger());

            expect(config.redis).to.deep.include({ endpoint: "", serverName: "", userId: "", region: "" });
        });
    });

    it("CACHE_MODES contiene le tre modalità", () => {
        expect(CACHE_MODES).to.deep.equal({ OFF: "off", SHADOW: "shadow", ON: "on" });
    });
});
