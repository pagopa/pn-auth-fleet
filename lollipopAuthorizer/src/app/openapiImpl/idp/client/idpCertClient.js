import CertDataNotFoundException from "../../../exception/certDataNotFoundException.js";
import IllegalArgumentException from "../../../exception/illegalArgumentException.js";
import InvalidInstantFormatException from "../../../exception/invalidInstantFormatException.js";
import TagListSearchOutOfBoundException from "../../../exception/tagListSearchOutOfBoundException.js";
import EntityIdNotFoundException from '../../../exception/entityIdNotFoundException.js';
import { ErrorRetrievingIdpCertDataException, ErrorCode } from "../../../exception/errorRetrievingIdpCertDataException.js";
import { lollipopConfig,IDP_PROVIDER_CONFIG } from "../../../config/lollipopConsumerRequestConfig.js";
import { cacheConfig } from "../../../cache/cacheConfig.js";
import { idpCertCache } from "../../../cache/idpCertCache.js";
import ApiException from '../../../exception/apiException.js';
import CIECertData from '../model/CIECertData.js';
import SPIDCertData from '../model/SPIDCertData.js';
import DefaultApi from '../api/DefaultApi.js';
import xml2js from "xml2js";


class IdpCertClient {

      idpClientConfig;
      apiClient;
      defaultApi;
      xmlParser;

    constructor(apiClient = {}, idpClientConfig = {}) {
        this.idpClientConfig = idpClientConfig;
        this.apiClient = apiClient;
        this.defaultApi = new DefaultApi(apiClient, idpClientConfig);
        this.xmlParser = new xml2js.Parser({ explicitArray: false });
    }


    /**
    * Retrieve the certification data of the given entityId issued in the same timeframe as the
    * issue instant of the SAML assertion
     * @param entityId Identity Provider ID
     * @param instant Assertion Issue Instant
     * @return the certifications issued before and after the timestamp instant
    */
    async getListCertData(entityId, instant) {
        console.log('[idpCertClient - getListCertData]');
        let listCertData = [];
        const isMissing = !entityId ||  !instant ||
            (typeof entityId === 'string' && entityId.trim().length === 0) ||
            (typeof instant === 'string' && instant.trim().length === 0);
        if (isMissing) {
            throw new IllegalArgumentException("EntityID or Assertion Issue Instant missing");
        }

        //(CIE vs SPID) getListCertData
        try {
            //this.idpClientConfig è settato IDP_PROVIDER_CONFIG nel costruttore - this.idpClientConfig.CIE_ENTITY_ID[0];
            let idpCieEntityId;
            if( process.env.IDP_CLIENT_CIEIDD === undefined || process.env.IDP_CLIENT_CIEIDD === '')
                idpCieEntityId = IDP_PROVIDER_CONFIG.CIE_ENTITY_ID;
            else
                idpCieEntityId = process.env.IDP_CLIENT_CIEIDD;

            if (idpCieEntityId.includes(entityId)) {
                listCertData = await this.getCieCerts(entityId, instant, listCertData, "CIECertData");
            } else {
                listCertData = await this.getSpidCerts(entityId, instant, listCertData, "SPIDCertData");
            }
        } catch (e) {
            if (e instanceof CertDataNotFoundException) {
                throw new ErrorRetrievingIdpCertDataException(
                    ErrorCode.IDP_CERT_DATA_NOT_FOUND,
                    "Could not retrieve certificate data from provider", e);
            }
            throw e;
        }
        return listCertData;
    }


    async getCieCerts(entityId, instant, listCertData, typeOfData){

        console.log("[idpCertClient.getCieCerts]");
        let tagList = [];
        try {
            tagList = await this.getCIETagList(instant); // lista dei tag CIE
        } catch (e) {
            if (e instanceof ApiException ||
                e instanceof TagListSearchOutOfBoundException ||
                e instanceof InvalidInstantFormatException){
                    console.error(`ERROR: Error retrieving certificates tag list: ${e.message}`);
                    throw new CertDataNotFoundException(`Error retrieving certificates tag list: ${e.message}`, e);
            }
            throw e;
        }

        listCertData = await this.processCertTags(tagList, entityId, typeOfData);
        return listCertData;
    }

    //return lista tagList
    async getCIETagList(instant) {
        const tags = await idpCertCache.getOrLoad("cie", cacheConfig.ttlSec.idpTaglist, () => this.loadCIETagList());
        return getTagsFromInstant([...tags], instant);
    }

