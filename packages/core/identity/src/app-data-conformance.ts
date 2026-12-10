import type {
  AppDataDeletion,
  AppDataReaders,
  AppDataSaveHeader,
  ProfileDoc,
} from "@beaconsgg/protocol-types";

interface AppDataKeyVector {
  /** The X25519 private key, as hex. */
  privateKey: string;
  /** The X25519 public key, as base64url without padding. */
  publicKey: string;
}

/** The shape of {@link APP_DATA_VECTORS}. */
export interface AppDataVectors {
  /** The game every vector is for. */
  game: string;
  /** The save's name. */
  name: string;
  /** The app data servers sealed into `readers` and `profile`. */
  servers: readonly string[];
  /** The account's X25519 key pair: HKDF-SHA256 of the root's 32-byte private key, as hex and as base64url. */
  accountKey: AppDataKeyVector;
  /** The device's X25519 key pair, derived the same way from the device's private key. */
  deviceKey: AppDataKeyVector;
  /** The key that encrypts every entry in a profile's `appData`, as hex. */
  profileKey: string;
  /** The label of this game's entry in a profile's `appData`. */
  profileLabel: string;
  /** What `save` holds, as UTF-8 text. */
  data: string;
  /** A save by the device, sealed for the account and for the device as a linked one. `body` is standard base64. */
  save: { header: AppDataSaveHeader; body: string; recordHash: string };
  /** A deletion by the same device. */
  deletion: { header: AppDataDeletion; recordHash: string };
  /** A reader list that names the device. */
  readers: AppDataReaders;
  /** A profile with this game's entry. */
  profile: ProfileDoc;
  /** The text of a link request by the device, as a QR code holds it. */
  link: string;
}

/**
 * The app data vectors (`doc/spec/app-data.md` §3.2): documents sealed with the keys of
 * `SIGNING_VECTOR_KEYS`, for a second implementation to open. A seal uses random keys, so only
 * opening is pinned. Open each one, and check that your derived keys and record hashes match.
 *
 * **Never regenerate a vector to make it pass.** A change here means that every stored save stops
 * opening. A new `format` gets vectors of its own.
 */
