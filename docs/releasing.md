# Releasing to TestFlight

`.github/workflows/testflight.yml` builds the Mac and iPad apps, signs them and
sends them to TestFlight. Nothing is built on your own Mac. It runs for every
version tag, and by hand from the repository's **Actions** page.

The steps under "Once" need an Apple Developer account and take part of an
afternoon, mostly waiting for pages. After that a release is a tag.

## Keys you already have

If your GitHub organization already has Apple secrets for another app, the
workflow uses them, as long as the organization lets this repository see them:
`APPLE_API_KEY`, `APPLE_API_ISSUER` and `APPLE_API_KEY_P8` for uploading, and
`APPLE_CERTIFICATE` with `APPLE_CERTIFICATE_PASSWORD` if that is an *Apple
Distribution* certificate. A *Developer ID Application* certificate is for apps
handed out outside the App Store and does not work here.

To use another value for this app, set a secret of the same name in this
repository's `testflight` environment. It wins over the organization's, which
stays as it is for the other apps. Below, leave out the files for what you
already have; `signing.sh` skips them.

## Once

### 1. Certificate requests

On any machine with `openssl`; it does not have to be a Mac:

```bash
scripts/apple/signing.sh request
```

This makes two private keys and two requests in `~/.inkeri-signing`. Keep that
folder private and backed up; it must never enter the repository.

### 2. Apple Developer site

At [Certificates, Identifiers & Profiles](https://developer.apple.com/account/resources):

1. **Identifiers → + → App IDs → App.** Explicit bundle ID
   `io.theskilllab.inkeri`, no capabilities. One ID covers both apps. It cannot
   be changed after the first upload.
2. **Certificates → +**, twice:
   - *Apple Distribution*, with `distribution.certSigningRequest`; save the
     download as `~/.inkeri-signing/distribution.cer`.
   - *Mac Installer Distribution*, with `installer.certSigningRequest`; save it as
     `~/.inkeri-signing/installer.cer`.
3. **Profiles → +**, twice, both for this ID and the Apple Distribution
   certificate:
   - under Distribution, *App Store Connect* (iOS); save it as
     `~/.inkeri-signing/ipad.mobileprovision`.
   - under Distribution, *Mac App Store Connect*, type Mac; save it as
     `~/.inkeri-signing/mac.provisionprofile`.

### 3. App Store Connect

At [App Store Connect](https://appstoreconnect.apple.com):

1. **Apps → + → New App.** Tick both iOS and macOS, and choose the bundle ID
   from above. The name has to be free on the whole App Store; if "Inkeri" is
   taken, choose a longer one. It is only the store's name, not the app's.
2. **Users and Access → Integrations → App Store Connect API → Team Keys → +.**
   Role *App Manager*. The key can be downloaded once. Save it as
   `~/.inkeri-signing/api-key.p8`, and put the two IDs shown there in files next
   to it:

   ```bash
   echo KEY_ID > ~/.inkeri-signing/api-key-id
   echo ISSUER_ID > ~/.inkeri-signing/api-issuer-id
   ```
3. In the app's **TestFlight** tab, add an **internal testing** group with
   yourself in it and automatic distribution on. Internal testers need no review
   by Apple.

### 4. GitHub

With [`gh`](https://cli.github.com) signed in to an account that administers the
repository:

```bash
scripts/apple/signing.sh bundle                # .cer files become .p12 files
scripts/apple/signing.sh upload OWNER/REPO
```

`upload` makes an environment called `testflight`, which only `main` and `v*`
tags may use, and stores these secrets in it:

| Secret | What |
| --- | --- |
| `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD` | Apple Distribution certificate with its key, base64, and its password |
| `APPLE_INSTALLER_CERTIFICATE`, `APPLE_INSTALLER_CERTIFICATE_PASSWORD` | The same for Mac Installer Distribution |
| `MAC_PROVISIONING_PROFILE`, `IPAD_PROVISIONING_PROFILE` | The two profiles, base64 |
| `APPLE_API_KEY_P8`, `APPLE_API_KEY`, `APPLE_API_ISSUER` | The key for uploading, its ID and the issuer ID |

Pull requests never see them. Environments in a private repository need a paid
GitHub plan, and Mac runners are billed there; both are free in a public one.

## Every release

1. Raise `version` in `crates/app/src-tauri/tauri.conf.json` when it is a new
   version. More builds of the same version are fine: the build number comes
   from the workflow run.
2. Tag it: `git tag v0.1.0 && git push origin v0.1.0`. To build without a tag,
   start **testflight** from the Actions page, where you can also pick one app
   or only build without uploading.
3. Apple processes a build for some minutes. It does not ask about encryption:
   `Info.plist` answers that, see below.
4. Install or update from the TestFlight app on the Mac and the iPad. A build
   stops working after 90 days.

## The encryption question

Inkeri encrypts notes with standard, published algorithms that are not the ones
built into Apple's systems. Apple wants no documents for that **unless the app is
offered in France**. So `Info.plist` sets `ITSAppUsesNonExemptEncryption` to
`false`, which means "none that needs documents", not "no encryption". This is a
legal statement by whoever publishes the app.

- **Keep France out of the countries** under Pricing and Availability as long as
  it is `false`.
- **To offer it in France,** file a declaration with ANSSI and upload it to App
  Store Connect. Then set the key to `true` and add the code Apple gives you as
  `ITSEncryptionExportComplianceCode`.
- **Proprietary encryption** would change the answer as well.
- Apple notes that a yearly self-classification report to the US government may
  be due all the same. Check this before a public release.

## Moving notes into the TestFlight app

The Mac app runs in Apple's sandbox, with a data folder of its own, so it starts
empty even if another build of Inkeri was used on that Mac. Use **Settings →
Backup → Export everything** in the old app and **Import from export zip** in the new
one, or pair the two.

On an iPad, exports go to **Files → On My iPad → Inkeri**.

## How it is put together

- `tauri.conf.json` has the ID, the version and the oldest supported systems.
  `tauri.appstore.conf.json` adds what only the App Store build of the Mac app
  needs: the sandbox (`Entitlements.plist`) and the profile.
- `Info.plist` is merged into both apps, `Info.ios.plist` into the iPad app only.
- The iPad's Xcode project is generated in each run and not kept.
  `PrivacyInfo.xcprivacy` is copied into it. If Apple writes about a missing
  reason for an API (`ITMS-91053`), add it there.
- `scripts/apple/build-mac.sh` and `build-ipad.sh` do the work and also run on
  any Mac with Xcode, given the same variables.
- The icon is drawn in `src-tauri/icons/source`; `just icons` makes the sizes.

## When it fails

| Message | Cause |
| --- | --- |
| This needs an Apple Distribution and a Mac Installer Distribution certificate | `APPLE_CERTIFICATE` is of another type, such as Developer ID, or one has expired |
| The Mac provisioning profile is for … | The profile was made for another ID |
| No profile matching, or profile doesn't include signing certificate | Make the profile again with the current Apple Distribution certificate, then `upload` again |
| The bundle version must be higher | Someone uploaded a higher build number by hand; raise `version` |

Certificates and profiles last a year. To renew, repeat steps 1 (after removing
the old `.key` files), 2 and 4.
