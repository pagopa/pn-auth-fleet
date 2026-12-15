import { SignatureV4 } from "@smithy/signature-v4";
import { Hash } from "@smithy/hash-node";
import { formatUrl } from "@aws-sdk/util-format-url";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { cacheConfig, KEY_PREFIX } from "./cacheConfig.js";
import { loadCreateClient } from "./redisLoader.js";

const AUTH_TOKEN_EXPIRES_IN_SEC = 900;
const REDIS_PORT = 6379;

class CacheTimeoutError extends Error {}

let client = null;
let connecting = null;
let backoffUntil = 0;
let credentialsProvider = null;
let notConfiguredLogged = false;

function isConfigured(redis) {
    return Boolean(redis.endpoint && redis.serverName && redis.userId && redis.region);
}

function isValidKey(key) {
    return typeof key === "string" && key.length > KEY_PREFIX.length && key.startsWith(KEY_PREFIX);
}

function describeError(err) {
    const type = err?.constructor?.name || "Error";
    if (type === "ErrorReply") {
        return `${type} ${String(err.message).split(" ")[0]}`;
    }
    const code = typeof err?.code === "string" ? ` ${err.code}` : "";
    const message = err?.message ? `: ${err.message}` : "";
    return `${type}${code}${message}`;
}

function isTimeout(err) {
    return err instanceof CacheTimeoutError || err?.constructor?.name === "ConnectionTimeoutError";
}

function safeDisconnect(redisClient) {
    if (!redisClient) {
        return;
    }
    try {
        redisClient.disconnect()?.catch?.(() => {});
    } catch {
        // client già chiuso
    }
}

function discardClient(redisClient) {
    if (client === redisClient) {
        client = null;
    }
    safeDisconnect(redisClient);
}

function onClientFailure(redisClient, description) {
    if (client !== redisClient) {
        return;
    }
    console.warn(`[redisClient] Connection lost (${description}), client discarded`);
    discardClient(redisClient);
}

function getCredentialsProvider() {
    if (!credentialsProvider) {
        credentialsProvider = fromNodeProviderChain();
    }
    return credentialsProvider;
}

async function buildAuthToken(redis) {
    const signer = new SignatureV4({
        service: "elasticache",
        region: redis.region,
        credentials: getCredentialsProvider(),
        sha256: Hash.bind(null, "sha256"),
    });
    const presigned = await signer.presign(
        {
            method: "GET",
            protocol: "https:",
            hostname: redis.serverName,
            path: "/",
            query: { Action: "connect", User: redis.userId, ResourceType: "ServerlessCache" },
            headers: { host: redis.serverName },
        },
        { expiresIn: AUTH_TOKEN_EXPIRES_IN_SEC }
    );
    return formatUrl(presigned).replace("https://", "");
}

function startConnection(redis, createClient) {
    const attempt = { client: null, socketConnected: false, abandoned: false };
    attempt.promise = (async () => {
        const password = await buildAuthToken(redis);
        if (attempt.abandoned) {
            throw new Error("Connection attempt abandoned");
        }
        const redisClient = createClient({
            url: `rediss://${redis.endpoint}:${REDIS_PORT}`,
            username: redis.userId,
            password,
            disableClientInfo: true,
            socket: {
                tls: true,
                servername: redis.endpoint,
                connectTimeout: redis.connectTimeoutMs,
                reconnectStrategy: false,
            },
        });
        attempt.client = redisClient;
        redisClient.on("error", (err) => onClientFailure(redisClient, describeError(err)));
        redisClient.on("end", () => onClientFailure(redisClient, "end"));
        redisClient.on("connect", () => {
            attempt.socketConnected = true;
            if (attempt.abandoned) {
                safeDisconnect(redisClient);
            }
        });
        await redisClient.connect();
        return redisClient;
    })();
    attempt.promise.then(
        (redisClient) => {
            if (attempt.abandoned) {
                safeDisconnect(redisClient);
            }
        },
        () => {}
    );
    return attempt;
}

