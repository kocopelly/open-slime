# Privacy

This repository holds the deployment files for a personal assistant. One person runs it on their own machine, for their own use.

The Google Drive integration (`services/drive-api`) signs in with Google OAuth. This page describes what it does with that access.

- **Who can sign in.** Only the single Google account that the operator configures. A sign-in with any other account is refused, and its grant is revoked at Google.
- **What it accesses.** Files and folders in Google Drive that the signed-in account owns, or that other people shared with it. It can find and list items, create folders, upload files, rename and move. It cannot delete or share.
- **Where data is kept.** The login token is stored on the operator's machine, in a Docker volume. It is never sent anywhere except to Google.
- **Who else sees data.** No data is sold or shared. File names and files that the assistant handles are processed by the AI model provider the operator has configured, as part of the assistant's normal operation.
- **How to remove access.** The account owner can revoke the access at https://myaccount.google.com/permissions. Deleting the Docker volume removes the stored token.

Questions: open an issue on this repository.
