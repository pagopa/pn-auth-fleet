import { decode, verify } from "jsonwebtoken";
import { ValidationException, getAWSParameterStore } from "pn-auth-common-ts";
import { getPublicKey } from "../../app/handlers/oidcToken/utils/PublicKey";
import {
    isIssuerValid,
    isTaxIdValid,
    validateOneIdentityIdToken,
} from "../../app/handlers/oidcToken/validation/TokenValidation";
import { tokenNonce } from "../__mock__/event.mock";
import { oneIdentityClientIdMock } from "../__mock__/oneIdentity.mock";
import { oneIdentityDecodedTokenMock } from "../__mock__/token.mock";
import { setupEnv } from "../test.utils";

jest.mock("jsonwebtoken");
jest.mock("pn-auth-common-ts", () => ({
  __esModule: true,
  ...jest.requireActual("pn-auth-common-ts"),
  getAWSParameterStore: jest.fn(),
}));
jest.mock("../../app/handlers/oidcToken/utils/PublicKey.ts");

const mockDecode = decode as jest.MockedFunction<typeof decode>;
const mockVerify = verify as jest.MockedFunction<typeof verify>;
const mockGetAWSParameterStore = getAWSParameterStore as jest.MockedFunction<
  typeof getAWSParameterStore
>;
const mockGetPublicKey = getPublicKey as jest.MockedFunction<
  typeof getPublicKey
>;