async function connect(redis) {
    let createClient;
    try {
        createClient = await loadCreateClient();
    } catch (err) {
        backoffUntil = Date.now() + redis.backoffSec * 1000;
        console.warn(`[redisClient] Unable to load redis (${describeError(err)}), no new attempt for ${redis.backoffSec} s`);
        return { error: { op: "connect", reason: "error" } };
    }

    const attempt = startConnection(redis, createClient);
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new CacheTimeoutError("Connection timeout")), redis.connectTimeoutMs);
    });
    try {
        client = await Promise.race([attempt.promise, timeout]);
        return { client };
    } catch (err) {
        attempt.abandoned = true;
        if (attempt.socketConnected) {
            safeDisconnect(attempt.client);
        }
        backoffUntil = Date.now() + redis.backoffSec * 1000;
        const reason = isTimeout(err) ? "timeout" : "error";
        console.warn(`[redisClient] Connection failed (${reason}, ${describeError(err)}), no new attempt for ${redis.backoffSec} s`);
        return { error: { op: "connect", reason } };
    } finally {
        clearTimeout(timer);
    }
}

function getClient(redis) {
    if (client && client.isReady === false) {
        discardClient(client);
    }
    if (client) {
        return { client };
    }
    if (Date.now() < backoffUntil) {
        return { skipped: "backoff" };
    }
    if (!connecting) {
        connecting = connect(redis).finally(() => {
            connecting = null;
        });
    }
    return connecting;
}

async function runCommand(op, execute) {
    const redis = cacheConfig.redis;
    if (!isConfigured(redis)) {
        if (!notConfiguredLogged) {
            notConfiguredLogged = true;
            console.warn("[redisClient] REDIS_ENDPOINT, REDIS_SERVER_NAME, USER_ID_REDIS or AWS_REGION missing, cache skipped");
        }
        return { status: "skipped", reason: "not_configured" };
    }

    const connection = await getClient(redis);
    if (connection.skipped) {
        return { status: "skipped", reason: connection.skipped };
    }
    if (connection.error) {
        return { status: "error", ...connection.error };
    }

    const redisClient = connection.client;
    let timer;
    const command = new Promise((resolve) => resolve(execute(redisClient)));
    command.catch(() => {});
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new CacheTimeoutError("Command timeout")), redis.commandTimeoutMs);
    });
    try {
        return { status: "ok", value: await Promise.race([command, timeout]) };
    } catch (err) {
        discardClient(redisClient);
        const reason = isTimeout(err) ? "timeout" : "error";
        console.warn(`[redisClient] ${op.toUpperCase()} failed (${reason}, ${describeError(err)}), client discarded`);
        return { status: "error", op, reason };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Legge una chiave.
 * @returns {Promise<{status: 'hit', value: string} | {status: 'miss'}
 *   | {status: 'error', op: 'connect'|'get', reason: 'timeout'|'error'|'invalid_argument'}
 *   | {status: 'skipped', reason: 'backoff'|'not_configured'}>}
 */
async function cacheGet(key) {
    if (!isValidKey(key)) {
        console.warn("[redisClient] GET rejected: key outside the lollipop prefix");
        return { status: "error", op: "get", reason: "invalid_argument" };
    }
    const result = await runCommand("get", (redisClient) => redisClient.get(key));
    if (result.status !== "ok") {
        return result;
    }
    if (result.value === null || result.value === undefined) {
        return { status: "miss" };
    }
    return { status: "hit", value: result.value };
}

/**
 * Scrive una chiave, sempre con scadenza (SET ... EX ttlSec).
 * @returns {Promise<{status: 'ok'}
 *   | {status: 'error', op: 'connect'|'set', reason: 'timeout'|'error'|'invalid_argument'}
 *   | {status: 'skipped', reason: 'backoff'|'not_configured'}>}
 */
async function cacheSet(key, value, ttlSec) {
    if (!isValidKey(key) || typeof value !== "string" || !Number.isSafeInteger(ttlSec) || ttlSec < 1) {
        console.warn("[redisClient] SET rejected: key outside the lollipop prefix, value not a string or TTL not an integer >= 1");
        return { status: "error", op: "set", reason: "invalid_argument" };
    }
    const result = await runCommand("set", (redisClient) => redisClient.set(key, value, { EX: ttlSec }));
    if (result.status !== "ok") {
        return result;
    }
    return { status: "ok" };
}

const modes = cacheConfig.modes ?? {};
if ([modes.assertion, modes.datavault].some((mode) => mode && mode !== "off")) {
    loadCreateClient().catch(() => {});
}

function _resetForTest() {
    const current = client;
    client = null;
    safeDisconnect(current);
    connecting = null;
    backoffUntil = 0;
    credentialsProvider = null;
    notConfiguredLogged = false;
}

export { cacheGet, cacheSet, _resetForTest };
