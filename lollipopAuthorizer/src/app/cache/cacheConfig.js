import { cacheHmacKey } from "../config/lollipopConsumerRequestConfig.js";

const KEY_PREFIX = "pn-session::lollipop::";

const CACHE_MODES = { OFF: "off", SHADOW: "shadow", ON: "on" };
const VALID_MODES = new Set(Object.values(CACHE_MODES));

// Valori della dimensione `Cache` delle metriche
const CACHE_NAMES = { ASSERTION: "assertion", IDP: "idp", DATAVAULT: "datavault" };

// Valori della dimensione `Reason` della metrica `CacheDisabled`
const DISABLED_REASONS = { INVALID_MODE: "invalid_mode", MISSING_HMAC_KEY: "missing_hmac_key" };

const MIN_HMAC_KEY_BYTES = 32;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const MODE_VARIABLES = {
    [CACHE_NAMES.ASSERTION]: "LOLLIPOP_CACHE_ASSERTION_MODE",
    [CACHE_NAMES.IDP]: "LOLLIPOP_CACHE_IDP_MODE",
    [CACHE_NAMES.DATAVAULT]: "LOLLIPOP_CACHE_DATAVAULT_MODE",
};

// Cache che usano la chiave HMAC: senza chiave valida restano in `off`.
const HMAC_CACHES = [CACHE_NAMES.ASSERTION, CACHE_NAMES.DATAVAULT];

// name: variabile d'ambiente; min: valore minimo ammesso (0 solo per i TTL dei certificati IdP).
const INTEGER_SETTINGS = {
    assertionTtlSec: { name: "LOLLIPOP_CACHE_ASSERTION_TTL_SEC", default: 900, min: 1 },
    datavaultTtlSec: { name: "LOLLIPOP_CACHE_DATAVAULT_TTL_SEC", default: 3600, min: 1 },
    idpTaglistTtlSec: { name: "IDP_TAGLIST_CACHE_TTL_SEC", default: 300, min: 0 },
    idpCertTtlSec: { name: "IDP_CERT_CACHE_TTL_SEC", default: 21600, min: 0 },
    idpCertLatestTtlSec: { name: "IDP_CERT_LATEST_CACHE_TTL_SEC", default: 300, min: 0 },
    commandTimeoutMs: { name: "LOLLIPOP_CACHE_COMMAND_TIMEOUT_MS", default: 100, min: 1 },
    connectTimeoutMs: { name: "LOLLIPOP_CACHE_CONNECT_TIMEOUT_MS", default: 500, min: 1 },
    backoffSec: { name: "LOLLIPOP_CACHE_BACKOFF_SEC", default: 30, min: 1 },
};

function isBlank(value) {
    return value === undefined || value === null || String(value).trim() === "";
}

function resolveMode(cache, env, logger, disabled) {
    const variable = MODE_VARIABLES[cache];
    const raw = env[variable];
    if (isBlank(raw)) {
        return CACHE_MODES.OFF;
    }
    const mode = String(raw).trim().toLowerCase();
    if (VALID_MODES.has(mode)) {
        return mode;
    }
    logger.warn(`[cacheConfig] ${variable} has an invalid value, cache ${cache} forced to off`);
    disabled.push({ cache, reason: DISABLED_REASONS.INVALID_MODE });
    return CACHE_MODES.OFF;
}

function decodeHmacKey(rawKey) {
    if (isBlank(rawKey)) {
        return { key: null, problem: "missing" };
    }
    const value = String(rawKey).trim();
    if (!BASE64_PATTERN.test(value)) {
        return { key: null, problem: "not valid base64" };
    }
    const key = Buffer.from(value, "base64");
    if (key.length < MIN_HMAC_KEY_BYTES) {
        return { key: null, problem: `shorter than ${MIN_HMAC_KEY_BYTES} bytes` };
    }
    return { key };
}