    async loadCIETagList() {
       let responseAssertion = await new Promise((resolve, reject) => {
            this.defaultApi.idpKeysCieGet((error, data) => {
                if (error) {
                    console.error("Errore nella chiamata idpKeysCieGet: ", error.errorCode, " - Message:", error.message);
                    reject(error);
                    return;
                }
                // Se ha successo, risolve la Promise restituendo i dati (l'Array di tag)
                resolve(data);
            });
        });

        if (!responseAssertion || !Array.isArray(responseAssertion)) {
            throw new Error("La risposta API per i tag CIE non è un Array valido.");
        }
        return toTagListEntry(responseAssertion);
    }

    /*
    * I download dei tag partono insieme e si attendono nell'ordine della lista:
    * risultati ed errore restituito restano quelli del ciclo sequenziale,
    * anche quando le risposte arrivano in un altro ordine.
    **/
    async processCertTags(tagList, entityId, typeOfData) {
        const pending = tagList.map((tag) =>
            this.getCertDataByType(tag, entityId, typeOfData).then(
                (certData) => ({ tag, failed: false, certData }),
                (error) => ({ tag, failed: true, error })
            )
        );

        const listCertData = [];
        for (const result of pending) {
            const { tag, failed, certData, error } = await result;
            if (failed) {
                throw toCertDataNotFound(error, tag);
            }
            if (certData !== null) {
                listCertData.push(certData);
            }
        }
        return listCertData;
    }

    async getCertDataByType(tag, entityId, typeOfData) {
        if (typeOfData === "CIECertData") {
            return this.getCIECertData(tag, entityId);
        }
        if (typeOfData === "SPIDCertData") {
            return this.getSPIDCertData(tag, entityId);
        }
        return undefined;
    }

    async getCIECertData(tag, entityId) {
        const metadata = await idpCertCache.getOrLoad(`cie:${tag}`, metadataTtlSec(tag), () => this.loadCIEMetadata(tag));

        let entityList = unpackNestedSignature( metadata, entityId , 'CIE');

        return getEntityData(entityList, tag, entityId, new CIECertData());
    }

    // Download e parsing del metadata CIE di un tag (dato che va in cache)
    async loadCIEMetadata(tag) {
        let responseData;
        try {
            responseData = await new Promise((resolve, reject) => {
                // Chiama il metodo API, passando il callback come ultimo argomento
                this.defaultApi.idpKeysCieTagGet(tag, (error, data, response) => {
                    if (error) {
                        // Se c'è un errore, rigetta la Promise
                        console.error("Errore nella chiamata idpKeysCieTagGet:", error.errorCode, " - Message:", error.message);
                        reject(error);
                        return;
                    }
                    // 'data' contiene l'oggetto CertData deserializzato
                    resolve(data);
                });
            });
        } catch (error) {
            console.error("Errore nella chiamata idpKeysCieTagGet: ", error.errorCode, " - Message:", error.message);
            throw new EntityIdNotFoundException(`Error retrieving certificates tag list: ${error.message}`, error);
        }

        if (responseData === null || responseData === undefined) {
            // Se l'API restituisce 204 No Content o un corpo vuoto,
            // significa che il certificato non è stato trovato per quel tag/entityId.
            // Lanciamo l'eccezione di business attesa.
            console.error(`ERROR: No certificate data found for tag: ${tag}`);
            throw new EntityIdNotFoundException(`No certificate data found for tag: ${tag}`);
        }

        const responseAssertion = responseData.getActualInstance();  //certData
        if (!Buffer.isBuffer(responseAssertion)) {
            // Gestione di un caso in cui la risposta non è un Buffer come atteso
            throw new Error("Risposta API non è un Buffer XML come previsto.");
        }
        const xmlString = responseAssertion.toString('utf8');
        const entitiesDescriptorObject = await this.parseMetadata(xmlString);

        return toMetadataEntry(entitiesDescriptorObject, xmlString, 'CIE');
    }

    parseMetadata(xmlString) {
        return new Promise((resolve, reject) => {
            this.xmlParser.parseString(xmlString, (err, result) => {
                if (err) {
                    reject(new ApiException(`Errore durante il parsing XML del certificato: ${err.message}`));
                    return;
                }
                resolve(result);
            });
        });
    }

