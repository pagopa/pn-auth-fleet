import chai, { expect } from "chai";
import chaiAsPromised from "chai-as-promised";
import esmock from "esmock";
import sinon from "sinon";
import xml2js from "xml2js";
import IdpCertClient from "../app/openapiImpl/idp/client/idpCertClient.js";
import { createIdpCertCache } from "../app/cache/idpCertCache.js";
import {
    FakeIdpKeysApi,
    SPID_ENTITY_A,
    SPID_ENTITY_B,
    CIE_ENTITY,
    TAGS,
    INSTANT_NUMERIC_TAGS,
    INSTANT_LATEST,
    certFor,
    spidXml,
    cieXml,
    apiError,
    flush,
} from "./fileTest/idpKeysFake.js";

chai.use(chaiAsPromised);

const CLIENT_PATH = "../app/openapiImpl/idp/client/idpCertClient.js";
const CACHE_PATH = "../app/cache/idpCertCache.js";
const CONFIG_PATH = "../app/cache/cacheConfig.js";

const UNKNOWN_ENTITY = "https://unknown.example.it";
const MISSING_IDPSSO = "La struttura XML parsata è inattesa in quanto manca il tag IDPSSODescriptor";
const IDP_CERT_DATA_NOT_FOUND = "IDP_CERT_DATA_RETRIEVING_ERROR";

function newClient(ClientClass, api) {
    const client = new ClientClass({}, {});
    client.defaultApi = api;
    return client;
}

function summary(listCertData) {
    return listCertData.map((certData) => [certData.tag, certData.entityId, certData.certData]);
}

// Metadata ben formati da cui unpackNestedSignature non estrae certificati di firma
const IDPSSO_BLOCK = /<(md:)?IDPSSODescriptor[\s\S]*?<\/(md:)?IDPSSODescriptor>/;
const withoutIdpsso = (xml) => xml.replace(new RegExp(IDPSSO_BLOCK, "g"), "");
const encryptionKeysOnly = (xml) => xml.replaceAll('use="signing"', 'use="encryption"');

async function rejection(promise) {
    try {
        await promise;
    } catch (e) {
        return e;
    }
    throw new Error("expected a rejection");
}

