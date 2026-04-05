# Security

## Supported Versions

This project is pre-1.0. Security fixes land on the default branch.

## Reporting

Do not open public issues for credential leaks or security-sensitive bugs until the affected material has been rotated or removed.

## Repository Hygiene

The repo is configured to keep local-only material out of source control:

- `.dreamwiki/` is ignored, including generated auth tokens and local queue/state files
- `.obsidian/` and `.claude/` are ignored
- `.env` files and common private key formats are ignored

Before publishing, confirm that no committed file contains:

- machine-specific paths
- API keys
- bearer tokens
- private certificates or signing keys