    // SPID
    async getSpidCerts(entityId, instant, listCertData, typeOfData){

        console.log("[idpCertClient.getSpidCerts]");
        let tagList = [];
        try {
            tagList = await this.getSPIDTagList(instant); // lista dei tag SPID
        } catch (e) {
            if (e instanceof ApiException ||
                e instanceof TagListSearchOutOfBoundException ||
                e instanceof InvalidInstantFormatException) {
                    console.error(`ERROR: Error retrieving certificates tag list: ${e.message}`);
                    throw new CertDataNotFoundException(`Error retrieving certificates tag list: ${e.message}`, e);
            }
            throw e;
        }

        listCertData = await this.processCertTags(tagList, entityId, typeOfData);
        return listCertData;
    }


    //return lista tagList
    async getSPIDTagList(instant) {
        console.log("[idpCertClient.getSPIDTagList]");
        const tags = await idpCertCache.getOrLoad("spid", cacheConfig.ttlSec.idpTaglist, () => this.loadSPIDTagList());
        return getTagsFromInstant([...tags], instant);
    }

    async loadSPIDTagList() {
        let responseAssertion = await new Promise((resolve, reject) => {
            this.defaultApi.idpKeysSpidGet((error, data) => {
                if (error) {
                    console.error("Errore nella chiamata idpKeysSpidGet: ", error.errorCode, " - Message:", error.message);
                    reject(error);
                    return;
                }
                // Se ha successo, risolvi la Promise restituendo i dati (l'Array di tag)
                resolve(data);
            });
        });

        if (!responseAssertion || !Array.isArray(responseAssertion)) {
            throw new Error("La risposta API per i tag SPID non è un Array valido.");
        }
        return toTagListEntry(responseAssertion);
    }


    async getSPIDCertData(tag, entityId) {
        console.log("[idpCertClient.getSPIDCertData]");
        const metadata = await idpCertCache.getOrLoad(`spid:${tag}`, metadataTtlSec(tag), () => this.loadSPIDMetadata(tag));

        let entityList = unpackNestedSignature( metadata, entityId , 'SPID');

        return getEntityData(entityList, tag, entityId, new SPIDCertData());
    }

