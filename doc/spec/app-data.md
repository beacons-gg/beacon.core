# App data

How a game keeps private saves for its players on Beacon servers. The player's device encrypts each
save, so a server stores bytes that its operator can't read. This spec covers the save format, the
encryption, the requests, linked devices and the sync that merges saves over several servers.

The wire shapes are in `@beaconsgg/protocol-types`. `@beaconsgg/identity` seals, opens, signs and
verifies them. `@beaconsgg/client-sdk` sends the requests and runs the sync.

Checked against Beacon 1.9.

## 1. Goals

1. **Only the player can read a save.** The recovery phrase opens every save, and no server ever
   holds a key.
2. **A save survives the loss of a server.** The player picks up to 4 servers for each game, and
   each holds a full copy.
3. **A save is never replaced unseen.** A write names the exact record it replaces. Two devices that
   write at the same time both keep their work.
4. **The server stays simple.** A server stores a signed header and an opaque body. Merging is the
   game's work, since only the game can read a save.

## 2. Terms

- A **save** is one named blob that belongs to one account and one game, such as `main`.
- An **app data server** is a server the player picked to hold a game's saves. The server advertises
  the capability `appdata`.
- A save is **hot** or **cold**. A hot save is small and can be written often. A cold save is large or
  idle and has a lower write limit.
- An **install** is one copy of an app on one device. Each install numbers its own writes.
- A **linked device** holds a device key and never the recovery phrase (§6).

## 3. A save

A save has a signed header and an encrypted body. They travel apart, so a version check reads headers
only.

```jsonc
{
  "type": "appDataSave", // the signed bytes never pass for an op or a profile
  "format": 1,
  "account": "did:key:ROOT",
  "game": "example",
  "name": "main",
  "version": 12, // one more than the highest version the writer had seen
  "install": "x7QmK2Vw", // the copy of the app that wrote this
  "seen": [
    ["x7QmK2Vw", 41],
    ["p0Rt9aLs", 17],
  ], // the writes that went into this one (§7.1)
  "savedAt": "2026-12-10T09:30:00Z", // by the device's own clock
  "device": "did:key:DEVICE",
  "auth": {}, // the root's authorization of that device
  "hash": "<sha256 of the body>",
  "size": 20480, // bytes of the body
  "keys": [
    { "for": "account", "from": "<public key>", "box": "<sealed key>" },
    { "for": "did:key:LINKED", "from": "<public key>", "box": "<sealed key>" },
  ],
  "readers": 3, // the version of the reader list the save was sealed for, or 0 (§6)
  "writers": ["did:key:OTHER"], // only on a save that was sealed again for a new reader (§6.1)
  "sig": "<device signature over the other fields>",
}
```

The signature is made as for every Beacon document: Ed25519 over the canonical JSON of the header
without `sig` (identity §5.3). `hash` and every other binary field are base64url with no padding.

A **deletion** is the same header with `deleted: true` and without `hash`, `size`, `keys`, `readers`
and `writers`. There is no body.

| Limit                         | Value                                              |
| ----------------------------- | -------------------------------------------------- |
| Body, encrypted               | 4 MiB, and 1 MiB on a server with default settings |
| Data before compression       | 16 MiB                                             |
| Header                        | 16 KiB of canonical JSON                           |
| Installs in `seen`            | 64                                                 |
| Devices in `writers`          | 16                                                 |
| Linked devices for one game   | 8                                                  |
| App data servers for one game | 4                                                  |

A server's own limits are lower and come with every reply (§4.2).

### 3.1 Checking a header

`verifyAppDataHeader` checks these in order:

1. `format` is a number this build knows. A higher one is `newer`. The reader leaves such a save
   alone and asks the player to update the app.
2. The header matches the schema and is at most 16 KiB.
3. The account, the game and the name are the ones that were asked for.
4. `auth` authorizes `device` for the account and had not expired at `savedAt`.
5. `sig` is the device's signature.

The authorization is checked at `savedAt` because a browser session's authorization expires after
days and its saves last for years. Revocation is a separate check, against the account's newest
profile.

Pass a header on exactly as it was received. A newer app may have signed a field this build doesn't
know, and a copy without that field no longer verifies.

### 3.2 Encryption

