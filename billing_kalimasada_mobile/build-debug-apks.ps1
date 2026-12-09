# Build 2 APK debug: lokal + production (bisa terpasang bersamaan di HP).
# Hasil: dist/kalimasada-local-debug.apk dan dist/kalimasada-prod-debug.apk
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

Write-Host "==> Build debug LOCAL (API: .env.local)"
& $Flutter build apk --debug --flavor local --dart-define=APP_FLAVOR=local
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Copy-Item "build\app\outputs\flutter-apk\app-local-debug.apk" "dist\kalimasada-local-debug.apk" -Force

Write-Host "==> Build debug PRODUCTION (API: .env.production)"
& $Flutter build apk --debug --flavor production --dart-define=APP_FLAVOR=production
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Copy-Item "build\app\outputs\flutter-apk\app-production-debug.apk" "dist\kalimasada-prod-debug.apk" -Force

Write-Host ""
Write-Host "Selesai. APK ada di folder dist\:"
Get-ChildItem "dist\*.apk" | ForEach-Object {
    "{0}  ({1:N1} MB)" -f $_.FullName, ($_.Length / 1MB)
}
Write-Host ""
Write-Host "Lokal butuh: adb reverse tcp:4555 tcp:4555 (backend npm run dev di PC)."
Write-Host "Install keduanya: adb install -r dist\kalimasada-local-debug.apk"
Write-Host "                 adb install -r dist\kalimasada-prod-debug.apk"
