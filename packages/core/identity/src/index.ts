// @beaconsgg/identity — [C] client-bound (RN-safe)
// Ed25519 (@noble, not node:crypto), did:key, account + device authorization,
// and offline op signing/verification. Framework-agnostic, pure TS.

export * from "./crypto";
export * from "./did";
export * from "./account";
export * from "./authorization";
export * from "./profile";
export * from "./provenance";
export * from "./descriptor";
export * from "./news";
export * from "./op";
export * from "./wallet";
// App data: the encryption itself (`app-data-crypto.ts`) and the sealing helpers the three modules
// share stay private, so nothing seals a key outside a signed document.
export {
  appDataAccountKey,
  appDataDeviceKey,
  encodeAppDataJson,
  decodeAppDataJson,
  newAppDataInstall,
  AppDataError,
  sealAppData,
  openAppData,
  buildAppDataDeletion,
  verifyAppDataHeader,
  isNewerAppData,
  appDataRecordHash,
  appDataSeenNumber,
  appDataWriters,
  appDataIncludes,
  appDataReplaces,
  verifyAppDataDeleteAll,
  mergeAppDataSeen,
  type AppDataErrorReason,
  type AppDataWrite,
  type AppDataSealInput,
  type SealedAppData,
  type AppDataExpected,
  type AppDataVerification,
  type AppDataContents,
  type AppDataCleared,
} from "./app-data";
export {
  openProfileAppData,
  profileAppDataServers,
  openAppDataServers,
  type AppDataServerList,
  type ProfileAppDataInput,
} from "./app-data-servers";
export * from "./app-data-readers";
// The signing vectors are deliberately absent: they ship as `@beaconsgg/identity/conformance`, so their
// fixed keys never reach app or server code through this barrel.
