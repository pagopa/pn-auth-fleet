// Mock client (DefaultApi) delle API IdP keys per i test di idpCertClient.
// Conta le chiamate per chiave (spid, cie, spid:<tag>, cie:<tag>), simula errori

export const SPID_ENTITY_A = "https://idp-a.example.it";
export const SPID_ENTITY_B = "https://idp-b.example.it";
export const CIE_ENTITY = "https://idserver.servizicie.interno.gov.it/idp/profile/SAML2/POST/SSO";

// Tags non in ordine -> getTagsFromInstant ordina la lista
export const TAGS = ["latest", "1700000000", "1600000000"];

// Con TAGS: 1650000000 sceglie [1700000000, 1600000000]; 1750000000 sceglie [latest, 1700000000]
export const INSTANT_NUMERIC_TAGS = "1650000000";
export const INSTANT_LATEST = "1750000000";

export function certFor(type, tag, entityId) {
    return `CERT|${type}|${tag}|${entityId}`;
}

function spidEntityDescriptor(tag, entityId) {
    return `
    <md:EntityDescriptor entityID="${entityId}">
        <md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
            <md:KeyDescriptor use="signing">
                <ds:KeyInfo><ds:X509Data><ds:X509Certificate>${certFor("spid", tag, entityId)}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>
            </md:KeyDescriptor>
            <md:KeyDescriptor use="encryption">
                <ds:KeyInfo><ds:X509Data><ds:X509Certificate>ENCRYPTION</ds:X509Certificate></ds:X509Data></ds:KeyInfo>
            </md:KeyDescriptor>
        </md:IDPSSODescriptor>
    </md:EntityDescriptor>`;
}

export function spidXml(tag, entities = [SPID_ENTITY_A, SPID_ENTITY_B]) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<md:EntitiesDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${
        entities.map((entityId) => spidEntityDescriptor(tag, entityId)).join("")
    }
</md:EntitiesDescriptor>`;
}

export function cieXml(tag) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="${CIE_ENTITY}">
    <IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
        <KeyDescriptor use="signing">
            <ds:KeyInfo><ds:X509Data><ds:X509Certificate>${certFor("cie", tag, CIE_ENTITY)}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>
        </KeyDescriptor>
    </IDPSSODescriptor>
</EntityDescriptor>`;
}

export function apiError(message = "Service Unavailable") {
    return Object.assign(new Error(message), { status: 503 });
}

export class FakeIdpKeysApi {
    constructor({ spidTags = TAGS, cieTags = TAGS } = {}) {
        this.spidTags = spidTags;
        this.cieTags = cieTags;
        this.xml = { spid: (tag) => spidXml(tag), cie: (tag) => cieXml(tag) };
        this.calls = [];
        this.errors = new Map();
        this.held = new Set();
        this.waiting = new Map();
    }

    respond(key, callback, data) {
        this.calls.push(key);
        const deliver = () => {
            const error = this.errors.get(key);
            if (error) {
                callback(error, null, null);
            } else {
                callback(null, data(), null);
            }
        };
        if (this.held.has(key)) {
            this.waiting.set(key, deliver);
        } else {
            deliver();
        }
    }

    release(key) {
        const deliver = this.waiting.get(key);
        if (!deliver) {
            throw new Error(`no pending call for ${key}`);
        }
        this.waiting.delete(key);
        deliver();
    }

    count(key) {
        return this.calls.filter((call) => call === key).length;
    }

    idpKeysSpidGet(callback) {
        this.respond("spid", callback, () => copyIfArray(this.spidTags));
    }

    idpKeysCieGet(callback) {
        this.respond("cie", callback, () => copyIfArray(this.cieTags));
    }

    idpKeysSpidTagGet(tag, callback) {
        this.respond(`spid:${tag}`, callback, () => xmlResponse(this.xml.spid(tag)));
    }

    idpKeysCieTagGet(tag, callback) {
        this.respond(`cie:${tag}`, callback, () => xmlResponse(this.xml.cie(tag)));
    }
}

// null: risposta senza corpo
function xmlResponse(xmlString) {
    if (xmlString === null) {
        return null;
    }
    return { getActualInstance: () => Buffer.from(xmlString, "utf8") };
}

// Una risposta nuova a ogni chiamata, come dall'API; i valori non array restano tali
function copyIfArray(value) {
    return Array.isArray(value) ? [...value] : value;
}

// Lascia completare le promise e i callback già pronti
export function flush() {
    return new Promise((resolve) => setImmediate(resolve));
}