| Part           | Choice                                        |
| -------------- | --------------------------------------------- |
| Key derivation | HKDF-SHA256 with the salt `beacon-appdata/v1` |
| Key agreement  | X25519                                        |
| Encryption     | XChaCha20-Poly1305                            |
| Compression    | raw DEFLATE (RFC 1951)                        |

Every derivation and every ciphertext is bound to a **context**: a JSON array of strings and numbers
that says what the bytes are for. The context goes in as the UTF-8 bytes of its canonical JSON.

**Keys that are derived.** The input is the 32-byte Ed25519 private key, and the context is the HKDF
info.

| Key                                   | From             | Context                   | Bytes |
| ------------------------------------- | ---------------- | ------------------------- | ----- |
| The account's X25519 private key      | the account root | `["account-key"]`         | 32    |
| A device's X25519 private key         | the device key   | `["device-key"]`          | 32    |
| A game's label in the profile (§5)    | the account root | `["profile-label", game]` | 16    |
| The key of the profile's entries (§5) | the account root | `["profile-key"]`         | 32    |

The Ed25519 key is never converted into an X25519 key. A linked device derives its X25519 key from its
device key, so the device has no second secret to store.

**The body.** Each save gets a new random 32-byte key. The data is compressed and then encrypted with
that key. A random 24-byte nonce goes in front of the ciphertext, and the 16-byte tag follows it. The
additional data is the context `["save", account, game, name, version]`.

**The key.** The save's key is sealed once for the account and once for each linked device. Each entry
in `keys` is made this way:

1. Make a new X25519 key pair. The public key is `from`.
2. Compute the X25519 shared secret with the reader's public key. Refuse a result of all zeros.
3. Derive a 32-byte key from the shared secret with HKDF. The context is
   `["box", from, to, reader]` followed by the context of the document. `to` is the reader's public
   key, and `reader` is the entry's `for`.
4. Encrypt the save's key with XChaCha20-Poly1305, a nonce of 24 zero bytes and no additional data.
   The result is `box`.

The zero nonce is safe because the key in step 3 encrypts one message only.

A reader stops unpacking at 16 MiB. A small body could otherwise grow until the device runs out of
memory.

`APP_DATA_VECTORS` in `@beaconsgg/identity/conformance` holds documents sealed with public test keys.
Open them to check another implementation.

### 3.3 Why the header is signed

Anyone can seal a key for the account, because sealing takes only the account's public key and servers
see that key. Encryption alone would let a server make up a save that opens. The signature shows
which device wrote the save. The signature also covers `version`, `seen` and `hash`. A client can
therefore trust those fields without downloading the body.

### 3.4 The record hash

The record hash is the sha256 of a record's canonical JSON with its signature included
(`appDataRecordHash`). A write uses the hash to name what it replaces (§4.1).

What a server holds under a save's name is the first of these that exists:

1. the save's header or its deletion;
2. the signed request that last deleted everything (§4.4);
3. nothing, written as `null`.

## 4. The requests

Every route takes a signed op envelope (identity §5.1). The envelope's `game` names the game.

| Route                   | Op                | Params                           | Does                                                      |
| ----------------------- | ----------------- | -------------------------------- | --------------------------------------------------------- |
| `POST /appdata/check`   | `appdata.check`   | `{ host, names? }`               | Describes the saves of the game, or only those in `names` |
| `POST /appdata/fetch`   | `appdata.fetch`   | `{ host, name }`                 | Returns one save with its body                            |
| `POST /appdata`         | `appdata.put`     | `{ host, header, ifHash, use? }` | Stores a save or a deletion                               |
| `POST /appdata/readers` | `appdata.readers` | `{ host, readers }`              | Stores a newer reader list (§6.1)                         |
| `POST /appdata/delete`  | `appdata.delete`  | `{ host, all: true }`            | Deletes every save of the account in every game           |

`POST /appdata` takes `{ env, data }`. `data` is the encrypted body as standard base64, and a deletion
has none. The signed envelope stays small because the header's `hash` covers the body.

**`host` is the server's own name** from its descriptor, and a server refuses any other value. An
envelope doesn't say which server it is for. Without `host`, a dishonest server could pass a deletion
it received on to the player's other servers.

A client signs `host` only when the server's address is that same name. A server that claimed another
server's name would otherwise receive requests it can use there. A development server is exempt, since
a phone reaches it by an address the server doesn't know. That holds only when the address and the
claimed name are both local: `localhost`, a name under `.local` or a whole private IPv4 address. A name
such as `10.example.com` only looks like one and gets no exemption.

