# Cross-compiles the Rust server for Android ARM64 (the ThinkPhone). Needs ANDROID_HOME with an NDK installed
# and `rustup target add aarch64-linux-android`. Output: server/target/aarch64-linux-android/release/valida-server
$ErrorActionPreference = 'Stop'
$ndk = Get-ChildItem "$env:ANDROID_HOME\ndk" -Directory | Sort-Object { [version]$_.Name } | Select-Object -Last 1
if (-not $ndk) { throw "no NDK under $env:ANDROID_HOME\ndk" }
$bin = "$($ndk.FullName)\toolchains\llvm\prebuilt\windows-x86_64\bin"
$api = 34  # minimum Android version of the fleet (Android 14)
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = "$bin\aarch64-linux-android$api-clang.cmd"
$env:CC_aarch64_linux_android = "$bin\aarch64-linux-android$api-clang.cmd"
$env:AR_aarch64_linux_android = "$bin\llvm-ar.exe"
Push-Location "$PSScriptRoot\..\server"
try { cargo build --release --target aarch64-linux-android } finally { Pop-Location }
