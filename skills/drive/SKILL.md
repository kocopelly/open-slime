---
name: drive
description: Upload files to Google Drive and organize them (find, list, create folders, rename, move) via the drive-api sidecar. Cannot delete or share.
metadata:
  { "openclaw": { "emoji": "📁" } }
---

# Google Drive

Base URL: `http://drive-api:3003`

The sidecar acts as your own Google account. `GET /health` shows that account's address as `email`. It reaches only what that account owns and what people have shared with it.

- It cannot delete, trash or share anything.
- Files you upload are owned by your Google account, also inside someone else's folder.
- This account and your Google service account are two different identities. A folder shared with one is not shared with the other.

## Check the login

```
curl -s http://drive-api:3003/health
```

`account` is `ok`, `missing`, `sign_in_required` or `not_configured`. For anything other than `ok`, see "Sign in".

## Find a folder or file by name

```
curl -s -G http://drive-api:3003/find --data-urlencode 'name=Reimbursements'
```

Returns `{items: [{id, name, isFolder, mimeType, size, modifiedTime, parents, link}]}`. It matches visible items whose name contains the text, ignoring case. Google's own search can lag for a newly shared item, so the sidecar also checks the 200 most recent items.

If a folder KJ names is not found, it is not shared with your account. Ask him to share it with the `email` address from `/health`, as Editor.

## List a folder

```
curl -s http://drive-api:3003/folders/<folderId>
```

## Create a folder

```
curl -s -X POST http://drive-api:3003/folders -H 'Content-Type: application/json' \
  -d '{"name":"September Offsite 2026","parent":"<folderId>"}'
```

## Upload a file

```
NAME='2026-09-19_Airport-meal_6.24.pdf'
curl -s -X POST --data-binary @/tmp/receipt.pdf -H 'Content-Type: application/pdf' \
  "http://drive-api:3003/files?parent=<folderId>&name=$(jq -rn --arg n "$NAME" '$n|@uri')"
```

- The request body is the file's bytes. Use `--data-binary`, never `-d`, which alters the bytes.
- `name` is the name in Drive. It must not contain slashes. Percent-encode it as shown.
- The limit is 25 MB per file.
- Returns `{ok, file: {id, name, parents, link, ...}}`.

## Rename or move

```
curl -s -X PATCH http://drive-api:3003/files/<id> -H 'Content-Type: application/json' \
  -d '{"name":"new-name.pdf","parent":"<folderId>"}'
```

Send `name`, `parent`, or both. This works on files and folders, including items other people own in a folder where your account is an Editor.

## Sign in

The sign-in is needed once. It is needed again only when `/health` reports `sign_in_required`. Only KJ may run it. Identify him by the `sender_id` of his chat message.

1. Start it:
   ```
   curl -s -X POST http://drive-api:3003/auth/start -H 'Content-Type: application/json' -d '{}'
   ```
   It returns `{url, signInAs, expiresAt}`. A `409 already_signed_in` means the login works and nothing is needed.
2. Send KJ the `url` and these steps:
   - Open the link and choose the Google account named in `signInAs`.
   - Google warns that the app is not verified. Choose "Advanced", then continue.
   - Approve the access.
   - The browser then shows a page that fails to load, at an address starting with `http://127.0.0.1:8766`. This is expected. Copy the full address from the address bar and send it back.
3. Finish it with the address he sent:
   ```
   curl -s -X POST http://drive-api:3003/auth/complete -H 'Content-Type: application/json' \
     -d '{"redirect":"<the address>"}'
   ```
4. If it fails:
   - `wrong_account`: he chose a different Google account. Send the same link again.
   - `code_rejected`: the code expired after a few minutes. Send the same link again.
   - `no_pending_sign_in`: the link expired. Start again.

Never ask for a Google password, and never accept one.

## Errors

- `503 sign_in_required` or `not_configured`: the login is missing. Tell KJ.
- `404`: the item does not exist, or it is not shared with your account.
- `413`: the file is over 25 MB.
- `403 storageQuotaExceeded`: your Google account's storage is full.