### 4.1 Writing

A server accepts a `put` when all of these hold:

1. The header verifies (§3.1) and has the envelope's account and game.
2. The body's size and sha256 are the ones in the header.
3. `savedAt` is at most 5 minutes ahead of the server's clock.
4. The profile the server holds doesn't revoke the header's `device`.
5. `ifHash` is the record hash of what the server holds.

The header's `device` may differ from the envelope's. A device can then copy a save that another device
wrote to a server that missed it, and both servers hold the same record.

A `put` of the record that the server already holds answers as a success, and so does a reader list the
server already holds. A client whose reply was lost can then send the same thing again.

A server doesn't compare versions. Anyone holding one of the account's device keys could sign the
highest version there is, and a server that insisted on a higher one would refuse every later save.

`use` is a hint. `active` is the default, and `archive` asks for cold storage at any size. No hint
makes a large save hot.

### 4.2 Replies

`check`, `fetch` and `put` describe a save the same way:

```jsonc
{
  "header": {}, // as the writer signed it
  "tier": "hot", // or "cold"
  "movedFrom": "cold", // only when this request moved the save
  "expiresAt": "2028-12-10T09:30:00Z", // absent on a server that never deletes idle saves
  "nextWriteAt": "2026-12-10T09:31:00Z", // only while the write limit is used up
}
```

`nextWriteAt` is for the tier the save is in now. A cold save that a game trims to the hot size can
often be written sooner, since the hot limit then applies.

Each of these replies also carries `limits`. Read the numbers from there, since they can change with a
release or a setting:

| Field          | Limit                                     |
| -------------- | ----------------------------------------- |
| `hotBytes`     | the largest body a hot save can have      |
| `saveBytes`    | the largest body the server accepts       |
| `accountBytes` | the total for one account over every game |
| `saves`        | the number of saves for one game          |

A reply to `check` has two more fields. `readers` is the game's reader list (§6.1). `deletedAll` is the
last deletion of everything (§4.4). Nothing in a reply is trusted until the client has verified it.

### 4.3 Refusals

| Status | Code              | When                                                                                                                                                                    |
| ------ | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `400`  | `invalid`         | Bad shape, another host, or a header or body that doesn't verify                                                                                                        |
| `400`  | `clockSkew`       | `issuedAt` is more than 5 minutes off                                                                                                                                   |
| `401`  | `badsig`          | The envelope doesn't verify                                                                                                                                             |
| `403`  | `deviceRevoked`   | The device is revoked on this server                                                                                                                                    |
| `403`  | `denied`          | A `put` or `readers` from a blocked account                                                                                                                             |
| `403`  | `notMember`       | A `put` or `readers` from an account that isn't a member                                                                                                                |
| `403`  | `gameNotAdmitted` | A `put` or `readers` for a game the server doesn't admit, or any op without a game                                                                                      |
| `404`  | `unknownProfile`  | A `put` or `readers` from an account with no profile here. Has `removed: true` after the player removed the profile.                                                    |
| `404`  | `unknownRoute`    | The server keeps no app data                                                                                                                                            |
| `409`  | `stale`           | `ifHash` names another record. Carries what the server holds in `save` or `deletedAll`. For a reader list, `readers` carries the list that wins over it (§6.1).         |
| `409`  | `replayed`        | A `check` or `fetch` with a nonce that was used before                                                                                                                  |
| `413`  | `tooLarge`        | The body is over the limit, which is in `limit`                                                                                                                         |
| `413`  | `quotaExceeded`   | The account has no room left for bytes, saves or reader lists. Also when the server's storage is full.                                                                  |
| `429`  | `rateLimited`     | The write limit, or too many new accounts from one IP address. Has `retryAfter` in seconds. For a cold save `overHotBytes` says how far the save is over the hot limit. |

A server sends `unknownProfile`, `tooLarge` and `quotaExceeded` to every client as they are. The
mailbox, media and profile routes always have.

The owner can always read and delete. `check`, `fetch`, `delete` and a `put` of a deletion also work
for an account that is blocked or is no longer a member. A revoked device gets none of them.

### 4.4 Deleting

**One save** is deleted with a `put` of a deletion. The deletion has a version and a `seen`, as a save
does. A sync therefore brings it to a server that missed it, and the player's other devices learn that
the save is gone.