describe("validateOneIdentityIdToken", () => {
  const validToken = "valid-jwt-token";
  const mockIdp = "https://id.lepida.it/idp/shibboleth";

  beforeEach(() => {
    jest.clearAllMocks();
    setupEnv();

    mockGetPublicKey.mockResolvedValue("mock-public-key");
    mockVerify.mockReturnValue({} as any);
  });

  it("should throw ValidationException when token is null", async () => {
    mockDecode.mockReturnValue(null);

    await expect(
      validateOneIdentityIdToken({
        oneIdentityIdToken: validToken,
        nonce: tokenNonce,
        idp: mockIdp,
        oneIdentityClientId: oneIdentityClientIdMock,
      }),
    ).rejects.toThrow(new ValidationException("Token is not valid"));
  });

  it("should throw ValidationException for invalid algorithm", async () => {
    mockDecode.mockReturnValue({
      ...oneIdentityDecodedTokenMock,
      header: { ...oneIdentityDecodedTokenMock.header, alg: "HS256" },
    } as any);

    await expect(
      validateOneIdentityIdToken({
        oneIdentityIdToken: validToken,
        nonce: tokenNonce,
        idp: mockIdp,
        oneIdentityClientId: oneIdentityClientIdMock,
      }),
    ).rejects.toThrow(new ValidationException("Invalid algorithm"));
  });

  it("should throw ValidationException for invalid audience", async () => {
    mockDecode.mockReturnValue({
      ...oneIdentityDecodedTokenMock,
      payload: {
        ...oneIdentityDecodedTokenMock.payload,
        aud: "invalid-audience",
      },
    } as any);

    await expect(
      validateOneIdentityIdToken({
        oneIdentityIdToken: validToken,
        nonce: tokenNonce,
        idp: mockIdp,
        oneIdentityClientId: oneIdentityClientIdMock,
      }),
    ).rejects.toThrow(new ValidationException("Invalid Audience"));
  });

  it("should throw ValidationException for invalid issuer", async () => {
    mockDecode.mockReturnValue({
      ...oneIdentityDecodedTokenMock,
      payload: {
        ...oneIdentityDecodedTokenMock.payload,
        iss: "invalid-issuer",
      },
    } as any);

    await expect(
      validateOneIdentityIdToken({
        oneIdentityIdToken: validToken,
        nonce: tokenNonce,
        idp: mockIdp,
        oneIdentityClientId: oneIdentityClientIdMock,
      }),
    ).rejects.toThrow(new ValidationException("Issuer not known"));
  });

  it("should throw ValidationException for blocked tax ID", async () => {
    process.env.ALLOWED_TAXIDS_PARAMETER = "allowed-taxids";
    mockGetAWSParameterStore.mockResolvedValue("some-other-taxid");
    mockDecode.mockReturnValue(oneIdentityDecodedTokenMock as any);

    await expect(
      validateOneIdentityIdToken({
        oneIdentityIdToken: validToken,
        nonce: tokenNonce,
        idp: mockIdp,
        oneIdentityClientId: oneIdentityClientIdMock,
      }),
    ).rejects.toThrow(new ValidationException("TaxId not allowed"));
  });

  it("should throw ValidationException for invalid nonce", async () => {
    mockDecode.mockReturnValue({
      ...oneIdentityDecodedTokenMock,
      payload: {
        ...oneIdentityDecodedTokenMock.payload,
        nonce: "invalid-nonce",
      },
    } as any);

    await expect(
      validateOneIdentityIdToken({
        oneIdentityIdToken: validToken,
        nonce: tokenNonce,
        idp: mockIdp,
        oneIdentityClientId: oneIdentityClientIdMock,
      }),
    ).rejects.toThrow(new ValidationException("Invalid nonce"));
  });

  it("should successfully validate token with wildcard tax ID", async () => {
    process.env.ALLOWED_TAXIDS_PARAMETER = "allowed-taxids";
    mockGetAWSParameterStore.mockResolvedValue("*");
    mockDecode.mockReturnValue(oneIdentityDecodedTokenMock as any);

    const result = await validateOneIdentityIdToken({
      oneIdentityIdToken: validToken,
      nonce: tokenNonce,
      idp: mockIdp,
      oneIdentityClientId: oneIdentityClientIdMock,
    });

    expect(result).toEqual(oneIdentityDecodedTokenMock.payload);
    expect(mockVerify).toHaveBeenCalledWith(validToken, "mock-public-key");
  });

  it("should return true when parameter store returns empty string", async () => {
    process.env.ALLOWED_TAXIDS_PARAMETER = "allowed-taxids";
    mockGetAWSParameterStore.mockResolvedValue("");
    mockDecode.mockReturnValue(oneIdentityDecodedTokenMock as any);

    const result = await validateOneIdentityIdToken({
      oneIdentityIdToken: validToken,
      nonce: tokenNonce,
      idp: mockIdp,
      oneIdentityClientId: oneIdentityClientIdMock,
    });
    expect(result).toEqual(oneIdentityDecodedTokenMock.payload);
  });

  it("should throw ValidationException verification fails", async () => {
    mockDecode.mockReturnValue(oneIdentityDecodedTokenMock as any);
    mockGetPublicKey.mockResolvedValue("mock-public-key-1");

    // All keys fail
    mockVerify.mockImplementation(() => {
      throw new Error("Invalid signature");
    });

    await expect(
      validateOneIdentityIdToken({
        oneIdentityIdToken: validToken,
        nonce: tokenNonce,
        idp: mockIdp,
        oneIdentityClientId: oneIdentityClientIdMock,
      }),
    ).rejects.toThrow(new ValidationException("Invalid signature"));

    expect(mockVerify).toHaveBeenCalledTimes(1);
  });

  it("should handle non Error exceptions during JWT verification", async () => {
    mockDecode.mockReturnValue(oneIdentityDecodedTokenMock as any);
    mockGetPublicKey.mockResolvedValue("mock-public-key");
    mockVerify.mockImplementation(() => {
      throw "String error";
    });

    await expect(
      validateOneIdentityIdToken({
        oneIdentityIdToken: validToken,
        nonce: tokenNonce,
        idp: mockIdp,
        oneIdentityClientId: oneIdentityClientIdMock,
      }),
    ).rejects.toThrow(new ValidationException("JWT verification failed"));
  });

  it.each([
    ["matches", mockIdp, false],
    ["differs from", "https://other-idp.it", true],
    ["is missing, unlike", undefined, true],
  ])(
    "should return the payload when idpEntityId %s the requested idp",
    async (_, idpEntityId, shouldWarn) => {
      const payload = { ...oneIdentityDecodedTokenMock.payload, idpEntityId };
      mockDecode.mockReturnValue({ ...oneIdentityDecodedTokenMock, payload } as any);
      const warnSpy = jest.spyOn(console, "warn").mockImplementation();

      const result = await validateOneIdentityIdToken({
        oneIdentityIdToken: validToken,
        nonce: tokenNonce,
        idp: mockIdp,
        oneIdentityClientId: oneIdentityClientIdMock,
      });
      const warnCalls = [...warnSpy.mock.calls];
      warnSpy.mockRestore();

      expect(result).toEqual(payload);
      expect(warnCalls).toEqual(
        shouldWarn
          ? [["IdP mismatch between Redis state idp=%s and One Identity idToken idpEntityId=%s", mockIdp, idpEntityId]]
          : [],
      );
    },
  );
});