describe("IdpCertClient - lista dei tag e processCertTags, caratterizzazione (cache off)", () => {
    let api;
    let client;

    beforeEach(() => {
        api = new FakeIdpKeysApi();
        client = newClient(IdpCertClient, api);
    });

    it("getSPIDTagList: i due tag numerici attorno all'instant", async () => {
        expect(await client.getSPIDTagList(INSTANT_NUMERIC_TAGS)).to.deep.equal(["1700000000", "1600000000"]);
    });

    it("getSPIDTagList: latest e l'ultimo tag numerico", async () => {
        expect(await client.getSPIDTagList(INSTANT_LATEST)).to.deep.equal(["latest", "1700000000"]);
    });

    it("getCIETagList: stessi criteri", async () => {
        expect(await client.getCIETagList(INSTANT_NUMERIC_TAGS)).to.deep.equal(["1700000000", "1600000000"]);
        expect(await client.getCIETagList(INSTANT_LATEST)).to.deep.equal(["latest", "1700000000"]);
    });

    it("getSPIDTagList: errore dell'API propagato senza conversione", async () => {
        const error = apiError();
        api.errors.set("spid", error);
        expect(await rejection(client.getSPIDTagList(INSTANT_LATEST))).to.equal(error);
    });

    it("getCIETagList: risposta che non è un array", async () => {
        api.cieTags = { not: "an array" };
        await expect(client.getCIETagList(INSTANT_LATEST))
            .to.be.rejectedWith("La risposta API per i tag CIE non è un Array valido.");
    });

    it("getListCertData SPID: un certData per tag, nell'ordine della lista", async () => {
        const result = await client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);

        expect(summary(result)).to.deep.equal([
            ["1700000000", SPID_ENTITY_A, [certFor("spid", "1700000000", SPID_ENTITY_A)]],
            ["1600000000", SPID_ENTITY_A, [certFor("spid", "1600000000", SPID_ENTITY_A)]],
        ]);
        expect(api.calls).to.deep.equal(["spid", "spid:1700000000", "spid:1600000000"]);
    });

    it("getListCertData CIE: latest e tag numerico", async () => {
        const result = await client.getListCertData(CIE_ENTITY, INSTANT_LATEST);

        expect(summary(result)).to.deep.equal([
            ["latest", CIE_ENTITY, [certFor("cie", "latest", CIE_ENTITY)]],
            ["1700000000", CIE_ENTITY, [certFor("cie", "1700000000", CIE_ENTITY)]],
        ]);
        expect(api.calls).to.deep.equal(["cie", "cie:latest", "cie:1700000000"]);
    });

    it("errore dell'API su un tag: CertDataNotFoundException, poi IDP_CERT_DATA_RETRIEVING_ERROR", async () => {
        api.errors.set("spid:1600000000", apiError());

        const inner = await rejection(client.processCertTags(["1700000000", "1600000000"], SPID_ENTITY_A, "SPIDCertData"));
        expect(inner.name).to.equal("CertDataNotFoundException");
        expect(inner.errorCode).to.include("for tag 1600000000");

        const outer = await rejection(client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS));
        expect(outer.name).to.equal("ErrorRetrievingIdpCertDataException");
        expect(outer.errorCode).to.equal(IDP_CERT_DATA_NOT_FOUND);
    });

    it("entityId assente nel metadata: l'errore di unpackNestedSignature passa senza conversione", async () => {
        const error = await rejection(client.getListCertData(UNKNOWN_ENTITY, INSTANT_NUMERIC_TAGS));

        expect(error.name).to.equal("ErrorRetrievingIdpCertDataException");
        expect(error.errorCode).to.equal(MISSING_IDPSSO);
    });

    it("due tag in errore di tipo diverso: l'errore è quello del primo tag", async () => {
        api.xml.spid = (tag) => spidXml(tag, tag === "1700000000" ? [SPID_ENTITY_B] : [SPID_ENTITY_A]);
        api.errors.set("spid:1600000000", apiError());
        const unpackFirst = await rejection(client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS));
        expect(unpackFirst.errorCode).to.equal(MISSING_IDPSSO);

        api.errors.clear();
        api.xml.spid = (tag) => spidXml(tag, tag === "1600000000" ? [SPID_ENTITY_B] : [SPID_ENTITY_A]);
        api.errors.set("spid:1700000000", apiError());
        const apiFirst = await rejection(client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS));
        expect(apiFirst.errorCode).to.equal(IDP_CERT_DATA_NOT_FOUND);
    });
});

describe("IdpCertClient - download dei tag in parallelo (scenario 29)", () => {
    const FIRST = "spid:1700000000";
    const SECOND = "spid:1600000000";
    let api;
    let client;

    beforeEach(() => {
        api = new FakeIdpKeysApi();
        api.held = new Set([FIRST, SECOND]);
        client = newClient(IdpCertClient, api);
    });

    it("i download dei due tag partono prima di qualunque risposta", async () => {
        const pending = client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);
        await flush();

        expect(api.calls).to.deep.equal(["spid", FIRST, SECOND]);
        api.release(FIRST);
        api.release(SECOND);
        expect(await pending).to.have.length(2);
    });

    it("risposte in ordine inverso: risultati nell'ordine della lista", async () => {
        const pending = client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);
        await flush();
        api.release(SECOND);
        await flush();
        api.release(FIRST);

        expect((await pending).map((certData) => certData.tag)).to.deep.equal(["1700000000", "1600000000"]);
    });

    it("due errori di tipo diverso, risposta del secondo tag per prima: l'errore è del primo tag", async () => {
        api.xml.spid = (tag) => spidXml(tag, tag === "1700000000" ? [SPID_ENTITY_B] : [SPID_ENTITY_A]);
        api.errors.set(SECOND, apiError());
        let pending = client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);
        await flush();
        api.release(SECOND);
        await flush();
        api.release(FIRST);
        expect((await rejection(pending)).errorCode).to.equal(MISSING_IDPSSO);

        api.errors.clear();
        api.xml.spid = (tag) => spidXml(tag, tag === "1600000000" ? [SPID_ENTITY_B] : [SPID_ENTITY_A]);
        api.errors.set(FIRST, apiError());
        pending = client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);
        await flush();
        api.release(SECOND);
        await flush();
        api.release(FIRST);
        expect((await rejection(pending)).errorCode).to.equal(IDP_CERT_DATA_NOT_FOUND);
    });

    it("primo tag in errore: errore subito, senza attendere il secondo", async () => {
        api.errors.set(FIRST, apiError());
        const pending = client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);
        await flush();
        api.release(FIRST);

        expect((await rejection(pending)).errorCode).to.equal(IDP_CERT_DATA_NOT_FOUND);
        api.release(SECOND);
        await flush();
    });
});