    // Download e parsing del metadata SPID di un tag (dato che va in cache)
    async loadSPIDMetadata(tag) {
        let responseData;
        try {
            responseData = await new Promise((resolve, reject) => {
                // Chiama il metodo API, passando il callback come ultimo argomento
                this.defaultApi.idpKeysSpidTagGet(tag, (error, data, response) => {
                    if (error) {
                        // Se c'è un errore, rigetta la Promise
                        console.error('Errore nella chiamata idpKeysSpidTagGet: ', error.errorCode, " - Message:", error.message);
                        reject(error);
                        return;
                    }
                    // 'data' contiene l'oggetto CertData deserializzato
                    resolve(data);
                });
            });

        } catch (error) {
            console.error('Errore nella chiamata idpKeysSpidTagGet: ', error.errorCode, " - Message:", error.message);
            throw new EntityIdNotFoundException(`Error retrieving certificates tag list: ${error.message}`, error);
        }

        if (responseData === null || responseData === undefined) {
            // Se l'API restituisce 204 No Content o un corpo vuoto,
            // significa che il certificato non è stato trovato per quel tag/entityId.
            // Lanciamo l'eccezione di business attesa.
            console.error(`ERROR: No certificate data found for tag: ${tag}`);
            throw new EntityIdNotFoundException(`No certificate data found for tag: ${tag}`);
        }

        const responseAssertion = responseData.getActualInstance();  //certData
        if (!Buffer.isBuffer(responseAssertion)) {
            // Gestione di un caso in cui la risposta non è un Buffer come atteso
            throw new Error('Risposta API non è un Buffer XML come previsto.');
        }
        const xmlString = responseAssertion.toString('utf8');
        const entitiesDescriptorObject = await this.parseMetadata(xmlString);

        return toMetadataEntry(entitiesDescriptorObject, xmlString, 'SPID');
    }

} // FINE CLASSE IdpCertClient


    const LATEST_TAG = "latest";

    // I metadata di `latest` cambiano a ogni aggiornamento del registro IdP: TTL breve
    function metadataTtlSec(tag) {
        return tag === LATEST_TAG ? cacheConfig.ttlSec.idpCertLatest : cacheConfig.ttlSec.idpCert;
    }

    /*
    * Voce della cache per la lista dei tag
    **/
    function toTagListEntry(tags) {
        return {
            value: Object.freeze([...tags]),
            text: JSON.stringify([...tags].sort()),
            storable: tags.length > 0,
        };
    }

    /*
    * Voce della cache per un metadata
    **/
    function toMetadataEntry(entitiesDescriptorObject, xmlString, tipo) {
        return {
            value: entitiesDescriptorObject,
            text: xmlString,
            storable: hasSigningCertificates(entitiesDescriptorObject, tipo),
        };
    }

    /*
    * La voce vale per tutti gli entityId del tag: si salva solo se almeno un IdP ha un
    * certificato di firma, letto con lo stesso percorso di unpackNestedSignature
    **/
    function hasSigningCertificates(entitiesDescriptorObject, tipo) {
        const nameSpace = tipo === 'SPID' ? lollipopConfig.NAMESPACE_TAG : '';
        const root = tipo === 'SPID'
            ? entitiesDescriptorObject?.[nameSpace + lollipopConfig.ENTITIES_DESCRIPTOR_TAG]
            : entitiesDescriptorObject;
        return toArray(root?.[nameSpace + lollipopConfig.ENTITY_DESCRIPTOR_TAG])
            .some((entityDescriptor) => signingCertificates(entityDescriptor, nameSpace).length > 0);
    }

    function signingCertificates(entityDescriptor, nameSpace) {
        const idpssoDescriptor = entityDescriptor?.[nameSpace + lollipopConfig.IDPSSO_DESCRIPTOR_TAG];
        if (!idpssoDescriptor) {
            return [];
        }
        const keyDescriptorsList = getKeyDescriptorsList(idpssoDescriptor, nameSpace + lollipopConfig.KEY_DESCRIPTOR_TAG);
        return getExtractedSignatureList(getListX509Data(getKeyInfosList(keyDescriptorsList)));
    }

    function toCertDataNotFound(e, tag) {
        if (e instanceof ApiException || e instanceof EntityIdNotFoundException) {
            console.error(`ERROR: Error retrieving certificate data for tag ${tag}: ${e.message}`);
            return new CertDataNotFoundException(
                `Error retrieving certificate data for tag ${tag}: ${e.message}`, e );
        }
        return e;
    }




    function getTagsFromInstant(tagList, instant) {
        console.log("[idpCertClient.getTagsFromInstant]");
        const newTagList = [];
        const latest = "latest";
        const longInstant = getLongInstant(instant);
        const latestIndex = tagList.indexOf(latest);
        const latestRemoved = latestIndex !== -1;
        if (latestRemoved) {
            tagList.splice(latestIndex, 1);
        }
        tagList.sort();
        if (latestRemoved) {
            tagList.push(latest);
        }

        let index = Math.floor(tagList.length / 2);
        let notFound = true;
        // Eseguo la ricerca
        while (notFound) {
            try {
                if (isTagListAlreadyFiltered(tagList, latest, longInstant)) {
                    return tagList;
                }
                const upperTag = tagList[index];
                const lowerTag = tagList[index - 1];
                if (upperTagIsHigherOrLatest(latest, longInstant, upperTag)) {
                    if (longInstant >= Number(lowerTag)) {
                        notFound = false;
                        newTagList.push(upperTag);
                        newTagList.push(lowerTag);
                    } else {
                        index -= 1;
                    }
                } else {
                    index += 1;
                }
            } catch (e) {
                console.error(`ERROR: Error finding the tags relative to assertion instant ${instant}. Original error: ${e.message}`);
                throw new TagListSearchOutOfBoundException(
                  `Error finding the tags relative to assertion instant ${instant}. Original error: ${e.message}`, e );
            }
        }
        return newTagList;
    }

    function getLongInstant(instant) {
        let longInstant;
        try {
            longInstant = Number(instant);
            if (isNaN(longInstant)) {
                throw new Error("Invalid number format");
            }
        } catch (e) {
            console.error(`The given instant ${instant} is not a valid timestamp`);
            throw new InvalidInstantFormatException(`The given instant ${instant} is not a valid timestamp`);
        }
        return Math.floor(longInstant);
    }

    function isTagListAlreadyFiltered(tagList, latest, longInstant) {

        if (tagList.length <= 2) {
            if (tagList.length === 0) {
                return false;
            }
            const firstTimestamp = tagList[0];
            const isLatest = firstTimestamp === latest;
            const isLowerThanInstant =
                !isLatest && Number(firstTimestamp) <= longInstant;
            return isLatest || isLowerThanInstant;
        }
        return false;
    }

    function upperTagIsHigherOrLatest(latest, longInstant, upperTag) {
        const isLatest = upperTag === latest;
        const isHigherOrEqual = longInstant <= Number(upperTag);
        return isLatest || isHigherOrEqual;
    }


    /*itera su una lista di descrittori di entità, cercando una corrispondenza con l'ID entità
    * e se lo trova costruisce un nuovo oggetto IdpCertData
    * data === entitiesDescriptorObject.EntitiesDescriptor
    **/
    function getEntityData(entityList, tag, entityId, obj) {
        console.log("[idpCertClient.getEntityData]");
        const newData = obj;
        if (!Array.isArray(entityList) ){
            console.error('ERROR: La struttura XML parsata è inattesa o la lista EntityDescriptor è vuota.');
            throw new Error('La struttura XML parsata è inattesa o la lista EntityDescriptor è vuota.');
        }
        const allCerts = entityList.filter(e => e !== undefined);
        if (allCerts.length > 0) {
            newData.entityId = entityId;
            newData.tag = tag;
            newData.certData = allCerts;
            return newData;
        }
        console.error(`ERROR: Cert for entityID ${entityId} not found`);
        throw new EntityIdNotFoundException(`Cert for entityID ${entityId} not found`);
    }


    //@JsonProperty("IDPSSODescriptor")
   function unpackNestedSignature( entitiesDescriptorObject, entityId, tipo) {
        console.log("[idpCertClient.unpackNestedSignature]");
       let nameSpace = '';
       let entitiesDescriptorRoot = entitiesDescriptorObject;
       if(tipo === 'SPID'){
            nameSpace = lollipopConfig.NAMESPACE_TAG;
            entitiesDescriptorRoot = entitiesDescriptorObject[nameSpace + lollipopConfig.ENTITIES_DESCRIPTOR_TAG];
       }
       const entityDescriptors = entitiesDescriptorRoot[nameSpace + lollipopConfig.ENTITY_DESCRIPTOR_TAG];

        let entityDescriptorList = [];
        if (Array.isArray(entityDescriptors)) {
            entityDescriptorList = entityDescriptors
                .filter(el => {
                    return el['$'] && el['$'].entityID === entityId;
            });
        } else if (entityDescriptors && typeof entityDescriptors === 'object') {
            const entityDescriptorsFound = entityDescriptors;
            const currentEntityID = entityDescriptorsFound['$'] ? entityDescriptorsFound['$'].entityID : null;
            if (currentEntityID === entityId) {
                entityDescriptorList.push(entityDescriptorsFound);
            }
        }
        console.log("entityDescriptorList : ", entityDescriptorList[0]);

       const entityDescriptor = entityDescriptorList[0];
       if (entityDescriptor !== undefined && entityDescriptor[nameSpace + lollipopConfig.IDPSSO_DESCRIPTOR_TAG]){

           const idpssoDescriptor = entityDescriptor[nameSpace + lollipopConfig.IDPSSO_DESCRIPTOR_TAG];
           const keyDescriptorsList = getKeyDescriptorsList(idpssoDescriptor, nameSpace + lollipopConfig.KEY_DESCRIPTOR_TAG);

           const keyInfosList = getKeyInfosList(keyDescriptorsList);
           const listX509Data = getListX509Data(keyInfosList);
           const extractedSignatureList = getExtractedSignatureList(listX509Data);
           return extractedSignatureList;
       }else
            throw new ErrorRetrievingIdpCertDataException('La struttura XML parsata è inattesa in quanto manca il tag IDPSSODescriptor');
   }

   function toArray(value) {
       if (Array.isArray(value)) return value;
       if (value != null) return [value];
       return [];
   }

   function getKeyDescriptorsList(idpssoDescriptor, KeyDescriptor) {
       return toArray(idpssoDescriptor[KeyDescriptor])
           .filter(el => el['$'] && el['$'].use === "signing");
   }

   function getKeyInfosList(keyDescriptorsList) {
       const keyInfosList = [];
       for (const keyDescriptor of keyDescriptorsList) {
           keyInfosList.push(...toArray(keyDescriptor[lollipopConfig.DS_KEYINFO_TAG]));
       }
       return keyInfosList;
   }

   function getListX509Data(keyInfosList) {
       const listX509Data = [];
       for (const keyInfo of keyInfosList) {
           listX509Data.push(...toArray(keyInfo[lollipopConfig.DS_X509DATA_TAG]));
       }
       return listX509Data;
   }


  function getExtractedSignatureList(listX509Data) {
       const extractedSignatureList = [];
       for (const x509Data of listX509Data) {
           extractedSignatureList.push(...toArray(x509Data[lollipopConfig.DS_X509CERTIFICATE_TAG]));
       }
       return extractedSignatureList;
   }


export default IdpCertClient;