A server can limit how many of these records it keeps for one account and drops the oldest first. A
device that missed a dropped deletion can bring the save back. A game that uses the same few names
again never reaches such a limit.

**Everything** is deleted with `appdata.delete`. The server drops every save of the account and keeps
the signed envelope as `deletedAll`. The record stands for every save name that has no record of its
own. A later write names it in `ifHash`.

The record speaks for its own server only. A client reads it as a deletion when all of these hold:

- every server answered, and none holds a save under the name;
- the envelope's `host` is the server it came from;
- the envelope is at least as new as the save the device's data came from.

When only the first of these fails because a server is silent, the client writes nothing. A write
would bring the save back on a server where the player deleted everything.

An envelope that names another host says nothing about a deletion, though a write still has to name it
in `ifHash`. A server has such a record after its own name changed.

To delete an account, read every entry in the profile's `appData` first (§5). Send `appdata.delete` to
each server named there and remove the profile last, since the profile holds the only list of those
servers. Removing a profile alone deletes no saves.

## 5. Finding the servers

The player's profile has one sealed entry for each game:

```jsonc
"appData": {
  "<label>": "<sealed server list>"
}
```

- The **label** comes from the account root and the game's slug (§3.2), as base64url. An app with the
  recovery phrase finds its own entry without opening the others.
- The **entry** is the JSON `{ "game": …, "servers": […] }`, padded with spaces to a multiple of 512
  bytes. The profile key encrypts it as in §3.2, with the additional data
  `["profile", account, label]`. The nonce, ciphertext and tag are base64url.

Anyone who reads the profile can count the entries and see how long each one is, to the nearest 512
bytes. Two versions of a profile also show which entry changed. The games and the servers stay hidden.
Any app with the phrase can open every entry, so deleting the account in one game reaches the servers
of all of them.

An empty list means the player turned app data off for that game. An absent entry means nobody has
chosen yet.

`client.updateProfile` sets one game's entry on every server and keeps the rest of the profile
([identity spec](identity.md) §6). `buildProfile` does the same for one document. An app built before
this field existed carries all the entries.

A new phone finds its saves this way:

1. Fetch the profile from the servers built into the game and open the game's own entry.
2. When there is no entry, check the servers built into the game.

A device reads the list again at every sync. A change made on another device then takes effect.

## 6. Linked devices

A linked device belongs to a game whose player keeps the account in another app. The device has a key
of its own that the account root authorized. The device signs ops as any other device does, and never
sees the recovery phrase.

### 6.1 The reader list

The account root signs one list for each game that has linked devices:

```jsonc
{
  "type": "appDataReaders",
  "format": 1,
  "account": "did:key:ROOT",
  "game": "example",
  "version": 3, // one more than the newest list's
  "accountKey": "<the account's X25519 key>",
  "readers": [{ "device": "did:key:LINKED", "key": "<the device's X25519 key>" }],
  "servers": { "keys": [], "data": "…" }, // the game's app data servers, sealed
  "proof": {}, // the account root's signature
}
```

- **Every writer seals for every reader on the newest list,** except a device the account's profile
  revokes. `check` returns the server's copy. The sync takes the newest list over all servers and
  brings the other servers up to date.
- **The highest version is the newest.** Two devices of a player can sign a list of the same version at
  the same time. Of those two the list wins whose hash sorts later as ASCII text. That hash is the
  sha256 of the list's canonical JSON without `proof`, since a server could add an unsigned field
  there and turn the result around. Servers use the same rule and accept only a list that wins over
  their own. The next list that is signed keeps the linked devices of both.
- **A server can't add a reader,** since only the account root signs the list. A device also remembers
  the newest list it has seen, so a server can't bring back an old one.
- **`servers` tells a linked device where the saves are,** because the device can't open the profile's
  entry. The list is sealed the way a save is. A new key encrypts the padded JSON `{ "servers": […] }`
  with the additional data `["servers", account, game, version]`. The key is sealed for the account
  and each reader in `keys`.
- **A change of servers needs a new list.** The app that holds the phrase signs the list and stores it
  on the old servers too. A linked device that asks an old server then learns where to go.
- **A new list needs an answer from every server,** unless the app itself remembers the newest one. A
  silent server may have missed the others' lists or hold a newer one. That newer list would win later
  and undo the change.
- **A game without linked devices has no list.**

