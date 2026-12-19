import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  COSE_ALG_ES256,
  COSE_ALG_RS256,
  derEcdsaToP1363,
  p1363ToDerEcdsa,
  verifyWebAuthnAssertion,
} from "../src/auth/biometricService";
import type { StoredWebAuthnCredential } from "../src/auth/biometricService";
import { bytesToBase64Url, encodeUtf8 } from "../src/auth/cryptoVault";

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
  return new Uint8Array(digest);
}

async function buildAuthenticatorData(
  rpId: string,
  flags: number,
  signCount = 1,
): Promise<Uint8Array> {
  const rpIdHash = await sha256(encodeUtf8(rpId));
  const authData = new Uint8Array(37);
  authData.set(rpIdHash, 0);
  authData[32] = flags;
  const view = new DataView(authData.buffer);
  view.setUint32(33, signCount, false);
  return authData;
}

function buildClientDataJSON(payload: {
  readonly type: string;
  readonly challenge: string;
  readonly origin: string;
}): Uint8Array {
  return encodeUtf8(JSON.stringify(payload));
}

async function buildSignedPayload(
  authData: Uint8Array,
  clientDataJSON: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const clientHash = await sha256(clientDataJSON);
  const buf = new ArrayBuffer(authData.byteLength + clientHash.byteLength);
  const out = new Uint8Array(buf);
  out.set(authData, 0);
  out.set(clientHash, authData.byteLength);
  return out;
}

