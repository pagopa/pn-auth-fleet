import { EventEmitter } from "node:events";
import { expect } from "chai";
import sinon from "sinon";
import esmock from "esmock";

const MODULE_PATH = "../../app/cache/redisClient.js";
const KEY_PREFIX = "pn-session::lollipop::";
const KEY = `${KEY_PREFIX}assertion::v1::thumbprint-abcdef0123456789`;

const REDIS_CONFIG = {
    endpoint: "cache.serverless.eus1.cache.amazonaws.com",
    serverName: "pn-cache",
    userId: "auth-fleet-sessions-user",
    region: "eu-south-1",
    connectTimeoutMs: 500,
    commandTimeoutMs: 100,
    backoffSec: 30,
};

class ErrorReply extends Error {}

class FakeRedisClient extends EventEmitter {
    constructor(options) {
        super();
        this.options = options;
        this.isReady = false;
        this.pending = new Set();
        this.connect = sinon.stub().callsFake(async () => {
            this.emit("connect");
            this.isReady = true;
            return this;
        });
        this.get = sinon.stub().resolves(null);
        this.set = sinon.stub().resolves("OK");
        this.disconnect = sinon.stub().callsFake(async () => {
            this.isReady = false;
            for (const reject of this.pending) {
                reject(new Error("Disconnects client"));
            }
            this.pending.clear();
            this.emit("end");
        });
    }

    hang() {
        return new Promise((_, reject) => this.pending.add(reject));
    }
}

