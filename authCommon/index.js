const AllowedIssuerDao = require("./app/modules/dao/AllowedIssuerDao");
const UrlDownloader = require("./app/modules/http/UrlDownloader");
const JwtAttributesDao = require("./app/modules/dao/JwtAttributesDao");
const SqsHandler = require("./app/modules/aws/SQSFunctions");
const RedisHandler = require("./app/modules/aws/RedisFunctions");
const MetricsHandler = require("./app/modules/aws/MetricsHandler");
const DTO = require("./app/modules/dto");
const S3Functions = require("./app/modules/aws/S3Functions");
const { RADD_RESOLVER_NAME, ATTR_PREFIX, ISS_PREFIX, REDIS_PN_SESSION_PREFIX } = require("./app/modules/dao/constants");

const { prepareJWKSRenewTimeMetric } = require("./app/modules/utils/metricsUtils");
const apiGatewayUtils = require("./app/modules/utils/apiGatewayUtils");
const { maskString } = require("./app/modules/utils/stringUtils");
const KmsJwtVerifier = require("./app/modules/aws/KmsJwtVerifier");
const ValidationException = require("./app/modules/exception/ValidationException");
const { validateLollipop } = require("./app/modules/lollipop/validateLollipop");
const { getSpidLevelFromAssertion } = require("./app/modules/lollipop/assertionSpidLevel");
const LollipopValidationError = require("./app/modules/lollipop/LollipopValidationError");

module.exports = {
  AllowedIssuerDao,
  DTO,
  UrlDownloader,
  JwtAttributesDao,
  SqsHandler,
  RedisHandler,
  MetricsHandler,
  S3Functions,
  COMMON_CONSTANTS: { RADD_RESOLVER_NAME, ATTR_PREFIX, ISS_PREFIX, REDIS_PN_SESSION_PREFIX },
  prepareJWKSRenewTimeMetric,
  apiGatewayUtils,
  maskString,
  KmsJwtVerifier,
  ValidationException,
  validateLollipop,
  getSpidLevelFromAssertion,
  LollipopValidationError,
};
