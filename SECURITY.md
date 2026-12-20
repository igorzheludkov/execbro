# Security Policy

## Supported versions

Only the latest release on npm (`execbro` and `react-native-ai-debugger`, published from this repository) receives security fixes. Please check that an issue still reproduces on the latest version before reporting it.

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately through GitHub: [Report a vulnerability](https://github.com/igorzheludkov/execbro/security/advisories/new) (the "Security" tab of this repository, then "Report a vulnerability").

A useful report includes:

- the affected package and version
- the tool or file involved and what it is supposed to guarantee
- steps or a script to reproduce it, using synthetic credentials and local targets only
- the impact you see

## What happens next

- You get an acknowledgement, normally within 7 days.
- Confirmed issues are fixed in a patch release and published as a GitHub Security Advisory, with a CVE requested through GitHub when it applies.
- Reporters are credited in the advisory unless they ask not to be.
- Please keep details private until the advisory is published. 90 days from acknowledgement is the default disclosure window.

## Scope notes

- The HTTP transport (`--http`) and the `dev` tool are for source checkouts only and are refused in published builds. Reports about them are welcome, but they are not reachable from an npm install.
- Metro's inspector socket is unauthenticated by React Native's design. Issues that need only that socket are React Native issues, not issues in this server.
