import crypto from "crypto";
import { cacheConfig, CACHE_MODES } from "./cacheConfig.js";

// Limite di voci della mappa come costante
const MAX_ENTRIES = 32;

const LOG_EVENT = "IdpCertCache";

// Valori del campo `kind` del log
const ENTRY_KINDS = { TAGLIST: "taglist", TAG: "tag", LATEST: "latest" };

// Valori del campo `outcome` del log
const OUTCOMES = {
    HIT: "hit",
    MISS: "miss",
    MATCH: "match",
    MISMATCH: "mismatch",
    NO_COPY: "no_copy",
    NOT_STORED: "not_stored",
};

// Chiavi: `spid` e `cie` per le liste dei tag, `<tipo>:<tag>` per i metadata.
function entryKind(key) {
    if (!key.includes(":")) {
        return ENTRY_KINDS.TAGLIST;
    }
    return key.endsWith(":latest") ? ENTRY_KINDS.LATEST : ENTRY_KINDS.TAG;
}

function sha256(text) {
    return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Crea una cache in memoria per le liste dei tag e i metadata delle API IdP keys.
 *
 * @param {object} [options]
 * @param {string} [options.mode] off, shadow oppure on
 * @param {number} [options.maxEntries] numero massimo di voci
 * @param {() => number} [options.now] orologio in millisecondi
 * @param {{ info: Function }} [options.logger]
 */
function createIdpCertCache({
    mode = CACHE_MODES.OFF,
    maxEntries = MAX_ENTRIES,
    now = Date.now,
    logger = console,
} = {}) {
    const active = mode === CACHE_MODES.SHADOW || mode === CACHE_MODES.ON;
    // Ordine d'inserimento = ordine d'uso: la prima voce è quella usata meno di recente.
    const entries = new Map();

    function log(key, outcome, text) {
        const line = { event: LOG_EVENT, key, kind: entryKind(key), mode, outcome };
        if (text !== undefined) {
            line.bytes = Buffer.byteLength(text, "utf8");
        }
        logger.info(JSON.stringify(line));
    }

    function store(key, entry) {
        entries.delete(key);
        const current = now();
        for (const [otherKey, other] of entries) {
            if (other.expiresAt <= current) {
                entries.delete(otherKey);
            }
        }
        while (entries.size >= maxEntries) {
            entries.delete(entries.keys().next().value);
        }
        entries.set(key, entry);
    }

    /**
     * Restituisce il dato della chiave applicando la modalità della cache.
     * - off, o TTL non positivo: chiama sempre il loader e non tocca la mappa;
     * - shadow: chiama sempre il loader, confronta il testo con la copia non scaduta,
     *   aggiorna la copia e restituisce il dato scaricato;
     * - on: chiama il loader solo se la voce manca o è scaduta.
     *
     * @param {string} key
     * @param {number} ttlSec durata della voce in secondi
     * @param {() => Promise<{ value: any, text: string, storable?: boolean }>} loader
     */
    async function getOrLoad(key, ttlSec, loader) {
        if (!active || !(ttlSec > 0)) {
            return (await loader()).value;
        }

        const entry = entries.get(key);
        const valid = entry !== undefined && entry.expiresAt > now();

        if (mode === CACHE_MODES.ON && valid) {
            entries.delete(key);
            entries.set(key, entry);
            log(key, OUTCOMES.HIT);
            return entry.value;
        }

        const { value, text, storable = true } = await loader();
        if (!storable) {
            log(key, OUTCOMES.NOT_STORED, text);
            return value;
        }
        const digest = sha256(text);
        if (mode === CACHE_MODES.SHADOW) {
            let outcome = OUTCOMES.NO_COPY;
            if (valid) {
                outcome = entry.digest === digest ? OUTCOMES.MATCH : OUTCOMES.MISMATCH;
            }
            log(key, outcome, text);
        } else {
            log(key, OUTCOMES.MISS, text);
        }
        store(key, { value, digest, expiresAt: now() + ttlSec * 1000 });
        return value;
    }

    return {
        getOrLoad,
        clear: () => entries.clear(),
        size: () => entries.size,
    };
}

const idpCertCache = createIdpCertCache({ mode: cacheConfig.modes.idp });

export { idpCertCache, createIdpCertCache, MAX_ENTRIES, ENTRY_KINDS, OUTCOMES };