describe("isIssuerValid", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setupEnv();
  });

  it("should return true for allowed issuer", () => {
    const issuer = "https://uat.oneid.pagopa.it";

    expect(isIssuerValid(issuer)).toBe(true);
  });

  it("should return false for disallowed issuer", () => {
    const issuer = "https://disallowed-issuer.com";

    expect(isIssuerValid(issuer)).toBe(false);
  });

  it("should return false if ALLOWED_ISSUER env var is not set", () => {
    delete process.env.ALLOWED_ISSUER;
    const issuer = "https://uat.oneid.pagopa.it";

    expect(isIssuerValid(issuer)).toBe(false);
  });
});

describe("isTaxIdValid", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setupEnv();
  });

  it("should return true when no ALLOWED_TAXIDS_PARAMETER is set", async () => {
    delete process.env.ALLOWED_TAXIDS_PARAMETER;

    const result = await isTaxIdValid("any-tax-id");
    expect(result).toBe(true);
  });

  it("should return true when ALLOWED_TAXIDS_PARAMETER is set to *", async () => {
    process.env.ALLOWED_TAXIDS_PARAMETER = "allowed-taxids";
    mockGetAWSParameterStore.mockResolvedValue("*");

    const result = await isTaxIdValid("any-tax-id");
    expect(result).toBe(true);
  });

  it("should return true for allowed tax ID", async () => {
    process.env.ALLOWED_TAXIDS_PARAMETER = "allowed-taxids";
    mockGetAWSParameterStore.mockResolvedValue("tax-id-1,tax-id-2,any-tax-id");

    const result = await isTaxIdValid("any-tax-id");
    expect(result).toBe(true);
  });

  it("should return false for disallowed tax ID", async () => {
    process.env.ALLOWED_TAXIDS_PARAMETER = "allowed-taxids";
    mockGetAWSParameterStore.mockResolvedValue("tax-id-1,tax-id-2");

    const result = await isTaxIdValid("dissalowed-tax-id");
    expect(result).toBe(false);
  });

  it("should return false for explicitly blocked tax ID", async () => {
    process.env.ALLOWED_TAXIDS_PARAMETER = "allowed-taxids";
    mockGetAWSParameterStore.mockResolvedValue(
      "tax-id-1,tax-id-2,!blocked-tax-id",
    );

    const result = await isTaxIdValid("blocked-tax-id");
    expect(result).toBe(false);
  });

  it("should handle blocked tax ID with wildcard present", async () => {
    process.env.ALLOWED_TAXIDS_PARAMETER = "allowed-taxids";
    mockGetAWSParameterStore.mockResolvedValue("*,!blocked-tax-id");

    const result = await isTaxIdValid("blocked-tax-id");
    expect(result).toBe(false);
  });

  it("should allow tax ID when wildcard is present despite explicit block check order", async () => {
    process.env.ALLOWED_TAXIDS_PARAMETER = "allowed-taxids";
    mockGetAWSParameterStore.mockResolvedValue("*,!blocked-tax-id");

    const result = await isTaxIdValid("ALLOWEDTAXID");
    expect(result).toBe(true);
  });

  it("should return true when parameter store returns empty string", async () => {
    process.env.ALLOWED_TAXIDS_PARAMETER = "allowed-taxids";
    mockGetAWSParameterStore.mockResolvedValue("");

    const result = await isTaxIdValid("any-tax-id");
    expect(result).toBe(true);
  });

  it("should return false when parameter store retrieval fails", async () => {
    process.env.ALLOWED_TAXIDS_PARAMETER = "allowed-taxids";
    mockGetAWSParameterStore.mockRejectedValue(new Error("AWS error"));

    const result = await isTaxIdValid("any-tax-id");
    expect(result).toBe(false);
  });

  it("should return false when taxIdCode is undefined and not in wildcard mode", async () => {
    process.env.ALLOWED_TAXIDS_PARAMETER = "allowed-taxids";
    mockGetAWSParameterStore.mockResolvedValue("tax-id-1,tax-id-2");

    const result = await isTaxIdValid(undefined);
    expect(result).toBe(false);
  });
});
