# Code signing policy

YOAO Personal is the desktop edition of [YOAO](./README.md). Download previews from [GitHub Releases](https://github.com/YOAO-Labs/YOAO/releases). Check the notes for the exact build before installing.

**Windows previews are currently unsigned.** YOAO has not received SignPath Foundation approval. The proposed attribution for future signed releases is “Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).” It does not apply to existing downloads.

## Windows signing scope

Only the YOAO Personal NSIS installer (`*-windows-amd64-setup.exe`) and the Rust host built from [YOAO source](./native/crates/yoao-host/) (`resources\bin\yoao-host.exe`) may be submitted for Authenticode signing. The portable ZIP would contain the signed host. The ZIP itself is checked by SHA-256. Upstream binaries, including `electron.exe`, bundled runtimes and third-party DLLs, are excluded from signing with the project certificate.

## Review and approval

These rules apply before any [SignPath Foundation](https://signpath.org/terms) signing request. All team members must use MFA for GitHub and SignPath access.

- **Authors (committers)** are maintainers with write access to [YOAO-Labs/YOAO](https://github.com/YOAO-Labs/YOAO). The current maintainer is [@yyq19990828](https://github.com/yyq19990828).
- **Reviewers** are maintainers with merge permission, currently [@yyq19990828](https://github.com/yyq19990828). They must review changes from other contributors, including changes to build scripts, dependencies and workflows, before merging.
- **Approvers** are [YOAO-Labs owners](https://github.com/orgs/YOAO-Labs/people?query=role%3Aowner), currently [@yyq19990828](https://github.com/yyq19990828). An approver must manually approve each signing request after checking the source commit, build run, requested files and release version.

Only the [Desktop package workflow](./.github/workflows/desktop-package.yml) on GitHub-hosted runners may supply artifacts for signing. Local uploads and builds from forks are ineligible. SignPath must verify build origin and enforce the YOAO product name and a common product version on all signing targets. The release workflow must verify the returned signatures before publication and compute checksums from the final files.

## Verify a download

Download the asset and `SHA256SUMS` from the same release. In PowerShell, replace the example filename and compare the hash with the corresponding line in the manifest.

```powershell
$file = '.\yoao-desktop-<version>-windows-amd64-setup.exe'
Get-FileHash -Algorithm SHA256 -LiteralPath $file
Get-AuthenticodeSignature -LiteralPath $file | Format-List Status, SignerCertificate
```

A matching checksum checks file integrity. It cannot authenticate the publisher. Expect `NotSigned` for the current Windows installer. For a release announced as SignPath-signed, require `Valid` and a certificate issued to **SignPath Foundation** on both the installer and the extracted host. Stop if a checksum, signature or publisher differs from the release notes.

Linux AppImages and standalone `yoao-tui` Linux archives (`yoao-tui-<version>-linux-x86_64.tar.gz`) use a separate [YOAO OpenPGP key](./apps/desktop/packaging/keys/yoao-release-signing-key.asc) with fingerprint `ADE6955DA4CC30FD8C5EAE5A2EC0BD46F9558E95`. Check the fingerprint before importing the key and verifying the detached `.asc` signature as described on the release page. Windows signing does not cover Linux or macOS.

## Privacy policy

YOAO Personal runs its annotation services on the local machine. It stores workspace data and cached models locally and can reference original files in directories you authorize. The Windows installer creates per-user shortcuts and registry entries and grants the restricted runtime read and execute access to its runtime directory. Use Windows **Installed apps** to uninstall. The default uninstall keeps workspace data and cached models. Removing application data is optional.

Update checks and plugin or model downloads contact the configured providers, which can see the requesting IP address and requested resource. GitHub-hosted resources are subject to the [GitHub privacy statement](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement). Remote storage and remote GPU jobs can transfer selected data to the destinations you configure. Review the provider's privacy terms and each plugin's permissions before sharing sensitive datasets.
