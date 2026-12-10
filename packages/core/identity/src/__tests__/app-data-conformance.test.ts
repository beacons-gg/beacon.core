/**
 * The pinned app data documents still open, and the keys they need still derive the same. A failure
 * here means that the saves players already stored would stop opening.
 */
import { describe, expect, it } from "vitest";
import { derive, encryptionKeyPair } from "../app-data-crypto";
import {
  accountFromMnemonic,
  appDataAccountKey,
  appDataDeviceKey,
  appDataRecordHash,
  openAppData,
  openAppDataServers,
  openProfileAppData,
  profileAppDataServers,
  readAppDataLink,
  verifyAppDataHeader,
  verifyAppDataReaders,
  verifyProfile,
  type Account,
  type Device,
  type LinkedWallet,
} from "../index";
import { APP_DATA_VECTORS as V, SIGNING_VECTOR_KEYS } from "../signing-conformance";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const account: Account = accountFromMnemonic(SIGNING_VECTOR_KEYS.account.mnemonic);
const deviceRoot = accountFromMnemonic(SIGNING_VECTOR_KEYS.device.mnemonic);
const device: Device = { did: deviceRoot.did, key: deviceRoot.root };
const { auth } = V.save.header;
const owner: LinkedWallet = { account, device, auth };
const linked: LinkedWallet = { account: { did: account.did }, device, auth };
const expected = { account: account.did, game: V.game, name: V.name };

describe("the app data vectors", () => {
  it("derive the same keys", () => {
    expect(appDataAccountKey(account)).toBe(V.accountKey.publicKey);
    expect(appDataDeviceKey(device)).toBe(V.deviceKey.publicKey);
    const root = account.root.privateKey;
    expect(hex(encryptionKeyPair(root, "account-key").privateKey)).toBe(V.accountKey.privateKey);
    const own = device.key.privateKey;
    expect(hex(encryptionKeyPair(own, "device-key").privateKey)).toBe(V.deviceKey.privateKey);
    expect(hex(derive(root, ["profile-key"]))).toBe(V.profileKey);
  });

  it("open the save, as the account and as a linked device", () => {
    const { header, body, recordHash } = V.save;
    expect(verifyAppDataHeader(header, expected)).toEqual({ ok: true, header });
    expect(appDataRecordHash(header)).toBe(recordHash);
    for (const wallet of [owner, linked]) {
      const opened = openAppData(wallet, header, new Uint8Array(Buffer.from(body, "base64")));
      expect(new TextDecoder().decode(opened)).toBe(V.data);
    }
  });

  it("verify the deletion", () => {
    const { header, recordHash } = V.deletion;
    expect(verifyAppDataHeader(header, expected)).toEqual({ ok: true, header });
    expect(appDataRecordHash(header)).toBe(recordHash);
  });

  it("open the server lists", () => {
    expect(verifyAppDataReaders(V.readers, expected)).toBe(true);
    for (const wallet of [owner, linked]) {
      expect(openAppDataServers(wallet, V.readers)).toEqual(V.servers);
    }
    expect(verifyProfile(V.profile)).toBe(true);
    expect(Object.keys(V.profile.appData ?? {})).toEqual([V.profileLabel]);
    expect(openProfileAppData(account, V.profile)).toEqual([{ game: V.game, servers: V.servers }]);
    expect(profileAppDataServers(account, V.profile, V.game)).toEqual(V.servers);
  });

  it("read the link request", () => {
    const { game, servers, deviceKey } = V;
    const link = { game, servers, device: device.did, key: deviceKey.publicKey };
    expect(readAppDataLink(V.link)).toMatchObject(link);
  });
});
