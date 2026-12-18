import pnAuthCommon from "pn-auth-common";
import { KEY_PREFIX } from "./cacheConfig.js";

const { RedisHandler } = pnAuthCommon;

let lastPhase = Promise.resolve();

function runExclusive(task) {
    const phase = lastPhase.then(task);
    lastPhase = phase.catch(() => {});
    return phase;
}

function isValidKey(key) {
    return typeof key === "string" && key.length > KEY_PREFIX.length && key.startsWith(KEY_PREFIX);
}

function isValidEntry(entry) {
    return isValidKey(entry?.key) && typeof entry.value === "string" && Number.isInteger(entry.ttlSec) && entry.ttlSec >= 1;
}

// Rimuove la chiave di caching riportando solo i dettagli dell'errore
function describeError(err) {
    const type = err?.constructor?.name || "Error";
    if (type === "ErrorReply") {
        return `${type} ${String(err.message).split(" ")[0]}`;
    }
    const code = typeof err?.code === "string" ? ` ${err.code}` : "";
    const message = err?.message ? `: ${err.message}` : "";
    return `${type}${code}${message}`;
}

async function disconnect() {
    try {
        await RedisHandler.disconnectRedis();
    } catch (err) {
        console.warn(`[cacheRedis] Disconnection failed (${describeError(err)})`);
    }
}

// Una connessione per fase: connect, operazioni in parallelo sulla stessa connessione, disconnect.
async function runPhase(op, items, execute) {
    try {
        await RedisHandler.connectRedis();
    } catch (err) {
        console.warn(`[cacheRedis] Connection failed (${describeError(err)}), ${op.toUpperCase()} skipped`);
        return items.map(() => ({ status: "error", op: "connect", reason: "error" }));
    }
    try {
        return await Promise.all(
            items.map(async (item) => {
                try {
                    return await execute(item);
                } catch (err) {
                    console.warn(`[cacheRedis] ${op.toUpperCase()} failed (${describeError(err)})`);
                    return { status: "error", op, reason: "error" };
                }
            })
        );
    } finally {
        await disconnect();
    }
}

async function runValid(op, items, isValid, execute) {
    if (!Array.isArray(items)) {
        console.warn(`[cacheRedis] ${op.toUpperCase()} rejected: argument is not an array`);
        return [];
    }
    const results = items.map((item) => (isValid(item) ? null : { status: "error", op, reason: "invalid_argument" }));
    if (results.some((result) => result !== null)) {
        console.warn(`[cacheRedis] ${op.toUpperCase()} rejected for invalid arguments: key outside the lollipop prefix, value not a string or TTL not an integer >= 1`);
    }
    const valid = items.map((item, index) => ({ item, index })).filter(({ index }) => results[index] === null);
    if (valid.length === 0) {
        return results;
    }
    const outcomes = await runExclusive(() => runPhase(op, valid, ({ item }) => execute(item)));
    valid.forEach(({ index }, position) => {
        results[index] = outcomes[position];
    });
    return results;
}

/**
 * Legge più chiavi con una sola connessione. Non solleva eccezioni.
 *
 * @param {string[]} keys chiavi con prefisso KEY_PREFIX
 * @returns {Promise<Array<{ status: "hit", value: string } | { status: "miss" }
 *          | { status: "error", op: "connect" | "get", reason: "error" | "invalid_argument" }>>}
 *          un esito per chiave, nello stesso ordine
 */
function cacheGet(keys) {
    return runValid("get", keys, isValidKey, async (key) => {
        const value = await RedisHandler.get(key);
        return value === null || value === undefined ? { status: "miss" } : { status: "hit", value };
    });
}

/**
 * Scrive più voci con una sola connessione, sempre con scadenza. Non solleva eccezioni.
 *
 * @param {Array<{ key: string, value: string, ttlSec: number }>} entries
 * @returns {Promise<Array<{ status: "ok" }
 *          | { status: "error", op: "connect" | "set", reason: "error" | "invalid_argument" }>>}
 *          un esito per voce, nello stesso ordine
 */
function cacheSet(entries) {
    return runValid("set", entries, isValidEntry, async ({ key, value, ttlSec }) => {
        await RedisHandler.set(key, value, { EX: ttlSec });
        return { status: "ok" };
    });
}

export { cacheGet, cacheSet };
