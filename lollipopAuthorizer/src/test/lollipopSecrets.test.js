import { expect } from "chai";
import sinon from "sinon";
import esmock from "esmock";

const MODULE_PATH = "../app/config/lollipopConsumerRequestConfig.js";
const SUBSCRIPTION_KEY = "sub-key-value-123";
const HMAC_KEY = Buffer.alloc(32, 7).toString("base64");

// Mock di @aws-sdk/client-secrets-manager: `send` decide la risposta di GetSecretValue.
function secretsManagerMock(send) {
    class SecretsManagerClient {
        send(command) {
            return send(command);
        }
    }
    class GetSecretValueCommand {
        constructor(input) {
            this.input = input;
        }
    }
    return { SecretsManagerClient, GetSecretValueCommand };
}

function loadModule(send) {
    return esmock(MODULE_PATH, {
        "@aws-sdk/client-secrets-manager": secretsManagerMock(send),
    });
}

// Tutte le righe scritte su console durante il test, come testo.
function stubConsole() {
    const stubs = ["log", "info", "warn", "error"].map((level) => sinon.stub(console, level));
    return () => stubs.flatMap((stub) => stub.getCalls().map((call) => call.args.map(String).join(" ")));
}

describe("getLollipopSecrets", () => {
    // Il modulo si carica una volta sola; `send` delega alla risposta del test corrente.
    let module;
    let currentSend;
    let loggedLines;
    let originalSecretsKey;

    async function loadModule(send) {
        currentSend = send;
        return module;
    }

    before(async () => {
        module = await esmock(MODULE_PATH, {
            "@aws-sdk/client-secrets-manager": secretsManagerMock((command) => currentSend(command)),
        });
    });

    beforeEach(() => {
        originalSecretsKey = process.env.LOLLIPOP_SECRETS_KEY;
        process.env.LOLLIPOP_SECRETS_KEY = "pn-Lollipop-Secrets-Key";
        loggedLines = stubConsole();
    });

    afterEach(() => {
        sinon.restore();
        process.env.LOLLIPOP_SECRETS_KEY = originalSecretsKey;
    });

    function expectNoSecretInLogs() {
        for (const line of loggedLines()) {
            expect(line).to.not.include(SUBSCRIPTION_KEY);
            expect(line).to.not.include(HMAC_KEY);
        }
    }

    it("restituisce subscription key e CacheHmacKey con una sola GetSecretValue", async () => {
        const send = sinon.stub().resolves({
            SecretString: JSON.stringify({ AssertionRestSubscriptionKey: SUBSCRIPTION_KEY, CacheHmacKey: HMAC_KEY }),
        });
        const { getLollipopSecrets } = await loadModule(send);

        const secrets = await getLollipopSecrets();

        expect(secrets).to.deep.equal({ subscriptionKey: SUBSCRIPTION_KEY, cacheHmacKey: HMAC_KEY });
        expect(send.calledOnce).to.be.true;
        expect(send.firstCall.args[0].input).to.deep.equal({
            SecretId: "pn-Lollipop-Secrets-Key",
            VersionStage: "AWSCURRENT",
        });
        expectNoSecretInLogs();
    });

    for (const [title, secret] of [
        ["CacheHmacKey assente", { AssertionRestSubscriptionKey: SUBSCRIPTION_KEY }],
        ["CacheHmacKey vuota", { AssertionRestSubscriptionKey: SUBSCRIPTION_KEY, CacheHmacKey: "" }],
        ["CacheHmacKey non stringa", { AssertionRestSubscriptionKey: SUBSCRIPTION_KEY, CacheHmacKey: 42 }],
    ]) {
        it(`${title}: cacheHmacKey vuota, subscription key invariata`, async () => {
            const { getLollipopSecrets } = await loadModule(
                sinon.stub().resolves({ SecretString: JSON.stringify(secret) })
            );

            const secrets = await getLollipopSecrets();

            expect(secrets).to.deep.equal({ subscriptionKey: SUBSCRIPTION_KEY, cacheHmacKey: "" });
            expectNoSecretInLogs();
        });
    }

    it("AssertionRestSubscriptionKey assente: subscription key vuota, come oggi", async () => {
        const { getLollipopSecrets } = await loadModule(
            sinon.stub().resolves({ SecretString: JSON.stringify({ CacheHmacKey: HMAC_KEY }) })
        );

        const secrets = await getLollipopSecrets();

        expect(secrets).to.deep.equal({ subscriptionKey: "", cacheHmacKey: HMAC_KEY });
        expectNoSecretInLogs();
    });

    it("SecretString assente: entrambi i valori vuoti", async () => {
        const { getLollipopSecrets } = await loadModule(sinon.stub().resolves({}));

        const secrets = await getLollipopSecrets();

        expect(secrets).to.deep.equal({ subscriptionKey: "", cacheHmacKey: "" });
    });

    for (const [title, secretString] of [
        ["JSON non valido", `{"AssertionRestSubscriptionKey":"${SUBSCRIPTION_KEY}"`],
        ["JSON che non è un oggetto", JSON.stringify([SUBSCRIPTION_KEY])],
        ["JSON null", "null"],
    ]) {
        it(`${title}: eccezione senza frammenti del secret nel messaggio`, async () => {
            const { getLollipopSecrets } = await loadModule(sinon.stub().resolves({ SecretString: secretString }));

            let thrown;
            try {
                await getLollipopSecrets();
            } catch (error) {
                thrown = error;
            }

            expect(thrown).to.be.instanceOf(Error);
            expect(thrown.message).to.not.include(SUBSCRIPTION_KEY);
            expectNoSecretInLogs();
        });
    }

    it("errore di Secrets Manager: eccezione propagata e log dell'errore", async () => {
        const awsError = Object.assign(new Error("Secrets Manager can't find the specified secret."), {
            name: "ResourceNotFoundException",
        });
        const { getLollipopSecrets } = await loadModule(sinon.stub().rejects(awsError));

        let thrown;
        try {
            await getLollipopSecrets();
        } catch (error) {
            thrown = error;
        }

        expect(thrown).to.equal(awsError);
        expect(loggedLines().some((line) => line.includes("ResourceNotFoundException"))).to.be.true;
    });
});