export const APP_DATA_VECTORS: AppDataVectors = {
  game: "example",
  name: "main",
  servers: ["https://a.example", "https://b.example:8443"],
  accountKey: {
    privateKey: "4f079a538560e9825c2c3ca6805439f55908c3200008a24a7fb0a59220af3ba1",
    publicKey: "gLxR6UnnTRla5lHDJhHOLVAc-IVv706ZTMLTvdliwR0",
  },
  deviceKey: {
    privateKey: "453d921696271c88668cedadae0b3ea41c80d3ba916d6ca9ae7a754f2f2f46f7",
    publicKey: "EWAMZPR0TaIIw3qJ1qByjKZsF3_Jxp6G9cEdcfN-eFw",
  },
  profileKey: "fdecb3a3647cf6033ba043c04692e340fdaba46889154657c4a64c83cea2c439",
  profileLabel: "MKSaOwss9fYU1UaFjxmmPw",
  data: '{"cards":["ace","éclair"],"level":7}',
  save: {
    header: {
      type: "appDataSave",
      format: 1,
      account: "did:key:z6MkkP2KwSLsFRvob7BvvHW1HS689YhD4bRofDGH541P3CN9",
      game: "example",
      name: "main",
      version: 12,
      install: "vectorA1",
      seen: [
        ["vectorA1", 4],
        ["vectorB2", 7],
      ],
      savedAt: "2026-09-02T10:30:00.000Z",
      device: "did:key:z6MkvA7BbUeaH9b8DNGnb7NJaCufAXF6ykkBbRKbxYwUcRXP",
      auth: {
        authorizes: "did:key:z6MkvA7BbUeaH9b8DNGnb7NJaCufAXF6ykkBbRKbxYwUcRXP",
        account: "did:key:z6MkkP2KwSLsFRvob7BvvHW1HS689YhD4bRofDGH541P3CN9",
        issued: "2026-09-01T00:00:00.000Z",
        sig: "07S38UpW_kH2xSYzHGOegs6D-yj6RPCm-RHm6yOp_YVdHv8IvB3KBvP-1_PNLL-u5Gpsgj3iIlwNTSBqMcHqBQ",
      },
      hash: "woqpVX37OIDvgOOnb_MjGEfgofln-bqEXCxCpRMmy44",
      size: 79,
      keys: [
        {
          for: "account",
          from: "iXcKD-VSZ9MOM2ZKXjWmRFSrFADnmUAZcQr9BZy76yg",
          box: "5bNnh3mP8uKa9sBGKTaGAA2nUpeGVd1IZFindLSB0wNDXP125lCEKQaF9WK-IPpQ",
        },
        {
          for: "did:key:z6MkvA7BbUeaH9b8DNGnb7NJaCufAXF6ykkBbRKbxYwUcRXP",
          from: "AuilEERZ6Ieh5bChZI0et2y5iqeLXrDzv0Afyd1Xlxo",
          box: "Fyh39EkhjBF_1vtgK_cowNpseJ_jsskphFg3Sbqkh7_T5yJlWDeWPHyU2XR1hZi7",
        },
      ],
      readers: 3,
      sig: "wfvlYc-jqR4TrJ6SXOz8gptZf3_L13DIh7EWKbOLJU7KxvU6YI0J_qEzzLkSzenw88PIxy1xnFkcmT32tjSKBQ",
    },
    body: "98gRmM+u1WgPismrBb/DEZxG0bIfZFkAUfDlz7HX0v3KvdOi15tSR+/e86PjKV1MIF0b04SqWalaFb59LBvz6KISM3igpMnOhVOJdBLMMw==",
    recordHash: "w87gKjXjn2ALl6c9fN60fyvPnpsOrQ343mpXJysUUYU",
  },
  deletion: {
    header: {
      type: "appDataSave",
      format: 1,
      account: "did:key:z6MkkP2KwSLsFRvob7BvvHW1HS689YhD4bRofDGH541P3CN9",
      game: "example",
      name: "main",
      version: 13,
      install: "vectorA1",
      seen: [
        ["vectorA1", 5],
        ["vectorB2", 7],
      ],
      savedAt: "2026-09-02T10:30:00.000Z",
      device: "did:key:z6MkvA7BbUeaH9b8DNGnb7NJaCufAXF6ykkBbRKbxYwUcRXP",
      auth: {
        authorizes: "did:key:z6MkvA7BbUeaH9b8DNGnb7NJaCufAXF6ykkBbRKbxYwUcRXP",
        account: "did:key:z6MkkP2KwSLsFRvob7BvvHW1HS689YhD4bRofDGH541P3CN9",
        issued: "2026-09-01T00:00:00.000Z",
        sig: "07S38UpW_kH2xSYzHGOegs6D-yj6RPCm-RHm6yOp_YVdHv8IvB3KBvP-1_PNLL-u5Gpsgj3iIlwNTSBqMcHqBQ",
      },
      deleted: true,
      sig: "KP60zlaA4mgCVtkH4ynHTfrLdbhvbUsbH02pgbEYp3lfeCpofTaI3x-w7Dcp065BtFfjLvpYHpKS46KhAUh4BQ",
    },
    recordHash: "HcxjoK7VhGViavuJtHbjsGBLKqgqM51jhGQEi321Z48",
  },
  readers: {
    type: "appDataReaders",
    format: 1,
    account: "did:key:z6MkkP2KwSLsFRvob7BvvHW1HS689YhD4bRofDGH541P3CN9",
    game: "example",
    version: 3,
    accountKey: "gLxR6UnnTRla5lHDJhHOLVAc-IVv706ZTMLTvdliwR0",
    readers: [
      {
        device: "did:key:z6MkvA7BbUeaH9b8DNGnb7NJaCufAXF6ykkBbRKbxYwUcRXP",
        key: "EWAMZPR0TaIIw3qJ1qByjKZsF3_Jxp6G9cEdcfN-eFw",
      },
    ],
    servers: {
      keys: [
        {
          for: "account",
          from: "xGwtuyLA2J02Dws-S_OXnAJZ3IHV7jD8XlYIghfshzI",
          box: "Mt-VeewwRREBiJfE4LVzJAcBlidXgVLAbIaToSFZnlftQLWO7NpV6LkyPkhqpeyN",
        },
        {
          for: "did:key:z6MkvA7BbUeaH9b8DNGnb7NJaCufAXF6ykkBbRKbxYwUcRXP",
          from: "z_Mlx5y4-CI5OJWnLWab_rQf_sX2dLUEL_v0W5HR-Ek",
          box: "MDD30aIscmcHS7x1IePPxl-ixkG5euz-TccX3zkzlROWx5ifz9GUePUqusxSuZOk",
        },
      ],
      data: "-CkupQdRuXeWO2c_T4XOhM8v6RK-MINsToEfHx9y6prBGojyZ8_RXqOGE1FSoIlua23wzsd2kRgirnHEFav_TcVFyA-BXEpK6wT0eKAc8FngMDNDBymhNrVAPtQ0tRwD8_fMtVsF08T93rI_ViYmD4cM6d7iikHz9Tucjn8R2nq-WEaracKA6lTyxB1oG2Dw51J2eC6qer_9pDyet-dm6FUHEAY5tvKEM2e7wGLwraEfvYv2KiUduBYONnpW51t0bsoPrJgUSQXAo9f8y6naTAbayf2C6fD5w-7go8NRJIvMktMxR5G04hTvy9wCU408fMB2fDdccviKCzc7bVYVN8CyrYldQZi-lFZG8wgRf7lhhctraD5V5OTDviz2LtJHiKEnsnd-JvVYfFKWMB8MTBaUlpuQNWh58dDyzD2V4tIhB2Ojp52Y9X4z0eZKcF0N8i80DWZZ2bpQr2T0-O9vBAvnQAo3gc2vInTo6-BIx-pMdUlXWqEzJXk8eBjYlF6MxYpGchktA68No0PjzPDrbJu2toqIpVhyTV6m9-C3uCsxoWHhdcSZOFk7oevisCm7gHgeTZ2NPye-FzXA4xYfHdi_TeD9hB9OQYPnNoGUmBYKHloIFDyfZuWYZ0XSKBqCl6lp336HuLZL3TY8uI4Pp7pqFQVn4IcqkxZMhI42S20dHx_yeNcPj2PvDYa0C2nsPRdr-5nAQyVPNPnwFnyxWn1E08I2mYMX",
    },
    proof: {
      type: "Ed25519",
      key: "did:key:z6MkkP2KwSLsFRvob7BvvHW1HS689YhD4bRofDGH541P3CN9",
      sig: "2yOpC8qH-e8jOGRhQZhR6uHKPPratPCwber_7-Gqk6CJNAErIKKqaB7rBNab510XkN6P5kgT9EuBw81Sh0JWCQ",
    },
  },
  profile: {
    id: "did:key:z6MkkP2KwSLsFRvob7BvvHW1HS689YhD4bRofDGH541P3CN9",
    version: 4,
    devices: [],
    appData: {
      MKSaOwss9fYU1UaFjxmmPw:
        "4eu-dOPee6mTPFBnssmNzF7Fuz5DE32oXwZz6LOAW7m-y9ZHBBI2jJO6leDZfi7eBJaE4xR2SEFMCqWMRL9vhK6c-2UlrQWDt9gXiBJVe_HHNzMH6OjQjjEiKF5WtBd5XptP9sC1x8fnwb9No_sJEqsOe_NOyvxtp_UnksvG5o1wFzuusU1tyK2ttrWBbrZJ3VQNe5EjPOOXzYjLLBHOF-OejsSe1SpUkYx_fpDmvKDU1uAe-hwHlolQXE4T7rNvCFKKZD4vi98GPU5Zw1gqoz3Zyf1IaapoQ8z1zYi1tLw-ywNPh66sKMi10ZPsTOV-ZKFKlizD2pXu1uUqwWXcSLgPiHcahPoZVFFab-OxKthpernPLq1EjyJETkBi1HJc4G14xbMUjpUKZAGvSWKzDm5LI4QvxVB1lk4Z-SqHYFO97ZzenME1OzD-yG1nRSnM6s29nDFUMYBjDuKqGMPp3CQSfoBAUvAkOhjBXj_hP9CeggxiwBpnrL8wCh5-8V6INAsrPw7SuX4RR8ONsI3f9nh3DTyp6XC4nJCbtTphkB-EFpkoxDn78eBRxbaX5Ima3YhkPX2RzhRzS1RBTweW0yt_RN8awTgo6L-JYgx0po4p_yMggHKuvEDeDVIORMTsjxzKWFAwG1SIW38ymZbfSBI4Vv1OewzLqjx40IR7gtG8SzfVc2Y_s-gohq9E4fT7TikWa1yOdh0WIFDvSTCfwc2tnVRaiv6v",
    },
    updated: "2026-09-02T10:30:00.000Z",
    proof: {
      type: "Ed25519",
      key: "did:key:z6MkkP2KwSLsFRvob7BvvHW1HS689YhD4bRofDGH541P3CN9",
      sig: "egg0t2YLb4iydiQgjkuX6NXCPtwogbN1_s0Tm0pL0NiczIpgC_VCcUrrYlY3ycLZ1WBhsGWtKvg3kqbC9cJJBg",
    },
  },
  link: "eyJkZXZpY2UiOiJkaWQ6a2V5Ono2TWt2QTdCYlVlYUg5YjhETkduYjdOSmFDdWZBWEY2eWtrQmJSS2J4WXdVY1JYUCIsImZvcm1hdCI6MSwiZ2FtZSI6ImV4YW1wbGUiLCJrZXkiOiJFV0FNWlBSMFRhSUl3M3FKMXFCeWpLWnNGM19KeHA2RzljRWRjZk4tZUZ3Iiwic2VydmVycyI6WyJodHRwczovL2EuZXhhbXBsZSIsImh0dHBzOi8vYi5leGFtcGxlOjg0NDMiXSwic2lnIjoibUUzSWRCUWZWSkhkZVV0Nm13RXdKNEZoVTZjemtBblhrNG1Jbjc5aXFZQWhvVFRmTG45ZjZWaERza0pfa2NfVnhDMUVZNUxBTWs5QmwyX1JPTzRLQkEiLCJ0eXBlIjoiYXBwRGF0YUxpbmsifQ",
};
