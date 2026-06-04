# Security

## Local State

This gateway stores ClawBot/iLink account tokens and routing state on the user's local machine.

Default state locations:

- Windows: `%APPDATA%\clawbot-codex-gateway`
- macOS: `~/Library/Application Support/clawbot-codex-gateway`
- Linux: `~/.config/clawbot-codex-gateway`

Do not upload these local state files to GitHub, issue trackers, logs, screenshots, or support channels.

## Reporting Security Issues

Please do not open public issues that include tokens, account IDs, context tokens, QR login contents, logs with private paths, or private conversation content.

If you need to report a security issue before this project has a public security contact, describe the issue without secrets and keep sensitive details private until a maintainer provides a safe contact path.

## Runtime Boundary

The project is a local gateway. It does not host a public server by default, but it can run Codex tasks with the permission mode configured by the local user. Keep the default `review` permission unless you understand the risk of broader filesystem access.
