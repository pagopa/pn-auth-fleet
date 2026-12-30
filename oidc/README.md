# OIDC Lambda

Lambda Node.js che implementa il flusso OIDC con One Identity per l'autenticazione degli utenti CITTADINI su SEND. Esposta tramite API Gateway su due endpoint.

## Flusso

```text
Frontend → GET /oidc/authorize → redirect a One Identity
One Identity → POST /oidc/token → scambia il codice OIDC con un JWT SEND
```

### GET /oidc/authorize

Riceve `idp` (obbligatorio), `aar` e `retrievalId` (opzionali) come query string. Genera `state` e `nonce` come UUID v4, li salva in Redis con TTL configurabile, e restituisce la URL di redirect verso One Identity.

### POST /oidc/token

Riceve `code` e `state` (obbligatori, validati da API Gateway). Legge da Redis i dati associati allo `state` (`nonce`, `idp`, `aar`, `retrievalId`): se lo state non esiste risponde 400. Esegue la token exchange con One Identity, valida l'`id_token` usando il `nonce` letto da Redis, genera il JWT SEND e invalida la chiave Redis dello state. In caso di errore la chiave Redis viene comunque eliminata (nel `finally`).

La `source` viene derivata dai dati Redis: `retrievalId` presente → tipo `TPP` (pagamento via app bancaria); `aar` presente → tipo `QR` (QR code); altrimenti assente. Il JWT di risposta include anche `idp`, `aar` e `retrievalId` letti dallo state Redis.

Il livello SPID/CIE effettivo del login viene letto dal claim `acr` dell'`id_token` e salvato nel session token come `spid_level` (URI completa, es. `https://www.spid.gov.it/SpidL3`). Se `acr` manca viene usato L2, senza bloccare il login. Il campo `level` della risposta riporta lo stesso livello in forma breve (`L2` / `L3`).

## Build

Genera `function.zip` nella root del progetto con il codice e le sole dipendenze di produzione.

```sh
npm run build
```

## Test

La lambda usa `authCommon` e `authCommonTs` come dipendenze locali (`file:../authCommon`, `file:../authCommonTs`). Le loro devDependencies (es. gli `@aws-sdk/*` di `authCommon`) non vengono installate dal `npm ci` della lambda: prima dei test in locale bisogna installare anche le dipendenze dei due package.

```sh
(cd ../authCommon && npm ci)
(cd ../authCommonTs && npm ci)
npm ci
npm test
```

Le variabili d'ambiente per i test sono definite in `src/test/test.utils.ts`.

## Test + coverage + sonar + build (CI/CD)

```sh
npm run test-build
```