describe("2. WebAuthn 4-Layer Verification (rpIdHash, UP/UV flags, origin/challenge, ES256 & RS256 signatures)", () => {
  const RP_ID = "tanage.example.com";
  const ORIGIN = "https://tanage.example.com";
  const CHALLENGE = bytesToBase64Url(new Uint8Array(32).fill(0x5a));

  it("verifies valid ES256 (DER ECDSA -> IEEE P1363) hardware assertion across all 4 layers", async () => {
    const keyPair = await globalThis.crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    const spkiBuf = await globalThis.crypto.subtle.exportKey(
      "spki",
      keyPair.publicKey,
    );
    const cred: StoredWebAuthnCredential = {
      credentialId: "cred-es256-iphone-1",
      publicKeySpki: bytesToBase64Url(new Uint8Array(spkiBuf)),
      publicKeyAlgorithm: COSE_ALG_ES256,
      accountId: "owner-1",
      userName: "owner@tanage.local",
      displayName: "Tuấn Anh",
      createdAt: Date.now(),
    };

    // UP (0x01) | UV (0x04) = 0x05
    const authData = await buildAuthenticatorData(RP_ID, 0x05);
    const clientDataJSON = buildClientDataJSON({
      type: "webauthn.get",
      challenge: CHALLENGE,
      origin: ORIGIN,
    });
    const signedPayload = await buildSignedPayload(authData, clientDataJSON);

    // Sign with P-256 (WebCrypto returns 64-byte P1363), wrap in ASN.1 DER like iOS Secure Enclave
    const p1363Sig = new Uint8Array(
      await globalThis.crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        keyPair.privateKey,
        signedPayload,
      ),
    );
    const derSig = p1363ToDerEcdsa(p1363Sig);
    assert.equal(derSig[0], 0x30);

    // Roundtrip DER -> P1363 sanity check
    const convertedBack = derEcdsaToP1363(derSig);
    assert.deepEqual(convertedBack, p1363Sig);

    const res = await verifyWebAuthnAssertion({
      returnedCredId: cred.credentialId,
      authenticatorData: authData,
      clientDataJSON,
      signature: derSig,
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
      expectedChallengeB64: CHALLENGE,
      storedCreds: [cred],
    });

    assert.equal(res.ok, true);
    assert.equal(res.credential?.credentialId, cred.credentialId);
  });

  it("verifies valid RS256 (RSASSA-PKCS1-v1_5) hardware assertion across all 4 layers", async () => {
    const keyPair = await globalThis.crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const spkiBuf = await globalThis.crypto.subtle.exportKey(
      "spki",
      keyPair.publicKey,
    );
    const cred: StoredWebAuthnCredential = {
      credentialId: "cred-rs256-winhello-1",
      publicKeySpki: bytesToBase64Url(new Uint8Array(spkiBuf)),
      publicKeyAlgorithm: COSE_ALG_RS256,
      accountId: "owner-1",
      userName: "owner@tanage.local",
      displayName: "Tuấn Anh",
      createdAt: Date.now(),
    };

    const authData = await buildAuthenticatorData(RP_ID, 0x05);
    const clientDataJSON = buildClientDataJSON({
      type: "webauthn.get",
      challenge: CHALLENGE,
      origin: ORIGIN,
    });
    const signedPayload = await buildSignedPayload(authData, clientDataJSON);
    const rsaSig = new Uint8Array(
      await globalThis.crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        keyPair.privateKey,
        signedPayload,
      ),
    );

    const res = await verifyWebAuthnAssertion({
      returnedCredId: cred.credentialId,
      authenticatorData: authData,
      clientDataJSON,
      signature: rsaSig,
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
      expectedChallengeB64: CHALLENGE,
      storedCreds: [cred],
    });

    assert.equal(res.ok, true);
    assert.equal(res.credential?.credentialId, cred.credentialId);
  });

  it("rejects unregistered credentialId, wrong rpIdHash, UV=0, UP=0, short authData, wrong origin/challenge/type, and tampered ES256/RS256 signatures", async () => {
    const esKeyPair = await globalThis.crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    const spkiEs = bytesToBase64Url(
      new Uint8Array(
        await globalThis.crypto.subtle.exportKey("spki", esKeyPair.publicKey),
      ),
    );
    const esCred: StoredWebAuthnCredential = {
      credentialId: "cred-es-strict",
      publicKeySpki: spkiEs,
      publicKeyAlgorithm: COSE_ALG_ES256,
      accountId: "owner-1",
      userName: "owner@tanage.local",
      displayName: "Tuấn Anh",
      createdAt: Date.now(),
    };

    const validAuthData = await buildAuthenticatorData(RP_ID, 0x05);
    const validClientData = buildClientDataJSON({
      type: "webauthn.get",
      challenge: CHALLENGE,
      origin: ORIGIN,
    });
    const validPayload = await buildSignedPayload(
      validAuthData,
      validClientData,
    );
    const validDerSig = p1363ToDerEcdsa(
      new Uint8Array(
        await globalThis.crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          esKeyPair.privateKey,
          validPayload,
        ),
      ),
    );

    // Layer 1: Unknown credentialId
    const l1 = await verifyWebAuthnAssertion({
      returnedCredId: "attacker-cred-id",
      authenticatorData: validAuthData,
      clientDataJSON: validClientData,
      signature: validDerSig,
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
      expectedChallengeB64: CHALLENGE,
      storedCreds: [esCred],
    });
    assert.equal(l1.ok, false);
    assert.equal(l1.failedLayer, 1);
    assert.equal(l1.errorCode, "UNKNOWN_CREDENTIAL");

    // Layer 2a: authenticatorData < 37 bytes
    const l2Short = await verifyWebAuthnAssertion({
      returnedCredId: esCred.credentialId,
      authenticatorData: validAuthData.subarray(0, 36),
      clientDataJSON: validClientData,
      signature: validDerSig,
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
      expectedChallengeB64: CHALLENGE,
      storedCreds: [esCred],
    });
    assert.equal(l2Short.ok, false);
    assert.equal(l2Short.failedLayer, 2);
    assert.equal(l2Short.errorCode, "AUTH_DATA_TOO_SHORT");

    // Layer 2b: Wrong rpIdHash
    const wrongRpAuthData = await buildAuthenticatorData("evil.example.com", 0x05);
    const l2Rp = await verifyWebAuthnAssertion({
      returnedCredId: esCred.credentialId,
      authenticatorData: wrongRpAuthData,
      clientDataJSON: validClientData,
      signature: validDerSig,
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
      expectedChallengeB64: CHALLENGE,
      storedCreds: [esCred],
    });
    assert.equal(l2Rp.ok, false);
    assert.equal(l2Rp.failedLayer, 2);
    assert.equal(l2Rp.errorCode, "RP_ID_HASH_MISMATCH");

    // Layer 2c: UV bit = 0 (UP=1, UV=0 -> flags = 0x01)
    const noUvAuthData = await buildAuthenticatorData(RP_ID, 0x01);
    const l2Uv = await verifyWebAuthnAssertion({
      returnedCredId: esCred.credentialId,
      authenticatorData: noUvAuthData,
      clientDataJSON: validClientData,
      signature: validDerSig,
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
      expectedChallengeB64: CHALLENGE,
      storedCreds: [esCred],
    });
    assert.equal(l2Uv.ok, false);
    assert.equal(l2Uv.failedLayer, 2);
    assert.equal(l2Uv.errorCode, "USER_VERIFICATION_MISSING");

    // Layer 2d: UP bit = 0 (UP=0, UV=1 -> flags = 0x04)
    const noUpAuthData = await buildAuthenticatorData(RP_ID, 0x04);
    const l2Up = await verifyWebAuthnAssertion({
      returnedCredId: esCred.credentialId,
      authenticatorData: noUpAuthData,
      clientDataJSON: validClientData,
      signature: validDerSig,
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
      expectedChallengeB64: CHALLENGE,
      storedCreds: [esCred],
    });
    assert.equal(l2Up.ok, false);
    assert.equal(l2Up.failedLayer, 2);
    assert.equal(l2Up.errorCode, "USER_PRESENCE_MISSING");

    // Layer 3a: Wrong type
    const wrongTypeClient = buildClientDataJSON({
      type: "webauthn.create",
      challenge: CHALLENGE,
      origin: ORIGIN,
    });
    const l3Type = await verifyWebAuthnAssertion({
      returnedCredId: esCred.credentialId,
      authenticatorData: validAuthData,
      clientDataJSON: wrongTypeClient,
      signature: validDerSig,
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
      expectedChallengeB64: CHALLENGE,
      storedCreds: [esCred],
    });
    assert.equal(l3Type.ok, false);
    assert.equal(l3Type.failedLayer, 3);
    assert.equal(l3Type.errorCode, "TYPE_MISMATCH");

    // Layer 3b: Wrong origin
    const wrongOriginClient = buildClientDataJSON({
      type: "webauthn.get",
      challenge: CHALLENGE,
      origin: "https://phishing.example.com",
    });
    const l3Origin = await verifyWebAuthnAssertion({
      returnedCredId: esCred.credentialId,
      authenticatorData: validAuthData,
      clientDataJSON: wrongOriginClient,
      signature: validDerSig,
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
      expectedChallengeB64: CHALLENGE,
      storedCreds: [esCred],
    });
    assert.equal(l3Origin.ok, false);
    assert.equal(l3Origin.failedLayer, 3);
    assert.equal(l3Origin.errorCode, "ORIGIN_MISMATCH");

    // Layer 3c: Wrong challenge
    const wrongChallengeClient = buildClientDataJSON({
      type: "webauthn.get",
      challenge: bytesToBase64Url(new Uint8Array(32).fill(0x99)),
      origin: ORIGIN,
    });
    const l3Challenge = await verifyWebAuthnAssertion({
      returnedCredId: esCred.credentialId,
      authenticatorData: validAuthData,
      clientDataJSON: wrongChallengeClient,
      signature: validDerSig,
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
      expectedChallengeB64: CHALLENGE,
      storedCreds: [esCred],
    });
    assert.equal(l3Challenge.ok, false);
    assert.equal(l3Challenge.failedLayer, 3);
    assert.equal(l3Challenge.errorCode, "CHALLENGE_MISMATCH");

    // Layer 4a: Corrupted ES256 signature
    const tamperedEsSig = new Uint8Array(validDerSig);
    tamperedEsSig[tamperedEsSig.length - 1]! ^= 0xff;
    const l4Es = await verifyWebAuthnAssertion({
      returnedCredId: esCred.credentialId,
      authenticatorData: validAuthData,
      clientDataJSON: validClientData,
      signature: tamperedEsSig,
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
      expectedChallengeB64: CHALLENGE,
      storedCreds: [esCred],
    });
    assert.equal(l4Es.ok, false);
    assert.equal(l4Es.failedLayer, 4);
    assert.equal(l4Es.errorCode, "SIGNATURE_INVALID");

    // Layer 4b: Tampered RS256 signature
    const rsaKeyPair = await globalThis.crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const rsaCred: StoredWebAuthnCredential = {
      credentialId: "cred-rsa-strict",
      publicKeySpki: bytesToBase64Url(
        new Uint8Array(
          await globalThis.crypto.subtle.exportKey("spki", rsaKeyPair.publicKey),
        ),
      ),
      publicKeyAlgorithm: COSE_ALG_RS256,
      accountId: "owner-1",
      userName: "owner@tanage.local",
      displayName: "Tuấn Anh",
      createdAt: Date.now(),
    };
    const validRsaSig = new Uint8Array(
      await globalThis.crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        rsaKeyPair.privateKey,
        validPayload,
      ),
    );
    validRsaSig[10]! ^= 0x01;

    const l4Rsa = await verifyWebAuthnAssertion({
      returnedCredId: rsaCred.credentialId,
      authenticatorData: validAuthData,
      clientDataJSON: validClientData,
      signature: validRsaSig,
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
      expectedChallengeB64: CHALLENGE,
      storedCreds: [rsaCred],
    });
    assert.equal(l4Rsa.ok, false);
    assert.equal(l4Rsa.failedLayer, 4);
    assert.equal(l4Rsa.errorCode, "SIGNATURE_INVALID");
  });
});