A save that was sealed before a device was linked doesn't open on that device. The app that links the
device seals the game's saves again. The sync does the same for any save that a reader on the list
can't open.

The app that links a device can't merge another game's saves, so it seals each one as it is. `writers`
then lists the devices the data came through, newest first. The app puts the old save's `device` in
front of the old save's own `writers`. Three rules follow:

- A save counts as one by a revoked device (§7.2) when its `device` or any entry in `writers` is
  revoked. Each signer vouches for the device before it and for nothing more, so a forged entry can't
  clear the device that forged it.
- The app gives the copy a new install id. The `seen` of the old save goes into the copy only when the
  old save doesn't count as one by a revoked device.
- A save with new or merged data has no `writers`, since the game has looked at what went into it.

This is how a player replaces a lost linked phone. The last save of the old phone was never sealed for
the new one, and only the app with the phrase can open it.

Taking a device off the list keeps it from opening later saves. Revoke the device in the profile as
well, so servers refuse its requests. What the device already downloaded stays readable to it.

### 6.2 Linking

1. The new game makes a device key and shows a request. The request holds the game's slug, both public
   keys of the device and the servers the game suggests. The device key signs the request.
2. The app that holds the phrase reads the request and shows the player which game is asking. The
   player agrees or not.
3. That app authorizes the device, signs a new reader list and stores the list on the game's servers.
   The app then seals the game's saves again and publishes a profile that lists the device.
4. The app sends back an answer with the authorization and the reader list.
5. The new game checks that the answer authorizes its own device key and that the list names that
   device with its own X25519 key.

Both messages are JSON in base64url, for a QR code or a deep link. Neither holds a secret, and neither
opens a save without the new device's private key.

Two things are the player's to check, so the apps have to show them:

- **The game that asks.** A request proves which device made it and nothing about who holds that
  device.
- **The account that answers.** An app that intercepts a deep link could answer for an account of its
  own.

> **Warning:** a device authorization covers the whole account. A linked device reads only its own
> game's saves, though it can act as the player in every other way and can overwrite or delete other
> games' saves. The screen that approves a link has to say so.

## 7. The sync

`client.syncAppData` keeps one save in step over all the player's servers. The game passes its data,
the `base` of the last sync and a `merge` function.

1. Ask every server at once what it holds and verify the answers.
2. Leave out each save that another one already includes (§7.1).
3. Download each remaining save that this device hasn't seen, and merge it into the data.
4. Write the result to every server that doesn't hold it yet. `ifHash` names the record that server
   reported in step 1.
5. When a server answers `stale`, start again from step 1. After 3 more tries the sync stops, and the
   data waits for the next one.

A few rules keep this from doing more than it needs to:

- When nothing changed here and one newer save includes everything this device has, the device takes
  that save over with no merge.
- When a merge gives exactly the other save's data, no new save is written.
- A server that missed writes gets a copy of the existing record.
- One server's failure never stops the others. A server that holds something this build can't verify or
  can't read is left alone.
- A server that can't be asked counts as silent and never as empty. The game therefore passes every
  server the player picked, also one that didn't verify.

The **base** records which save the data came from and which writes the data contains. The game stores
it with the data in one write. A base that claims more than the data holds would hide the difference
from the next sync.

### 7.1 Which save includes which

Each install has a random id and numbers its own writes from 1. `seen` lists the newest write of each
install that went into the save. The save's own write comes first, and the rest follow from newest to
oldest.

Save A **includes** save B when A's `seen` has B's install at B's number or higher. A save that is
included in another can be dropped. Two saves that don't include each other were written apart, and the
game merges them.

Versions alone can't tell this. Two devices that start from version 5 both write a version 6. An old
copy on a server that was down has to be recognized however far behind it is. Merging such a copy would
bring back everything the player removed since.

These rules keep the numbers honest:

- An install stores its next number before the upload starts. A crash then never uses a number twice.
- An install counts on only when its stored number is the one its data and the servers show. In every
  other case it takes a new id, because a number claims every earlier one. A higher number on a server
  means the phone was restored from a backup. A higher stored number means an upload whose result never
  reached the data, such as when the app was closed in between.
- A save doesn't include anything that was saved after the authorization of its `device` expired. A
  leaked key could otherwise sign a save with an earlier date that replaces newer ones.
- Two different records can still claim the same write, when a phone and its restored copy both write.
  Neither includes the other, and the game merges them.
