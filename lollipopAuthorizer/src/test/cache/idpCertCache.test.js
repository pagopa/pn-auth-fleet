import chai, { expect } from "chai";
import chaiAsPromised from "chai-as-promised";
import sinon from "sinon";
import { createIdpCertCache, idpCertCache, MAX_ENTRIES } from "../../app/cache/idpCertCache.js";

chai.use(chaiAsPromised);

const TTL = 300;

function newClock(start = 1_000_000) {
    const clock = { ms: start };
    clock.now = () => clock.ms;
    clock.advanceSec = (sec) => {
        clock.ms += sec * 1000;
    };
    return clock;
}

function newLogger() {
    return { info: sinon.spy() };
}

function loggedLines(logger) {
    return logger.info.getCalls().map((call) => JSON.parse(call.args[0]));
}

// Loader che conta le chiamate; ogni chiamata produce un oggetto nuovo.
function newLoader(text = "<xml/>", { storable } = {}) {
    const loader = sinon.spy(async () => {
        const result = { value: { text, n: loader.callCount }, text };
        if (storable !== undefined) {
            result.storable = storable;
        }
        return result;
    });
    return loader;
}

describe("cache/idpCertCache", () => {
    let clock;
    let logger;

    beforeEach(() => {
        clock = newClock();
        logger = newLogger();
    });

    function newCache(mode, options = {}) {
        return createIdpCertCache({ mode, now: clock.now, logger, ...options });
    }

    describe("off (scenario 25b)", () => {
        it("chiama sempre il loader, non scrive la mappa e non logga", async () => {
            const cache = newCache("off");
            const loader = newLoader();

            const first = await cache.getOrLoad("spid", TTL, loader);
            const second = await cache.getOrLoad("spid", TTL, loader);

            expect(loader.callCount).to.equal(2);
            expect(first).to.not.equal(second);
            expect(cache.size()).to.equal(0);
            expect(logger.info.called).to.be.false;
        });

        it("modalità assente o sconosciuta: come off", async () => {
            for (const cache of [createIdpCertCache({ now: clock.now, logger }), newCache("ON"), newCache(undefined)]) {
                const loader = newLoader();
                await cache.getOrLoad("spid", TTL, loader);
                await cache.getOrLoad("spid", TTL, loader);
                expect(loader.callCount).to.equal(2);
                expect(cache.size()).to.equal(0);
            }
            expect(logger.info.called).to.be.false;
        });

        it("l'istanza di default usa la modalità di cacheConfig: off nei test", async () => {
            const loader = newLoader();
            await idpCertCache.getOrLoad("spid", TTL, loader);
            await idpCertCache.getOrLoad("spid", TTL, loader);
            expect(loader.callCount).to.equal(2);
            expect(idpCertCache.size()).to.equal(0);
        });
    });

    for (const mode of ["shadow", "on"]) {
        describe(`${mode}: TTL non positivo (scenario 25b)`, () => {
            for (const ttlSec of [0, -1, undefined, NaN]) {
                it(`TTL ${ttlSec}: come off`, async () => {
                    const cache = newCache(mode);
                    const loader = newLoader();

                    await cache.getOrLoad("spid:latest", ttlSec, loader);
                    await cache.getOrLoad("spid:latest", ttlSec, loader);

                    expect(loader.callCount).to.equal(2);
                    expect(cache.size()).to.equal(0);
                    expect(logger.info.called).to.be.false;
                });
            }
        });
    }

    describe("on (scenari 25 e 26)", () => {
        it("prima lettura: miss con bytes; seconda: hit con lo stesso oggetto, senza loader", async () => {
            const cache = newCache("on");
            const loader = newLoader("àbc");

            const first = await cache.getOrLoad("spid:1700000000", TTL, loader);
            const second = await cache.getOrLoad("spid:1700000000", TTL, loader);

            expect(loader.callCount).to.equal(1);
            expect(second).to.equal(first);
            expect(loggedLines(logger)).to.deep.equal([
                { event: "IdpCertCache", key: "spid:1700000000", kind: "tag", mode: "on", outcome: "miss", bytes: 4 },
                { event: "IdpCertCache", key: "spid:1700000000", kind: "tag", mode: "on", outcome: "hit" },
            ]);
        });

        it("la voce vale fino a TTL escluso, poi si riscarica", async () => {
            const cache = newCache("on");
            const loader = newLoader();

            await cache.getOrLoad("cie:latest", TTL, loader);
            clock.advanceSec(TTL - 1);
            await cache.getOrLoad("cie:latest", TTL, loader);
            expect(loader.callCount).to.equal(1);

            clock.advanceSec(1);
            await cache.getOrLoad("cie:latest", TTL, loader);
            expect(loader.callCount).to.equal(2);
            expect(loggedLines(logger).map((line) => line.outcome)).to.deep.equal(["miss", "hit", "miss"]);
        });

        it("chiavi diverse, voci diverse", async () => {
            const cache = newCache("on");
            const loader = newLoader();

            await cache.getOrLoad("spid", TTL, loader);
            await cache.getOrLoad("cie", TTL, loader);
            await cache.getOrLoad("spid:latest", TTL, loader);

            expect(loader.callCount).to.equal(3);
            expect(cache.size()).to.equal(3);
        });

        it("errore del loader: si propaga e non scrive nulla", async () => {
            const cache = newCache("on");
            const failing = sinon.stub().rejects(new Error("503"));

            await expect(cache.getOrLoad("spid", TTL, failing)).to.be.rejectedWith("503");
            expect(cache.size()).to.equal(0);
            expect(logger.info.called).to.be.false;

            const loader = newLoader();
            await cache.getOrLoad("spid", TTL, loader);
            expect(loader.callCount).to.equal(1);
        });

        it("voce scaduta ed errore del loader: errore, la copia scaduta non si usa", async () => {
            const cache = newCache("on");
            await cache.getOrLoad("spid:latest", TTL, newLoader());
            clock.advanceSec(TTL);

            await expect(cache.getOrLoad("spid:latest", TTL, sinon.stub().rejects(new Error("timeout"))))
                .to.be.rejectedWith("timeout");
        });

        it("storable false: dato restituito ma non salvato, la lettura successiva riscarica", async () => {
            const cache = newCache("on");
            const empty = newLoader("", { storable: false });

            const value = await cache.getOrLoad("spid:1700000000", TTL, empty);
            await cache.getOrLoad("spid:1700000000", TTL, empty);

            expect(value).to.deep.equal({ text: "", n: 1 });
            expect(empty.callCount).to.equal(2);
            expect(cache.size()).to.equal(0);
            expect(loggedLines(logger)[0]).to.deep.equal({
                event: "IdpCertCache", key: "spid:1700000000", kind: "tag", mode: "on", outcome: "not_stored", bytes: 0,
            });
        });
    });

    describe("shadow (scenario 46)", () => {
        it("scarica sempre e restituisce il dato scaricato: no_copy, match, mismatch", async () => {
            const cache = newCache("shadow");
            const loader = newLoader("v1");

            const first = await cache.getOrLoad("spid", TTL, loader);
            const second = await cache.getOrLoad("spid", TTL, loader);
            const changed = await cache.getOrLoad("spid", TTL, newLoader("v2"));

            expect(loader.callCount).to.equal(2);
            expect(second).to.not.equal(first);
            expect(second).to.deep.equal({ text: "v1", n: 2 });
            expect(changed).to.deep.equal({ text: "v2", n: 1 });
            expect(loggedLines(logger)).to.deep.equal([
                { event: "IdpCertCache", key: "spid", kind: "taglist", mode: "shadow", outcome: "no_copy", bytes: 2 },
                { event: "IdpCertCache", key: "spid", kind: "taglist", mode: "shadow", outcome: "match", bytes: 2 },
                { event: "IdpCertCache", key: "spid", kind: "taglist", mode: "shadow", outcome: "mismatch", bytes: 2 },
            ]);
        });

        it("la copia si aggiorna: dopo un mismatch il nuovo testo dà match", async () => {
            const cache = newCache("shadow");

            await cache.getOrLoad("cie:latest", TTL, newLoader("v1"));
            await cache.getOrLoad("cie:latest", TTL, newLoader("v2"));
            await cache.getOrLoad("cie:latest", TTL, newLoader("v2"));

            expect(loggedLines(logger).map((line) => line.outcome)).to.deep.equal(["no_copy", "mismatch", "match"]);
        });

        it("copia scaduta: no_copy", async () => {
            const cache = newCache("shadow");

            await cache.getOrLoad("spid:1600000000", TTL, newLoader("v1"));
            clock.advanceSec(TTL);
            await cache.getOrLoad("spid:1600000000", TTL, newLoader("v1"));

            expect(loggedLines(logger).map((line) => line.outcome)).to.deep.equal(["no_copy", "no_copy"]);
        });

        it("la voce conserva il dato, come in on", async () => {
            const cache = newCache("shadow");
            await cache.getOrLoad("spid", TTL, newLoader());
            expect(cache.size()).to.equal(1);
        });

        it("storable false: la copia valida resta quella di prima", async () => {
            const cache = newCache("shadow");

            await cache.getOrLoad("spid:latest", TTL, newLoader("v1"));
            await cache.getOrLoad("spid:latest", TTL, newLoader("", { storable: false }));
            await cache.getOrLoad("spid:latest", TTL, newLoader("v1"));

            expect(loggedLines(logger).map((line) => line.outcome)).to.deep.equal(["no_copy", "not_stored", "match"]);
        });

        it("errore del loader: si propaga, la copia resta", async () => {
            const cache = newCache("shadow");

            await cache.getOrLoad("spid", TTL, newLoader("v1"));
            await expect(cache.getOrLoad("spid", TTL, sinon.stub().rejects(new Error("503")))).to.be.rejected;
            await cache.getOrLoad("spid", TTL, newLoader("v1"));

            expect(loggedLines(logger).map((line) => line.outcome)).to.deep.equal(["no_copy", "match"]);
        });
    });

    describe("limite di voci", () => {
        it(`limite di default: ${MAX_ENTRIES} voci`, async () => {
            const cache = newCache("on");
            for (let i = 0; i < MAX_ENTRIES + 5; i++) {
                await cache.getOrLoad(`spid:${1600000000 + i}`, TTL, newLoader());
            }
            expect(cache.size()).to.equal(MAX_ENTRIES);
        });

        it("oltre il limite si toglie la voce usata meno di recente", async () => {
            const cache = newCache("on", { maxEntries: 3 });
            const loaders = { a: newLoader(), b: newLoader(), c: newLoader(), d: newLoader() };

            await cache.getOrLoad("spid:a", TTL, loaders.a);
            await cache.getOrLoad("spid:b", TTL, loaders.b);
            await cache.getOrLoad("spid:c", TTL, loaders.c);
            await cache.getOrLoad("spid:a", TTL, loaders.a); // hit: a diventa la più recente
            await cache.getOrLoad("spid:d", TTL, loaders.d); // toglie b

            expect(cache.size()).to.equal(3);
            await cache.getOrLoad("spid:a", TTL, loaders.a);
            await cache.getOrLoad("spid:c", TTL, loaders.c);
            await cache.getOrLoad("spid:d", TTL, loaders.d);
            expect([loaders.a, loaders.c, loaders.d].map((loader) => loader.callCount)).to.deep.equal([1, 1, 1]);

            await cache.getOrLoad("spid:b", TTL, loaders.b);
            expect(loaders.b.callCount).to.equal(2);
        });

        it("a ogni scrittura si tolgono le voci scadute", async () => {
            const cache = newCache("on");

            await cache.getOrLoad("spid:latest", 1, newLoader());
            await cache.getOrLoad("spid:1700000000", TTL, newLoader());
            clock.advanceSec(1);
            expect(cache.size()).to.equal(2);

            await cache.getOrLoad("cie", TTL, newLoader());
            expect(cache.size()).to.equal(2);
        });

        it("in shadow vale lo stesso limite", async () => {
            const cache = newCache("shadow", { maxEntries: 2 });
            for (const key of ["spid", "cie", "spid:latest"]) {
                await cache.getOrLoad(key, TTL, newLoader());
            }
            expect(cache.size()).to.equal(2);
        });
    });

    describe("log", () => {
        it("tipo di voce dalla chiave: taglist, latest, tag", async () => {
            const cache = newCache("on");
            for (const key of ["spid", "cie", "spid:latest", "cie:latest", "spid:1700000000", "cie:1700000000"]) {
                await cache.getOrLoad(key, TTL, newLoader());
            }
            expect(loggedLines(logger).map((line) => line.kind)).to.deep.equal([
                "taglist", "taglist", "latest", "latest", "tag", "tag",
            ]);
        });

        it("solo event, key, kind, mode, outcome e, al download, bytes", async () => {
            const cache = newCache("on");
            await cache.getOrLoad("spid", TTL, newLoader("segreto"));
            await cache.getOrLoad("spid", TTL, newLoader("segreto"));

            const [miss, hit] = logger.info.getCalls().map((call) => call.args[0]);
            expect(Object.keys(JSON.parse(miss))).to.deep.equal(["event", "key", "kind", "mode", "outcome", "bytes"]);
            expect(Object.keys(JSON.parse(hit))).to.deep.equal(["event", "key", "kind", "mode", "outcome"]);
            expect(miss + hit).to.not.include("segreto");
        });
    });

    it("clear svuota la mappa", async () => {
        const cache = newCache("on");
        await cache.getOrLoad("spid", TTL, newLoader());
        cache.clear();
        expect(cache.size()).to.equal(0);
    });
});
