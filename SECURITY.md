# Security policy

Gitsktop holds sign-ins to your git hosts (OAuth tokens, access tokens, passwords) in the system
keychain, hands them to git through an askpass shim and a credential helper, and runs git and
hooks on your repositories. Reports about any of that are especially welcome.

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting for this repository
(**Security → Report a vulnerability**), not a public issue.

Include the version (Help → About, or `gitsktop --version`), the platform, steps to reproduce,
and what an attacker gains. A repository, remote URL or server response that triggers it is
ideal.

## What happens next

You will get an acknowledgement as soon as possible and updates while a fix is prepared. Credit
goes in the changelog entry unless you prefer otherwise. Please keep the report private until a
fix is released.

## Supported versions

Only the latest release is supported.