describe("lollipopConsumerRequestConfig - lettura del secret all'avvio", () => {
    let originalNodeEnv;

    beforeEach(() => {
        originalNodeEnv = process.env.NODE_ENV;
        process.env.NODE_ENV = "production";
        stubConsole();
    });

    afterEach(() => {
        sinon.restore();
        process.env.NODE_ENV = originalNodeEnv;
    });

    it("valorizza SUBSCRIPTION_KEY e cacheHmacKey", async () => {
        const module = await loadModule(
            sinon.stub().resolves({
                SecretString: JSON.stringify({ AssertionRestSubscriptionKey: SUBSCRIPTION_KEY, CacheHmacKey: HMAC_KEY }),
            })
        );

        expect(module.ASSERTION_PROVIDER_CONFIG.SUBSCRIPTION_KEY).to.equal(SUBSCRIPTION_KEY);
        expect(module.cacheHmacKey).to.equal(HMAC_KEY);
    });

    it("lettura fallita: entrambi i valori vuoti, nessuna eccezione al caricamento", async () => {
        const module = await loadModule(sinon.stub().rejects(new Error("AccessDeniedException")));

        expect(module.ASSERTION_PROVIDER_CONFIG.SUBSCRIPTION_KEY).to.equal("");
        expect(module.cacheHmacKey).to.equal("");
    });

    it("JSON non valido: entrambi i valori vuoti", async () => {
        const module = await loadModule(sinon.stub().resolves({ SecretString: "{not json" }));

        expect(module.ASSERTION_PROVIDER_CONFIG.SUBSCRIPTION_KEY).to.equal("");
        expect(module.cacheHmacKey).to.equal("");
    });
});