describe("redisClient", () => {
    let redisClient;
    let redisConfig;
    let clients;
    let setupClient;
    let signerInstances;
    let signatureCounter;
    let providerCalls;
    let credentials;
    let clock;
    let warn;

    class FakeSignatureV4 {
        constructor(options) {
            this.options = options;
            this.presign = sinon.stub().callsFake(async (request) => {
                await this.options.credentials();
                signatureCounter += 1;
                return {
                    ...request,
                    query: { ...request.query, "X-Amz-Signature": `signature-${signatureCounter}` },
                };
            });
            signerInstances.push(this);
        }
    }

    function createClient(options) {
        const client = new FakeRedisClient(options);
        clients.push(client);
        setupClient(client, clients.length);
        return client;
    }

    function fromNodeProviderChain() {
        providerCalls += 1;
        return () => credentials();
    }

    let loaderCalls = 0;
    let loaderError = null;
    async function loadCreateClient() {
        loaderCalls += 1;
        if (loaderError) {
            throw loaderError;
        }
        return createClient;
    }

    function mocks(cacheConfig) {
        return {
            "../../app/cache/redisLoader.js": { loadCreateClient },
            "@smithy/signature-v4": { SignatureV4: FakeSignatureV4 },
            "@aws-sdk/credential-providers": { fromNodeProviderChain },
            "../../app/cache/cacheConfig.js": { cacheConfig, KEY_PREFIX },
        };
    }

    // Lascia girare i timer finti e le promise in attesa.
    async function advance(ms) {
        await clock.tickAsync(ms);
    }

    function useFakeTimers() {
        clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    }

    before(async () => {
        redisClient = await esmock(MODULE_PATH, mocks({ get redis() { return redisConfig; } }));
    });

    beforeEach(() => {
        redisConfig = REDIS_CONFIG;
        loaderCalls = 0;
        loaderError = null;
        clients = [];
        setupClient = () => {};
        signerInstances = [];
        signatureCounter = 0;
        providerCalls = 0;
        credentials = async () => ({ accessKeyId: "AKID", secretAccessKey: "secret" });
        redisClient._resetForTest();
        warn = sinon.stub(console, "warn");
    });

    afterEach(() => {
        redisClient._resetForTest();
        clock?.restore();
        clock = undefined;
        sinon.restore();
    });

    describe("connessione", () => {
        beforeEach(useFakeTimers);

        it("si apre alla prima GET e si riusa nelle successive", async () => {
            expect(clients).to.have.length(0);

            expect(await redisClient.cacheGet(KEY)).to.deep.equal({ status: "miss" });
            expect(await redisClient.cacheGet(KEY)).to.deep.equal({ status: "miss" });

            expect(clients).to.have.length(1);
            expect(clients[0].connect.calledOnce).to.be.true;
            expect(clients[0].get.calledTwice).to.be.true;
            expect(clients[0].get.firstCall.args).to.deep.equal([KEY]);
        });

        it("due GET parallele creano un solo client", async () => {
            const results = await Promise.all([redisClient.cacheGet(KEY), redisClient.cacheGet(`${KEY}-2`)]);

            expect(results).to.deep.equal([{ status: "miss" }, { status: "miss" }]);
            expect(clients).to.have.length(1);
            expect(clients[0].get.calledTwice).to.be.true;
        });

        it("usa TLS con verifica del certificato, utente IAM e nessun comando oltre AUTH", async () => {
            await redisClient.cacheGet(KEY);

            const options = clients[0].options;
            expect(options.url).to.equal(`rediss://${REDIS_CONFIG.endpoint}:6379`);
            expect(options.username).to.equal(REDIS_CONFIG.userId);
            expect(options.socket).to.include({
                tls: true,
                servername: REDIS_CONFIG.endpoint,
                connectTimeout: REDIS_CONFIG.connectTimeoutMs,
                reconnectStrategy: false,
            });
            expect(options.socket).to.not.have.property("rejectUnauthorized");
            expect(options.disableClientInfo).to.be.true;
            expect(options).to.not.have.property("name");
            expect(options).to.not.have.property("database");
        });

        it("firma un token IAM per ElastiCache Serverless valido 900 s", async () => {
            await redisClient.cacheGet(KEY);

            expect(signerInstances).to.have.length(1);
            const signer = signerInstances[0];
            expect(signer.options).to.include({ service: "elasticache", region: REDIS_CONFIG.region });
            expect(signer.options.sha256).to.be.a("function");
            const [request, presignOptions] = signer.presign.firstCall.args;
            expect(request).to.deep.include({
                method: "GET",
                protocol: "https:",
                hostname: REDIS_CONFIG.serverName,
                path: "/",
                headers: { host: REDIS_CONFIG.serverName },
            });
            expect(request.query).to.deep.equal({
                Action: "connect",
                User: REDIS_CONFIG.userId,
                ResourceType: "ServerlessCache",
            });
            expect(presignOptions).to.deep.equal({ expiresIn: 900 });
            expect(clients[0].options.password).to.match(
                /^pn-cache\/\?Action=connect&ResourceType=ServerlessCache&User=auth-fleet-sessions-user&X-Amz-Signature=signature-1$/
            );
        });

        for (const event of ["error", "end"]) {
            it(`evento ${event}: la richiesta successiva si riconnette con un token nuovo`, async () => {
                await redisClient.cacheGet(KEY);

                clients[0].emit(event, new Error("Socket closed unexpectedly"));
                expect(await redisClient.cacheGet(KEY)).to.deep.equal({ status: "miss" });

                expect(clients).to.have.length(2);
                expect(clients[0].disconnect.called).to.be.true;
                expect(clients[1].options.password).to.not.equal(clients[0].options.password);
                expect(clients[1].options.password).to.include("signature-2");
                expect(providerCalls, "provider di credenziali riusato").to.equal(1);
            });
        }

        it("client non più pronto: viene sostituito", async () => {
            await redisClient.cacheGet(KEY);
            clients[0].isReady = false;

            await redisClient.cacheGet(KEY);

            expect(clients).to.have.length(2);
            expect(clients[0].disconnect.called).to.be.true;
        });
    });

    describe("errori di connessione (scenario 13)", () => {
        beforeEach(useFakeTimers);

        it("timeout: esito connect/timeout, pausa senza tentativi, riconnessione dopo la pausa", async () => {
            setupClient = (client, index) => {
                if (index === 1) {
                    client.connect = sinon.stub().returns(new Promise(() => {}));
                }
            };

            const pending = redisClient.cacheGet(KEY);
            await advance(REDIS_CONFIG.connectTimeoutMs);
            expect(await pending).to.deep.equal({ status: "error", op: "connect", reason: "timeout" });

            await advance(REDIS_CONFIG.backoffSec * 1000 - 1000);
            expect(await redisClient.cacheGet(KEY)).to.deep.equal({ status: "skipped", reason: "backoff" });
            expect(await redisClient.cacheSet(KEY, "{}", 60)).to.deep.equal({ status: "skipped", reason: "backoff" });
            expect(clients).to.have.length(1);

            await advance(1000);
            expect(await redisClient.cacheGet(KEY)).to.deep.equal({ status: "miss" });
            expect(clients).to.have.length(2);
        });

        it("la latenza aggiunta è al più il timeout di connessione", async () => {
            setupClient = (client) => {
                client.connect = sinon.stub().returns(new Promise(() => {}));
            };
            let settled = false;
            const pending = redisClient.cacheGet(KEY).then((result) => {
                settled = true;
                return result;
            });

            await advance(REDIS_CONFIG.connectTimeoutMs - 1);
            expect(settled).to.be.false;
            await advance(1);
            expect(settled).to.be.true;
            expect((await pending).op).to.equal("connect");
        });

        it("timeout durante l'handshake: il client si chiude quando il socket si connette", async () => {
            setupClient = (client, index) => {
                if (index === 1) {
                    client.connect = sinon.stub().returns(new Promise(() => {}));
                }
            };

            const pending = redisClient.cacheGet(KEY);
            await advance(REDIS_CONFIG.connectTimeoutMs);
            await pending;
            expect(clients[0].disconnect.called, "nessuna chiusura durante l'handshake").to.be.false;

            clients[0].emit("connect");

            expect(clients[0].disconnect.calledOnce).to.be.true;
        });

        it("timeout dopo l'handshake (AUTH senza risposta): il client si chiude subito", async () => {
            setupClient = (client, index) => {
                if (index === 1) {
                    client.connect = sinon.stub().callsFake(() => {
                        client.emit("connect");
                        return new Promise(() => {});
                    });
                }
            };

            const pending = redisClient.cacheGet(KEY);
            await advance(REDIS_CONFIG.connectTimeoutMs);

            expect(await pending).to.deep.include({ op: "connect", reason: "timeout" });
            expect(clients[0].disconnect.calledOnce).to.be.true;
        });

        it("connessione riuscita dopo il timeout: il client si chiude e non si usa", async () => {
            let finishConnect;
            setupClient = (client, index) => {
                if (index === 1) {
                    client.connect = sinon.stub().returns(new Promise((resolve) => {
                        finishConnect = () => resolve(client);
                    }));
                }
            };

            const pending = redisClient.cacheGet(KEY);
            await advance(REDIS_CONFIG.connectTimeoutMs);
            await pending;
            finishConnect();
            await advance(0);

            expect(clients[0].disconnect.calledOnce).to.be.true;
            expect(clients[0].get.called).to.be.false;
        });

        it("connessione rifiutata: esito connect/error e pausa", async () => {
            setupClient = (client) => {
                client.connect = sinon.stub().rejects(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
            };

            expect(await redisClient.cacheGet(KEY)).to.deep.equal({ status: "error", op: "connect", reason: "error" });
            expect(await redisClient.cacheGet(KEY)).to.deep.equal({ status: "skipped", reason: "backoff" });
            expect(clients).to.have.length(1);
            expect(warn.firstCall.args[0]).to.include("ECONNREFUSED");
        });

        it("ConnectionTimeoutError di node-redis: esito connect/timeout", async () => {
            class ConnectionTimeoutError extends Error {}
            setupClient = (client) => {
                client.connect = sinon.stub().rejects(new ConnectionTimeoutError("Connection timeout"));
            };

            expect(await redisClient.cacheGet(KEY)).to.deep.equal({ status: "error", op: "connect", reason: "timeout" });
        });

        it("AUTH rifiutato: nel log solo il codice dell'errore", async () => {
            setupClient = (client) => {
                client.connect = sinon.stub().rejects(new ErrorReply(`WRONGPASS invalid username-password pair ${KEY}`));
            };

            expect(await redisClient.cacheGet(KEY)).to.deep.include({ op: "connect", reason: "error" });
            const logged = warn.getCalls().map((call) => call.args.join(" ")).join("\n");
            expect(logged).to.include("ErrorReply WRONGPASS");
            expect(logged).to.not.include("username-password");
            expect(logged).to.not.include(KEY);
        });

        it("redis non caricabile: esito connect/error e pausa, senza creare il client", async () => {
            loaderError = new Error("Cannot find package 'redis'");

            expect(await redisClient.cacheGet(KEY)).to.deep.equal({ status: "error", op: "connect", reason: "error" });
            expect(await redisClient.cacheGet(KEY)).to.deep.equal({ status: "skipped", reason: "backoff" });
            expect(clients).to.have.length(0);
            expect(loaderCalls).to.equal(1);
        });

        it("errore del token IAM: esito connect/error senza creare il client", async () => {
            credentials = async () => {
                throw new Error("Could not load credentials from any providers");
            };

            expect(await redisClient.cacheGet(KEY)).to.deep.equal({ status: "error", op: "connect", reason: "error" });
            expect(clients).to.have.length(0);
        });
    });

    describe("comandi (scenario 14)", () => {
        let unhandled;
        const onUnhandled = (reason) => unhandled.push(reason);

        beforeEach(() => {
            unhandled = [];
            process.on("unhandledRejection", onUnhandled);
            useFakeTimers();
        });

        afterEach(() => {
            process.off("unhandledRejection", onUnhandled);
        });

        it("hit: restituisce il valore", async () => {
            setupClient = (client) => client.get.resolves('{"v":1}');

            expect(await redisClient.cacheGet(KEY)).to.deep.equal({ status: "hit", value: '{"v":1}' });
        });

        it("timeout della GET: esito get/timeout, client scartato, nessun rifiuto non gestito", async () => {
            setupClient = (client, index) => {
                if (index === 1) {
                    client.get = sinon.stub().callsFake(() => client.hang());
                }
            };

            const pending = redisClient.cacheGet(KEY);
            await advance(REDIS_CONFIG.commandTimeoutMs);

            expect(await pending).to.deep.equal({ status: "error", op: "get", reason: "timeout" });
            expect(clients[0].disconnect.calledOnce).to.be.true;
            await new Promise((resolve) => setImmediate(resolve));
            expect(unhandled).to.deep.equal([]);
        });

        it("dopo un errore di comando non c'è pausa: la richiesta successiva si riconnette", async () => {
            setupClient = (client, index) => {
                if (index === 1) {
                    client.get = sinon.stub().rejects(new Error("Socket closed unexpectedly"));
                }
            };

            expect(await redisClient.cacheGet(KEY)).to.deep.equal({ status: "error", op: "get", reason: "error" });
            expect(await redisClient.cacheGet(KEY)).to.deep.equal({ status: "miss" });
            expect(clients).to.have.length(2);
        });

        it("timeout della SET: esito set/timeout, client scartato", async () => {
            setupClient = (client) => {
                client.set = sinon.stub().callsFake(() => client.hang());
            };

            const pending = redisClient.cacheSet(KEY, "{}", 60);
            await advance(REDIS_CONFIG.commandTimeoutMs);

            expect(await pending).to.deep.equal({ status: "error", op: "set", reason: "timeout" });
            expect(clients[0].disconnect.calledOnce).to.be.true;
            await new Promise((resolve) => setImmediate(resolve));
            expect(unhandled).to.deep.equal([]);
        });

        it("comando che solleva in modo sincrono: esito error", async () => {
            setupClient = (client) => {
                client.get = sinon.stub().throws(new Error("The client is closed"));
            };

            expect(await redisClient.cacheGet(KEY)).to.deep.equal({ status: "error", op: "get", reason: "error" });
        });

        it("i log degli errori non contengono la chiave", async () => {
            setupClient = (client) => {
                client.get = sinon.stub().rejects(new ErrorReply(`NOPERM No permissions to access the '${KEY}' key`));
            };

            await redisClient.cacheGet(KEY);

            const logged = warn.getCalls().map((call) => call.args.join(" ")).join("\n");
            expect(logged).to.include("NOPERM");
            expect(logged).to.not.include(KEY);
        });
    });

    describe("SET", () => {
        it("scrive sempre con EX", async () => {
            expect(await redisClient.cacheSet(KEY, '{"v":1}', 900)).to.deep.equal({ status: "ok" });

            expect(clients[0].set.calledOnceWithExactly(KEY, '{"v":1}', { EX: 900 })).to.be.true;
        });

        for (const [title, key, value, ttl] of [
            ["TTL 0", KEY, "{}", 0],
            ["TTL negativo", KEY, "{}", -5],
            ["TTL non intero", KEY, "{}", 1.5],
            ["TTL stringa", KEY, "{}", "60"],
            ["TTL assente", KEY, "{}", undefined],
            ["chiave fuori prefisso", "pn-session::other::x", "{}", 60],
            ["chiave uguale al solo prefisso", KEY_PREFIX, "{}", 60],
            ["chiave non stringa", 42, "{}", 60],
            ["valore non stringa", KEY, { v: 1 }, 60],
        ]) {
            it(`rifiuta ${title} senza connettersi`, async () => {
                expect(await redisClient.cacheSet(key, value, ttl)).to.deep.equal({
                    status: "error",
                    op: "set",
                    reason: "invalid_argument",
                });
                expect(clients).to.have.length(0);
            });
        }
    });

    describe("GET con argomenti non validi", () => {
        for (const key of ["other::key", KEY_PREFIX, undefined, null]) {
            it(`rifiuta la chiave ${String(key)} senza connettersi`, async () => {
                expect(await redisClient.cacheGet(key)).to.deep.equal({
                    status: "error",
                    op: "get",
                    reason: "invalid_argument",
                });
                expect(clients).to.have.length(0);
            });
        }
    });

    describe("caricamento di redis", () => {
        it("con le cache dell'assertion e di pn-data-vault in off: redis non si carica", async () => {
            const module = await esmock(MODULE_PATH, mocks({ redis: REDIS_CONFIG, modes: { assertion: "off", idp: "on", datavault: "off" } }));

            expect(loaderCalls).to.equal(0);
            module._resetForTest();
        });

        for (const modes of [{ assertion: "shadow", datavault: "off" }, { assertion: "off", datavault: "on" }]) {
            it(`con assertion=${modes.assertion} e datavault=${modes.datavault}: redis si precarica all'avvio`, async () => {
                const module = await esmock(MODULE_PATH, mocks({ redis: REDIS_CONFIG, modes }));

                expect(loaderCalls).to.equal(1);
                module._resetForTest();
            });
        }

        it("non si carica prima della prima operazione, si carica a ogni nuova connessione", async () => {
            expect(loaderCalls).to.equal(0);

            await redisClient.cacheGet(KEY);
            clients[0].emit("error", new Error("Socket closed unexpectedly"));
            await redisClient.cacheGet(KEY);

            expect(loaderCalls).to.equal(2);
        });
    });

    describe("configurazione Redis mancante", () => {
        for (const missing of ["endpoint", "serverName", "userId", "region"]) {
            it(`senza ${missing}: esito skipped/not_configured, nessuna connessione`, async () => {
                redisConfig = { ...REDIS_CONFIG, [missing]: "" };

                expect(await redisClient.cacheGet(KEY)).to.deep.equal({ status: "skipped", reason: "not_configured" });
                expect(await redisClient.cacheSet(KEY, "{}", 60)).to.deep.equal({ status: "skipped", reason: "not_configured" });
                expect(clients).to.have.length(0);
                expect(signerInstances).to.have.length(0);
                expect(warn.calledOnce, "un solo warn per ambiente di esecuzione").to.be.true;
            });
        }
    });
});
