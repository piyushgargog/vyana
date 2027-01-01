# Building the Android app (Android Studio & Gradle)

Vyana builds Android APKs and AABs locally with **Android Studio and Gradle** — no EAS Cloud account or cloud build queue is required.

The native Gradle project lives in [`android/`](android/) and is tracked in git.

## Prerequisites

1. **JDK 21** (`JAVA_HOME` pointing to your JDK 21 installation).
2. **Android Studio** (or the Android SDK command-line tools) with:
   - Android SDK Platform (matching `compileSdk` in `android/build.gradle`)
   - Android SDK Build-Tools
   - Android NDK
3. **`ANDROID_HOME`** set to your SDK path (e.g. `C:\Users\<you>\AppData\Local\Android\Sdk` on Windows), **or** a local gitignored `apps/mobile/android/local.properties`:
   ```properties
   sdk.dir=C\:\\Users\\<you>\\AppData\\Local\\Android\\Sdk
   ```
4. **Public environment settings** in `apps/mobile/.env.local` (never put secrets in `EXPO_PUBLIC_` variables — they are bundled into the APK):

   | Name | Value |
   |---|---|
   | `EXPO_PUBLIC_SUPABASE_URL` | Supabase cloud project URL |
   | `EXPO_PUBLIC_SUPABASE_ANON_KEY` | Supabase anon (public) key |
   | `EXPO_PUBLIC_API_URL` | Deployed web app URL (`https://vyanahealth.app`, no trailing slash) |
   | `EXPO_PUBLIC_USE_MOCKS` | `false` |

   The service-role key, the TinyFish key and the AI keys belong only to the web deploy.

## Build in Android Studio

1. Open `apps/mobile/android` in **Android Studio**.
2. Wait for Gradle Sync to complete.
3. Choose **Build → Build Bundle(s) / APK(s) → Build APK(s)** (or **Run** with a connected device/emulator).

## Build from the command line (Gradle)

From `apps/mobile/android`:

```powershell
# Windows PowerShell (debug APK)
.\gradlew.bat assembleDebug

# Windows PowerShell (release APK, arm64-v8a only for fast device install)
.\gradlew.bat assembleRelease -PreactNativeArchitectures=arm64-v8a

# Universal release APK (all ABIs)
.\gradlew.bat assembleRelease

# Play Store App Bundle (.aab)
.\gradlew.bat bundleRelease
```

The built APK is written to:
`apps/mobile/android/app/build/outputs/apk/release/app-release.apk`

## Release signing

Release builds read `apps/mobile/android/keystore.properties` (gitignored). Without it, Gradle falls back to the debug keystore so local verification builds still work — **never distribute a debug-signed APK as a production release.**

1. Generate a keystore once (keep it safe and backed up outside git):
   ```bash
   keytool -genkeypair -v -storetype PKCS12 -keystore vyana-release.keystore -alias vyana -keyalg RSA -keysize 2048 -validity 10000
   ```
2. Copy `android/keystore.properties.example` to `android/keystore.properties` and fill in your keystore path, alias, and passwords.
3. Place the `.keystore` file in `apps/mobile/android/app/` (already gitignored).

## Before publishing: check permissions

The 1.0.0 APK accidentally requested `RECORD_AUDIO` and `SYSTEM_ALERT_WINDOW`, neither of which the app uses (issue #377). Both stay blocked with `tools:node="remove"` entries in `android/app/src/main/AndroidManifest.xml`.

1. **Manifest check** (also runs in CI):
   ```bash
   cd apps/mobile
   node ./scripts/check-android-permissions.mjs android/app/src/main/AndroidManifest.xml
   ```
2. **Built APK check** (ground truth):
   ```bash
   aapt dump permissions android/app/build/outputs/apk/release/app-release.apk
   ```
   The output must **not** list `android.permission.RECORD_AUDIO` or `android.permission.SYSTEM_ALERT_WINDOW`.

## Notes on regenerating native files

Avoid running `npx expo prebuild --clean`, as it overwrites custom edits inside `android/` (such as `keystore.properties` release signing in `android/app/build.gradle`). If you add a native library, inspect the manifest/Gradle diff carefully before committing.

## Pitfall: React Compiler

React Compiler (`experiments.reactCompiler`) writes `Symbol.for("react.memo_cache_sentinel")` into compiled components, which clashes with our local `Symbol` icon import and crashes release builds on launch. Keep `experiments.reactCompiler: false` in `app.json` until the icon component is renamed.

## Health stores

- **Android (Health Connect):** built into Android 14+; older Android devices (API 26–33) need Health Connect from the Play Store. `minSdkVersion=26` is set in `android/gradle.properties`.
- **Push notifications:** local dose reminders work without Expo Cloud. Remote push tokens currently expect a project ID or direct Firebase Cloud Messaging (FCM) configuration.