- Two records that each claim to include the other are both kept.
- A list over 64 installs drops the one that has gone longest without a write. The cost is an extra
  merge later.

A deletion takes part like a save. A deletion that includes the save the device's data came from tells
the device to clear its data, with any change made since. A save that the deletion doesn't include
stays. When the player starts again after a deletion, a device that missed both merges its own changes
into the new save as usual.

### 7.2 Revoked devices

A record by a device that the account's profile revokes is never trusted:

- The record never replaces another one, whatever its `seen` says. A deletion by a revoked device has
  no effect.
- A save by a revoked device still goes to the game's `merge` with `writerRevoked` set. The save may be
  the last one from a lost phone or one that a thief made. The game decides what to take from it.
- The save's `seen` is never copied into a new save or a deletion. The device remembers by record hash
  that it merged the save.
- A save by a revoked device that this device can't read stops the sync with the status `unreadable`,
  and nothing is written. The save may be from a newer release of the game on a lost phone. The game
  asks the player, who can go on without the save (`skipUnreadable`). The sync then replaces it, and
  still merges the saves it can read.

A new phone may find no other save than one by a revoked device. Sealing that save again would make it
the new phone's own, and the player's other devices would then trust it. So the sync returns the save as
it is and writes no save. The result has `writerRevoked` set and the status `unsaved`:

- The game asks the player before it stores the data. Then it syncs again with the returned `base` and
  either the save or the data of a new player. That sync hands the same save to `merge` and writes what
  `merge` returns.
- When there are several such saves the game gets one of them. The next sync hands each to `merge`.
- A save of the player's own comes first. While no server sends that save the status is `unknown`. A
  body that is damaged on each of them counts as no save.
- The save of a server that didn't answer can't be known. The game reads `servers` in the result before
  it asks.
- The status is the same when the player deleted the save on another device and the deletion doesn't
  include the revoked device's save. Deleting again removes that one too.

The client takes the revocations from the newest profile that the account root signed. The profile
still counts when the authorization of a device it lists has expired since. The device
remembers that profile's version and its revocations, so a server can't bring a revoked device back with
an older profile. The memory is in the base and in the SDK's `store`. A new phone has no such memory.
Pass it the newest profile your app holds.

### 7.3 When every server is behind

A device remembers the highest version it has seen. The sync reports `behind` when every server that
answered holds less than that. The servers may be new or restored from a backup, or may be holding a
save back. A new phone has no such memory. Keeping saves on more than one server is the protection
there.

### 7.4 Writing a merge

- Return new data and leave the game's own state alone. The function can run several times in one sync.
- Throw for data the game can't read, such as a save from a newer release of the game. The sync then
  stops before it writes, and the save stays as it is.
- Keep a time or a counter with anything that can be removed or set back. The union of two lists brings
  back an entry that one side removed.
- Keep data that has to change together in one save. Two saves are never written as one.

## 8. What app data doesn't protect

- **An app with the recovery phrase can open every game's saves.** The separation between games
  protects against mistakes and against linked devices.
- **A linked device can overwrite or delete other games' saves,** though never read them. The player's
  other servers and devices still hold copies.
- **Operators see a save's header.** The header names the account, the game, the save, the devices
  and the installs. Operators also see sizes and times.
- **A server can withhold a save or serve an old one.** The sync notices on a device that has seen a
  newer one (§7.3), and other servers fill the gap.
- **A revoked device together with a dishonest server** can offer a forged save. That save never
  replaces the player's own, and the game merges it with care (§7.2).
- **A key that leaks later opens earlier saves.** Whoever gets the recovery phrase can open every save
  they kept a copy of.
- **A leaked device key can sign saves until the player revokes it.** An authorization that expired
  doesn't stop this, since a save can carry an earlier date. Such a save replaces nothing that was saved
  after the expiry, though a game merges it with no warning. Revoke a device whose key may have leaked,
  also when its authorization has run out.
- **A host that holds players' phrases** can read those players' saves.
- **A lost phrase on a lost phone is a lost save.** Nothing but the phrase or a linked device opens a
  save.

## 9. Changing the format

`format` covers the header, the encryption and the reading of `seen`. A document with a higher `format`
is left alone: a build can't check it, so the build never writes over it and asks the player to update
the app. An addition that an older reader can ignore keeps the number, since a reader drops fields it
doesn't know and verifies the bytes as received.
