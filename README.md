# Hondukash POS Desktop

Desktop point-of-sale application built with React, TypeScript, Vite, and Tauri 2.

## Prerequisites

- Node.js 20 or newer and npm
- Rust (stable) installed with [rustup](https://rustup.rs/)
- Tauri's platform dependencies:
  - macOS: Xcode Command Line Tools (`xcode-select --install`)
  - Windows: Microsoft C++ Build Tools and WebView2. See the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

## Local setup

```bash
git clone git@github.com:eaclaya/hondukash.desktop.git
cd hondukash.desktop
npm ci
npm run desktop:dev
```

`desktop:dev` starts the complete Tauri desktop application with Vite hot reload. To run only the browser frontend, use `npm run dev`.

## Quality checks

```bash
npm run lint
npm run build
```

## Production builds

Tauri packages native applications for the operating system on which the build runs. Build Windows installers on Windows and macOS bundles on macOS.

### macOS

```bash
npm ci
npm run build:macos
```

Outputs are written to:

- `src-tauri/target/release/bundle/macos/hondukash.app`
- `src-tauri/target/release/bundle/dmg/*.dmg`

The resulting architecture matches the build machine (`aarch64` on Apple Silicon or `x86_64` on Intel). Distribution outside the local machine requires Apple code signing and notarization.

### Windows

Run from PowerShell or a terminal on a Windows machine:

```powershell
npm ci
npm run build:windows
```

Outputs are written to:

- `src-tauri/target/release/app.exe`
- `src-tauri/target/release/bundle/nsis/*.exe`
- `src-tauri/target/release/bundle/msi/*.msi`

Windows executables cannot be packaged directly on macOS with Tauri's standard bundler. If no Windows development machine is available, run the **Build desktop installers** workflow from the GitHub Actions tab. It builds both platforms and uploads downloadable artifacts.

## Web-only production build

```bash
npm run build
npm run preview
```

The browser build is written to `dist/`; the desktop frontend build is written to `dist-desktop/`.

## Automated releases to DigitalOcean Spaces

Every push to `main` runs the **Build desktop installers** GitHub Actions workflow. It builds universal macOS and Windows x64 installers, stores them as GitHub artifacts, and uploads them to DigitalOcean Spaces under `releases/build-<run number>/` and `releases/latest/`.

Pushing a tag matching `v*` performs the same build using the tag as its versioned folder and also creates a draft GitHub release.

The workflow can also be started manually. Keep **Upload the generated installers to DigitalOcean Spaces** enabled and enter the version/folder name to publish the results of a manual run.

Configure these GitHub repository secrets under **Settings → Secrets and variables → Actions**:

- `DO_SPACES_ACCESS_KEY_ID`
- `DO_SPACES_SECRET_ACCESS_KEY`
- `DO_SPACES_BUCKET`
- `DO_SPACES_REGION` (for example, `nyc3`)

Optionally set the repository variable `DO_SPACES_PREFIX`. It defaults to `releases`.

Create a release by pushing a version tag:

```bash
git tag v0.1.0
git push origin v0.1.0
```

Files are uploaded under both immutable versioned paths and stable latest paths:

```text
releases/v0.1.0/macos/
releases/v0.1.0/windows/
releases/latest/macos/
releases/latest/windows/
```

The workflow does not set an object ACL. Download visibility therefore follows the Space's bucket access configuration.
