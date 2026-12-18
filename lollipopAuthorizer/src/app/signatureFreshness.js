const FRESHNESS_MODES = { OFF: "off", LOG: "log", ENFORCE: "enforce" };
const VALID_MODES = new Set(Object.values(FRESHNESS_MODES));

// Valori della dimensione `Reason` della metrica `SignatureFreshnessViolation`
const VIOLATION_REASONS = { TOO_OLD: "too_old", FUTURE: "future", MISSING: "missing" };

const INTEGER_SETTINGS = {
    maxAgeSec: { name: "LOLLIPOP_SIGNATURE_MAX_AGE_SEC", default: 300, min: 1 },
    maxFutureSec: { name: "LOLLIPOP_SIGNATURE_MAX_FUTURE_SEC", default: 60, min: 0 },
};

function readValue(env, name) {
    return String(env[name] ?? "").trim();
}

function resolveMode(env, logger) {
    const mode = readValue(env, "LOLLIPOP_SIGNATURE_FRESHNESS_MODE").toLowerCase();
    if (mode === "") {
        return FRESHNESS_MODES.LOG;
    }
    if (VALID_MODES.has(mode)) {
        return mode;
    }
    logger.warn(`[signatureFreshness] LOLLIPOP_SIGNATURE_FRESHNESS_MODE has an invalid value, using ${FRESHNESS_MODES.LOG}`);
    return FRESHNESS_MODES.LOG;
}

function resolveInteger(setting, env, logger) {
    const value = readValue(env, setting.name);
    if (value === "") {
        return setting.default;
    }
    const parsed = /^\d+$/.test(value) ? Number(value) : NaN;
    if (!Number.isSafeInteger(parsed) || parsed < setting.min) {
        logger.warn(`[signatureFreshness] ${setting.name}="${value}" is not an integer >= ${setting.min}, using default ${setting.default}`);
        return setting.default;
    }
    return parsed;
}

/**
 * Risolve la configurazione del controllo di freschezza su `created`
 *
 * @param {Record<string, string|undefined>} env variabili d'ambiente
 * @param {{ warn: Function }} [logger]
 * @returns {{ mode: string, maxAgeSec: number, maxFutureSec: number }}
 */
function resolveSignatureFreshnessConfig(env, logger = console) {
    return {
        mode: resolveMode(env, logger),
        maxAgeSec: resolveInteger(INTEGER_SETTINGS.maxAgeSec, env, logger),
        maxFutureSec: resolveInteger(INTEGER_SETTINGS.maxFutureSec, env, logger),
    };
}

const signatureFreshnessConfig = resolveSignatureFreshnessConfig(process.env);

/**
 * Confronta `created` con l'ora corrente
 *
 * @param {number|null} created istante della firma in secondi epoch, letto dai parametri firmati
 * @param {{ mode: string, maxAgeSec: number, maxFutureSec: number }} config
 * @param {number} [nowMs]
 * @returns {{ reason: string, skewSec?: number }|null} null se non c'è violazione.
 *          skewSec è positivo per una firma vecchia, negativo per una nel futuro.
 */
function findFreshnessViolation(created, config, nowMs = Date.now()) {
    if (config.mode === FRESHNESS_MODES.OFF) {
        return null;
    }
    if (created === null) {
        return { reason: VIOLATION_REASONS.MISSING };
    }
    const skewSec = Math.floor(nowMs / 1000) - created;
    if (skewSec > config.maxAgeSec) {
        return { reason: VIOLATION_REASONS.TOO_OLD, skewSec };
    }
    if (skewSec < -config.maxFutureSec) {
        return { reason: VIOLATION_REASONS.FUTURE, skewSec };
    }
    return null;
}

export {
    FRESHNESS_MODES,
    VIOLATION_REASONS,
    signatureFreshnessConfig,
    resolveSignatureFreshnessConfig,
    findFreshnessViolation,
};
