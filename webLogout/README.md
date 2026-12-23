# WebLogout

API autenticata tramite `jwtAuthorizer` invocata dal frontend al logout.
Il token viene scritto in Redis per essere invalidato.

N.B.
Il file `env.test` è usato solo per i test. Le variabile d'ambiente della lambda sono iniettate dallo script del microservice.

## Build

Il comando di seguito genera lo zip `function.zip` contenente il codice della lambda comprensivo di tutte le dipendenze

```script
npm run build
```

## Esecuzione test

La lambda usa `authCommon` come dipendenza locale (`file:../authCommon`). Gli `@aws-sdk/*` sono nelle devDependencies di `authCommon` e non vengono installati dal `npm ci` della lambda: prima dei test in locale bisogna installare anche le dipendenze di `authCommon`.

```script
(cd ../authCommon && npm ci)
npm ci
npm test
```

`npm run build` (e quindi anche `test-build`) esegue `npm prune --production` in `authCommon` e rimuove le devDependencies: per rilanciare i test dopo una build ripetere `(cd ../authCommon && npm ci)`.

## Esecuzione test, coverage, sonar e build per pipeline

Comando eseguito dalla pipeline

```script
npm run test-build
```
