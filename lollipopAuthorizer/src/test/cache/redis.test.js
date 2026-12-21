import { expect } from "chai";
import sinon from "sinon";
import esmock from "esmock";

const MODULE_PATH = "../../app/cache/redis.js";
const KEY_PREFIX = "pn-session::lollipop::";
const KEY_A = `${KEY_PREFIX}assertion::v1::thumbprint-abcdef0123456789`;
const KEY_B = `${KEY_PREFIX}cxid::v1::hmac-0123456789abcdef`;

class ErrorReply extends Error {}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe("cache/redis", () => {
    let cacheGet;
    let cacheSet;
    let handler;
    let warn;

    // Il modulo si carica una volta sola; RedisHandler delega agli stub del test corrente.
    // esmock.strict non carica il vero pn-auth-common, che importa tutto l'SDK AWS
    // e a freddo supera il timeout di 3 s dello script test.
    before(async () => {
        const RedisHandler = {
            connectRedis: (...args) => handler.connectRedis(...args),
            disconnectRedis: (...args) => handler.disconnectRedis(...args),
            get: (...args) => handler.get(...args),
            set: (...args) => handler.set(...args),
        };
        ({ cacheGet, cacheSet } = await esmock.strict(MODULE_PATH, {
            "pn-auth-common": { default: { RedisHandler }, RedisHandler },
        }));
    });

    beforeEach(() => {
        handler = {
            connectRedis: sinon.stub().resolves(),
            disconnectRedis: sinon.stub().resolves(),
            get: sinon.stub().resolves(null),
            set: sinon.stub().resolves(),
        };
        warn = sinon.stub(console, "warn");
    });

    afterEach(() => {
        sinon.restore();
    });

    function loggedWarnings() {
        return warn.getCalls().map((call) => call.args.join(" ")).join("\n");
    }

    describe("cacheGet", () => {
        it("legge più chiavi con una sola connessione e restituisce un esito per chiave", async () => {
            handler.get.withArgs(KEY_A).resolves('{"v":1}');
            handler.get.withArgs(KEY_B).resolves(null);

            const results = await cacheGet([KEY_A, KEY_B]);

            expect(results).to.deep.equal([{ status: "hit", value: '{"v":1}' }, { status: "miss" }]);
            expect(handler.connectRedis.calledOnce).to.be.true;
            expect(handler.disconnectRedis.calledOnce).to.be.true;
            expect(handler.get.calledBefore(handler.disconnectRedis)).to.be.true;
        });

        it("le GET della stessa fase partono in parallelo", async () => {
            const first = deferred();
            const second = deferred();
            handler.get.withArgs(KEY_A).returns(first.promise);
            handler.get.withArgs(KEY_B).returns(second.promise);

            const pending = cacheGet([KEY_A, KEY_B]);
            await new Promise((resolve) => setImmediate(resolve));

            expect(handler.get.calledTwice, "entrambe le GET avviate prima delle risposte").to.be.true;
            first.resolve(null);
            second.resolve("x");
            expect(await pending).to.deep.equal([{ status: "miss" }, { status: "hit", value: "x" }]);
        });

        it("stringa vuota: hit con valore vuoto", async () => {
            handler.get.resolves("");

            expect(await cacheGet([KEY_A])).to.deep.equal([{ status: "hit", value: "" }]);
        });

        it("errore di connessione: esito connect/error per ogni chiave, nessuna disconnessione", async () => {
            handler.connectRedis.rejects(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));

            const results = await cacheGet([KEY_A, KEY_B]);

            expect(results).to.deep.equal([
                { status: "error", op: "connect", reason: "error" },
                { status: "error", op: "connect", reason: "error" },
            ]);
            expect(handler.get.called).to.be.false;
            expect(handler.disconnectRedis.called).to.be.false;
            expect(loggedWarnings()).to.include("ECONNREFUSED");
        });

        it("connectRedis che solleva in modo sincrono: esito connect/error", async () => {
            handler.connectRedis = sinon.stub().throws(new TypeError("boom"));

            expect(await cacheGet([KEY_A])).to.deep.equal([{ status: "error", op: "connect", reason: "error" }]);
        });

        it("errore di una GET: esito get/error solo per quella chiave, connessione chiusa", async () => {
            handler.get.withArgs(KEY_A).rejects(new Error("Socket closed unexpectedly"));
            handler.get.withArgs(KEY_B).resolves("v");

            const results = await cacheGet([KEY_A, KEY_B]);

            expect(results).to.deep.equal([{ status: "error", op: "get", reason: "error" }, { status: "hit", value: "v" }]);
            expect(handler.disconnectRedis.calledOnce).to.be.true;
        });

        it("errore di disconnessione: esiti invariati, solo un warn", async () => {
            handler.get.resolves("v");
            handler.disconnectRedis.rejects(new TypeError("Cannot read properties of null (reading 'disconnect')"));

            expect(await cacheGet([KEY_A])).to.deep.equal([{ status: "hit", value: "v" }]);
            expect(loggedWarnings()).to.include("Disconnection failed");
        });

        it("i log degli errori non contengono la chiave", async () => {
            handler.get.rejects(new ErrorReply(`NOPERM No permissions to access the '${KEY_A}' key`));

            await cacheGet([KEY_A]);

            expect(loggedWarnings()).to.include("ErrorReply NOPERM");
            expect(loggedWarnings()).to.not.include(KEY_A);
        });

        for (const key of ["other::key", KEY_PREFIX, undefined, null, 42]) {
            it(`chiave non valida ${String(key)}: invalid_argument senza connettersi`, async () => {
                expect(await cacheGet([key])).to.deep.equal([{ status: "error", op: "get", reason: "invalid_argument" }]);
                expect(handler.connectRedis.called).to.be.false;
            });
        }

        it("chiavi valide e non valide: si connette solo per le valide, l'ordine resta", async () => {
            handler.get.resolves("v");

            const results = await cacheGet(["other::key", KEY_A]);

            expect(results).to.deep.equal([
                { status: "error", op: "get", reason: "invalid_argument" },
                { status: "hit", value: "v" },
            ]);
            expect(handler.get.calledOnceWithExactly(KEY_A)).to.be.true;
            expect(loggedWarnings()).to.not.include("other::key");
        });

        it("elenco vuoto: nessuna connessione", async () => {
            expect(await cacheGet([])).to.deep.equal([]);
            expect(handler.connectRedis.called).to.be.false;
        });

        it("argomento che non è un array: elenco vuoto e warn, senza eccezioni", async () => {
            expect(await cacheGet(KEY_A)).to.deep.equal([]);
            expect(handler.connectRedis.called).to.be.false;
            expect(loggedWarnings()).to.include("not an array");
        });
    });

    describe("cacheSet", () => {
        it("scrive più voci con una sola connessione, sempre con EX", async () => {
            const results = await cacheSet([
                { key: KEY_A, value: '{"v":1}', ttlSec: 900 },
                { key: KEY_B, value: "cx-1", ttlSec: 3600 },
            ]);

            expect(results).to.deep.equal([{ status: "ok" }, { status: "ok" }]);
            expect(handler.connectRedis.calledOnce).to.be.true;
            expect(handler.set.firstCall.args).to.deep.equal([KEY_A, '{"v":1}', { EX: 900 }]);
            expect(handler.set.secondCall.args).to.deep.equal([KEY_B, "cx-1", { EX: 3600 }]);
            expect(handler.disconnectRedis.calledOnce).to.be.true;
        });

        it("errore di una SET: esito set/error solo per quella voce", async () => {
            handler.set.withArgs(KEY_A).rejects(new Error("Socket closed unexpectedly"));

            const results = await cacheSet([
                { key: KEY_A, value: "a", ttlSec: 60 },
                { key: KEY_B, value: "b", ttlSec: 60 },
            ]);

            expect(results).to.deep.equal([{ status: "error", op: "set", reason: "error" }, { status: "ok" }]);
        });

        it("errore di connessione: esito connect/error", async () => {
            handler.connectRedis.rejects(new Error("WRONGPASS"));

            expect(await cacheSet([{ key: KEY_A, value: "a", ttlSec: 60 }])).to.deep.equal([
                { status: "error", op: "connect", reason: "error" },
            ]);
        });

        for (const [title, entry] of [
            ["TTL 0", { key: KEY_A, value: "{}", ttlSec: 0 }],
            ["TTL negativo", { key: KEY_A, value: "{}", ttlSec: -5 }],
            ["TTL non intero", { key: KEY_A, value: "{}", ttlSec: 1.5 }],
            ["TTL stringa", { key: KEY_A, value: "{}", ttlSec: "60" }],
            ["TTL assente", { key: KEY_A, value: "{}" }],
            ["chiave fuori prefisso", { key: "pn-session::other::x", value: "{}", ttlSec: 60 }],
            ["chiave uguale al solo prefisso", { key: KEY_PREFIX, value: "{}", ttlSec: 60 }],
            ["valore non stringa", { key: KEY_A, value: { v: 1 }, ttlSec: 60 }],
            ["voce null", null],
        ]) {
            it(`rifiuta ${title} senza connettersi`, async () => {
                expect(await cacheSet([entry])).to.deep.equal([{ status: "error", op: "set", reason: "invalid_argument" }]);
                expect(handler.connectRedis.called).to.be.false;
            });
        }
    });

    describe("fasi concorrenti", () => {
        it("una fase parte solo dopo che la precedente ha chiuso la connessione", async () => {
            const slowGet = deferred();
            handler.get.returns(slowGet.promise);

            const getPhase = cacheGet([KEY_A]);
            const setPhase = cacheSet([{ key: KEY_B, value: "b", ttlSec: 60 }]);
            await new Promise((resolve) => setImmediate(resolve));

            expect(handler.connectRedis.calledOnce, "la SET aspetta la fine della GET").to.be.true;
            expect(handler.set.called).to.be.false;

            slowGet.resolve("a");
            expect(await getPhase).to.deep.equal([{ status: "hit", value: "a" }]);
            expect(await setPhase).to.deep.equal([{ status: "ok" }]);
            expect(handler.connectRedis.calledTwice).to.be.true;
            expect(handler.disconnectRedis.firstCall.calledBefore(handler.connectRedis.secondCall)).to.be.true;
        });

        it("una fase fallita non blocca la successiva", async () => {
            handler.connectRedis.onFirstCall().rejects(new Error("connect ETIMEDOUT"));
            handler.get.resolves("v");

            const failed = cacheGet([KEY_A]);
            const next = cacheGet([KEY_B]);

            expect(await failed).to.deep.equal([{ status: "error", op: "connect", reason: "error" }]);
            expect(await next).to.deep.equal([{ status: "hit", value: "v" }]);
        });
    });
});