describe("IdpCertClient - cache IdP (WI-3)", () => {
    const ttlSec = {};
    const returned = [];
    let CachedIdpCertClient;
    let cache;
    let clock;
    let logger;
    let api;
    let client;

    // Il client si carica una volta sola; la cache delega all'istanza del test corrente
    // e registra i valori restituiti, per controllare il contenuto delle voci.
    before(async () => {
        const idpCertCache = {
            getOrLoad: async (...args) => {
                const value = await cache.getOrLoad(...args);
                returned.push({ key: args[0], value });
                return value;
            },
        };
        ({ default: CachedIdpCertClient } = await esmock(CLIENT_PATH, {
            [CACHE_PATH]: { idpCertCache },
            [CONFIG_PATH]: { cacheConfig: { ttlSec } },
        }));
    });

    function useCache(mode) {
        cache = createIdpCertCache({ mode, now: () => clock, logger });
    }

    function outcomes() {
        return logger.info.getCalls().map((call) => {
            const line = JSON.parse(call.args[0]);
            return `${line.key} ${line.outcome}`;
        });
    }

    function lastValue(key) {
        return returned.filter((entry) => entry.key === key).at(-1).value;
    }

    beforeEach(() => {
        Object.assign(ttlSec, { idpTaglist: 300, idpCert: 21600, idpCertLatest: 300 });
        returned.length = 0;
        clock = 1_000_000;
        logger = { info: sinon.spy() };
        useCache("on");
        api = new FakeIdpKeysApi();
        client = newClient(CachedIdpCertClient, api);
    });

    describe("on", () => {
        it("due validazioni dello stesso IdP SPID: tre chiamate alla prima, nessuna alla seconda (scenario 25)", async () => {
            const first = await client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);
            expect(api.calls).to.deep.equal(["spid", "spid:1700000000", "spid:1600000000"]);

            const second = await newClient(CachedIdpCertClient, api).getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);
            expect(api.calls).to.have.length(3);
            expect(summary(second)).to.deep.equal(summary(first));
            expect(outcomes()).to.deep.equal([
                "spid miss", "spid:1700000000 miss", "spid:1600000000 miss",
                "spid hit", "spid:1700000000 hit", "spid:1600000000 hit",
            ]);
        });

        it("due validazioni CIE: stesso comportamento", async () => {
            await client.getListCertData(CIE_ENTITY, INSTANT_LATEST);
            const second = await client.getListCertData(CIE_ENTITY, INSTANT_LATEST);

            expect(api.calls).to.deep.equal(["cie", "cie:latest", "cie:1700000000"]);
            expect(summary(second)[0]).to.deep.equal(["latest", CIE_ENTITY, [certFor("cie", "latest", CIE_ENTITY)]]);
        });

        it("due entityId sullo stesso tag: un solo download, a ciascuno i propri certificati", async () => {
            await client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);
            const other = await client.getListCertData(SPID_ENTITY_B, INSTANT_NUMERIC_TAGS);

            expect(api.calls).to.have.length(3);
            expect(summary(other)).to.deep.equal([
                ["1700000000", SPID_ENTITY_B, [certFor("spid", "1700000000", SPID_ENTITY_B)]],
                ["1600000000", SPID_ENTITY_B, [certFor("spid", "1600000000", SPID_ENTITY_B)]],
            ]);
        });

        it("entityId assente: stesso errore a ogni chiamata, senza nuovi download", async () => {
            const first = await rejection(client.getListCertData(UNKNOWN_ENTITY, INSTANT_NUMERIC_TAGS));
            const second = await rejection(client.getListCertData(UNKNOWN_ENTITY, INSTANT_NUMERIC_TAGS));

            expect([first.errorCode, second.errorCode]).to.deep.equal([MISSING_IDPSSO, MISSING_IDPSSO]);
            expect(api.calls).to.have.length(3);
        });

        it("dopo 300 s si riscaricano lista e latest, non il tag numerico (scenario 26)", async () => {
            await client.getListCertData(SPID_ENTITY_A, INSTANT_LATEST);
            clock += 300 * 1000;
            api.calls.length = 0;

            const result = await client.getListCertData(SPID_ENTITY_A, INSTANT_LATEST);

            expect(api.calls).to.deep.equal(["spid", "spid:latest"]);
            expect(result.map((certData) => certData.tag)).to.deep.equal(["latest", "1700000000"]);
        });

        it("ogni voce usa il proprio TTL", async () => {
            Object.assign(ttlSec, { idpTaglist: 1000, idpCert: 1, idpCertLatest: 1000 });
            await client.getListCertData(SPID_ENTITY_A, INSTANT_LATEST);
            clock += 1000;
            api.calls.length = 0;

            await client.getListCertData(SPID_ENTITY_A, INSTANT_LATEST);

            expect(api.calls).to.deep.equal(["spid:1700000000"]);
        });

        it("API IdP keys in errore con la cache popolata: validazione riuscita (scenario 27)", async () => {
            const first = await client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);
            for (const key of ["spid", "spid:1700000000", "spid:1600000000"]) {
                api.errors.set(key, apiError());
            }

            const second = await client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);

            expect(summary(second)).to.deep.equal(summary(first));
        });

        it("voci scadute e API in errore: stesso errore della cache spenta", async () => {
            await client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);
            clock += 21600 * 1000;
            const error = apiError();
            api.errors.set("spid", error);

            expect(await rejection(client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS))).to.equal(error);
        });

        it("lista in cache congelata e invariata dopo getTagsFromInstant (scenario 28)", async () => {
            await client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);
            await client.getListCertData(SPID_ENTITY_A, INSTANT_LATEST);
            const cached = lastValue("spid");

            expect(Object.isFrozen(cached)).to.be.true;
            expect(cached).to.deep.equal(TAGS);
            expect(api.calls.filter((call) => call === "spid")).to.have.length(1);
        });

        it("metadata in cache invariato dopo l'uso, anche se il chiamante modifica il risultato", async () => {
            const first = await client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);
            for (const certData of first) {
                certData.certData.push("ALTERED");
                certData.tag = "altered";
            }

            const second = await client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);

            expect(second[0].certData).to.deep.equal([certFor("spid", "1700000000", SPID_ENTITY_A)]);
            const fresh = await new xml2js.Parser({ explicitArray: false }).parseStringPromise(spidXml("1700000000"));
            expect(lastValue("spid:1700000000")).to.deep.equal(fresh);
        });

        it("metadata vuoto: stesso errore della cache spenta e nessuna voce, si riscarica", async () => {
            api.xml.spid = (tag) => (tag === "1600000000" ? "" : spidXml(tag));
            const offClient = newClient(IdpCertClient, api);
            const expected = await rejection(offClient.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS));
            api.calls.length = 0;

            const first = await rejection(client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS));
            const second = await rejection(client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS));

            expect([first.name, first.message]).to.deep.equal([expected.name, expected.message]);
            expect(second.message).to.equal(expected.message);
            expect(api.count("spid:1600000000")).to.equal(2);
            expect(outcomes()).to.include("spid:1600000000 not_stored");
        });

        it("metadata senza IDPSSODescriptor: stesso errore della cache spenta, non si salva, si recupera quando l'API torna a rispondere bene", async () => {
            api.xml.spid = (tag) => (tag === "1600000000" ? withoutIdpsso(spidXml(tag)) : spidXml(tag));
            const expected = await rejection(newClient(IdpCertClient, api).getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS));
            expect(expected.errorCode).to.equal(MISSING_IDPSSO);
            api.calls.length = 0;

            const failed = await rejection(client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS));
            expect([failed.name, failed.errorCode]).to.deep.equal([expected.name, expected.errorCode]);
            expect(outcomes()).to.include("spid:1600000000 not_stored");

            api.xml.spid = (tag) => spidXml(tag);
            const recovered = await client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);
            expect(recovered[1].certData).to.deep.equal([certFor("spid", "1600000000", SPID_ENTITY_A)]);
            await client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);

            expect(api.count("spid:1600000000")).to.equal(2);
            expect(outcomes().slice(-3)).to.deep.equal(["spid hit", "spid:1700000000 hit", "spid:1600000000 hit"]);
        });

        for (const [title, body] of [["XML malformato", "<md:EntitiesDescriptor"], ["risposta senza corpo", null]]) {
            it(`${title}: IDP_CERT_DATA_RETRIEVING_ERROR come oggi, nessuna voce`, async () => {
                api.xml.spid = (tag) => (tag === "1600000000" ? body : spidXml(tag));
                api.xml.cie = (tag) => (tag === "1600000000" ? body : cieXml(tag));

                for (const entityId of [SPID_ENTITY_A, CIE_ENTITY, SPID_ENTITY_A]) {
                    const error = await rejection(client.getListCertData(entityId, INSTANT_NUMERIC_TAGS));
                    expect(error.errorCode).to.equal(IDP_CERT_DATA_NOT_FOUND);
                }

                expect(api.count("spid:1600000000")).to.equal(2);
                expect(api.count("spid:1700000000")).to.equal(1);
                expect(cache.size()).to.equal(4);
            });
        }

        it("download in parallelo anche con la cache attiva", async () => {
            api.held = new Set(["spid:1700000000", "spid:1600000000"]);
            const pending = client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);
            await flush();

            expect(api.calls).to.deep.equal(["spid", "spid:1700000000", "spid:1600000000"]);
            api.release("spid:1600000000");
            api.release("spid:1700000000");
            expect((await pending).map((certData) => certData.tag)).to.deep.equal(["1700000000", "1600000000"]);
        });
    });

    describe("off e TTL a 0 (scenario 25b)", () => {
        it("off: download a ogni validazione, mappa vuota, nessun log", async () => {
            useCache("off");

            await client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);
            await client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);

            expect(api.calls).to.have.length(6);
            expect(cache.size()).to.equal(0);
            expect(logger.info.called).to.be.false;
        });

        it("on con i tre TTL a 0: download a ogni validazione, mappa vuota", async () => {
            Object.assign(ttlSec, { idpTaglist: 0, idpCert: 0, idpCertLatest: 0 });

            await client.getListCertData(SPID_ENTITY_A, INSTANT_LATEST);
            await client.getListCertData(SPID_ENTITY_A, INSTANT_LATEST);

            expect(api.calls).to.have.length(6);
            expect(cache.size()).to.equal(0);
        });

        it("on con il solo TTL di latest a 0: latest sempre riscaricato", async () => {
            ttlSec.idpCertLatest = 0;

            await client.getListCertData(SPID_ENTITY_A, INSTANT_LATEST);
            await client.getListCertData(SPID_ENTITY_A, INSTANT_LATEST);

            expect(api.count("spid:latest")).to.equal(2);
            expect(api.count("spid:1700000000")).to.equal(1);
        });
    });

    describe("shadow (scenario 46)", () => {
        beforeEach(() => {
            useCache("shadow");
        });

        it("download a ogni validazione: no_copy alla prima, match alla seconda", async () => {
            const first = await client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);
            const second = await client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);

            expect(api.calls).to.have.length(6);
            expect(summary(second)).to.deep.equal(summary(first));
            expect(outcomes()).to.deep.equal([
                "spid no_copy", "spid:1700000000 no_copy", "spid:1600000000 no_copy",
                "spid match", "spid:1700000000 match", "spid:1600000000 match",
            ]);
        });

        it("metadata cambiato: mismatch e si usa il dato scaricato", async () => {
            await client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);
            api.xml.spid = (tag) => spidXml(tag).replace(certFor("spid", tag, SPID_ENTITY_A), `NEW|${tag}`);

            const result = await client.getListCertData(SPID_ENTITY_A, INSTANT_NUMERIC_TAGS);

            expect(result.map((certData) => certData.certData)).to.deep.equal([["NEW|1700000000"], ["NEW|1600000000"]]);
            expect(outcomes().slice(3)).to.deep.equal(["spid match", "spid:1700000000 mismatch", "spid:1600000000 mismatch"]);
        });

        it("lista con un tag in più: mismatch; stesso contenuto in altro ordine: match", async () => {
            await client.getListCertData(SPID_ENTITY_A, INSTANT_LATEST);
            api.spidTags = ["1600000000", "latest", "1700000000"];
            await client.getListCertData(SPID_ENTITY_A, INSTANT_LATEST);
            api.spidTags = [...TAGS, "1500000000"];
            await client.getListCertData(SPID_ENTITY_A, INSTANT_LATEST);

            expect(outcomes().filter((line) => line.startsWith("spid "))).to.deep.equal([
                "spid no_copy", "spid match", "spid mismatch",
            ]);
        });
    });

    describe("loader", () => {
        it("lista dei tag vuota: si usa come oggi ma non si salva", async () => {
            api.spidTags = [];
            api.cieTags = [];
            for (const entry of [await client.loadSPIDTagList(), await client.loadCIETagList()]) {
                expect(entry).to.deep.equal({ value: [], text: "[]", storable: false });
                expect(Object.isFrozen(entry.value)).to.be.true;
            }
        });

        it("metadata CIE e SPID validi: si salvano; XML di altro tipo: no", async () => {
            expect((await client.loadSPIDMetadata("latest")).storable).to.be.true;
            expect((await client.loadCIEMetadata("latest")).storable).to.be.true;

            api.xml.spid = () => "<html><body>maintenance</body></html>";
            api.xml.cie = () => '<md:EntitiesDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata"/>';
            expect((await client.loadSPIDMetadata("latest")).storable).to.be.false;
            expect((await client.loadCIEMetadata("latest")).storable).to.be.false;
        });

        for (const [title, unusable] of [["senza IDPSSODescriptor", withoutIdpsso], ["con le sole chiavi di cifratura", encryptionKeysOnly]]) {
            it(`metadata CIE e SPID ${title}: non si salvano`, async () => {
                api.xml.spid = (tag) => unusable(spidXml(tag));
                api.xml.cie = (tag) => unusable(cieXml(tag));
                expect((await client.loadSPIDMetadata("latest")).storable).to.be.false;
                expect((await client.loadCIEMetadata("latest")).storable).to.be.false;
            });
        }

        it("metadata SPID con un solo IdP utilizzabile: si salva, la voce vale per tutti gli entityId del tag", async () => {
            api.xml.spid = (tag) => spidXml(tag).replace(IDPSSO_BLOCK, "");
            expect((await client.loadSPIDMetadata("latest")).storable).to.be.true;
        });
    });
});
