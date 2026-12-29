# Build APK debug Kalimasada Mobile (satu aplikasi, API HTTPS production).
# Hasil: dist/kalimasada-mobile-debug.apk
$ErrorActionPreference = "Stop"
$Flutter = if (Test-Path "C:\Users\daffa\flutter\bin\flutter.bat") {
    "C:\Users\daffa\flutter\bin\flutter.bat"
} else {
    "flutter"
}

Set-Location $PSScriptRoot
New-Item -ItemType Directory -Force -Path "dist" | Out-Null

Write-Host "==> flutter pub get"
& $Flutter pub get
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "==> Build debug Kalimasada Mobile (API: .env.production)"
& $Flutter build apk --debug --flavor production --dart-define=APP_FLAVOR=production
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Copy-Item "build\app\outputs\flutter-apk\app-production-debug.apk" "dist\kalimasada-mobile-debug.apk" -Force

Write-Host ""
Write-Host "Selesai. APK ada di folder dist\:"
Get-ChildItem "dist\kalimasada-mobile-debug.apk" | ForEach-Object {
    "{0}  ({1:N1} MB)" -f $_.FullName, ($_.Length / 1MB)
}
Write-Host ""
Write-Host "Install: adb install -r dist\kalimasada-mobile-debug.apk"