function resolveInteger(setting, env, logger) {
    const raw = env[setting.name];
    if (isBlank(raw)) {
        return setting.default;
    }
    const value = String(raw).trim();
    const parsed = /^\d+$/.test(value) ? Number(value) : NaN;
    if (!Number.isSafeInteger(parsed) || parsed < setting.min) {
        logger.warn(`[cacheConfig] ${setting.name}="${value}" is not an integer >= ${setting.min}, using default ${setting.default}`);
        return setting.default;
    }
    return parsed;
}

/**
 * Risolve la configurazione delle cache
 *
 * @param {Record<string, string|undefined>} env variabili d'ambiente
 * @param {string} rawHmacKey CacheHmacKey letta dal secret, in base64
 * @param {{ info: Function, warn: Function }} [logger]
 * @returns config con modes (modalità effettive), disabled (cache disattivate
 *          da configurazione, con il motivo), hasHmacKey, ttlSec e redis.
 */
function resolveCacheConfig(env, rawHmacKey, logger = console) {
    const disabled = [];

    const modes = {};
    for (const cache of Object.values(CACHE_NAMES)) {
        modes[cache] = resolveMode(cache, env, logger, disabled);
    }

    const { key: hmacKey, problem } = decodeHmacKey(rawHmacKey);
    if (hmacKey === null) {
        // warn solo se una cache configurata non `off` viene spenta, come l'allarme su CacheDisabled
        const forced = HMAC_CACHES.filter((cache) => modes[cache] !== CACHE_MODES.OFF);
        if (forced.length > 0) {
            logger.warn(`[cacheConfig] CacheHmacKey ${problem}, caches ${forced.join(", ")} forced to off`);
        } else {
            logger.info(`[cacheConfig] CacheHmacKey ${problem}, caches ${HMAC_CACHES.join(", ")} stay off`);
        }
        for (const cache of forced) {
            modes[cache] = CACHE_MODES.OFF;
            disabled.push({ cache, reason: DISABLED_REASONS.MISSING_HMAC_KEY });
        }
    }

    const integers = {};
    for (const [field, setting] of Object.entries(INTEGER_SETTINGS)) {
        integers[field] = resolveInteger(setting, env, logger);
    }

    const config = {
        modes,
        disabled,
        hasHmacKey: hmacKey !== null,
        ttlSec: {
            assertion: integers.assertionTtlSec,
            datavault: integers.datavaultTtlSec,
            idpTaglist: integers.idpTaglistTtlSec,
            idpCert: integers.idpCertTtlSec,
            idpCertLatest: integers.idpCertLatestTtlSec,
        },
        redis: {
            endpoint: isBlank(env.REDIS_ENDPOINT) ? "" : String(env.REDIS_ENDPOINT).trim(),
            serverName: isBlank(env.REDIS_SERVER_NAME) ? "" : String(env.REDIS_SERVER_NAME).trim(),
            userId: isBlank(env.USER_ID_REDIS) ? "" : String(env.USER_ID_REDIS).trim(),
            region: isBlank(env.AWS_REGION) ? "" : String(env.AWS_REGION).trim(),
            connectTimeoutMs: integers.connectTimeoutMs,
            commandTimeoutMs: integers.commandTimeoutMs,
            backoffSec: integers.backoffSec,
        },
    };
    Object.defineProperty(config, "hmacKey", { value: hmacKey, enumerable: false });
    return config;
}

const cacheConfig = resolveCacheConfig(process.env, cacheHmacKey);
console.info(
    `[cacheConfig] Effective cache modes: assertion=${cacheConfig.modes.assertion}` +
    ` idp=${cacheConfig.modes.idp} datavault=${cacheConfig.modes.datavault}`
);

export {
    cacheConfig,
    resolveCacheConfig,
    KEY_PREFIX,
    CACHE_MODES,
    CACHE_NAMES,
    DISABLED_REASONS,
    MIN_HMAC_KEY_BYTES,
};
