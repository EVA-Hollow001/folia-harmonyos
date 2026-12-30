# Folia HarmonyOS 双端深度定制示例构建与签名脚本（脱敏模板）
# 使用前请先设置环境变量：
#   $env:OHOS_SDK_JAVA   = "C:\Program Files\Huawei\DevEco Studio\jbr\bin\java.exe"
#   $env:OHOS_SIGN_JAR   = "C:\Program Files\Huawei\DevEco Studio\sdk\default\openharmony\toolchains\lib\hap-sign-tool.jar"
#   $env:OHOS_SIGN_BASE  = "C:\path\to\your-deveco-profile-without-ext"  # 同目录下需有 .p12 / .cer / .p7b
#   $env:OHOS_SIGN_ALIAS = "debugKey"
#   $env:OHOS_SIGN_PWD   = "your-keystore-password"
#
# 说明：
#   1. 先在仓库根目录运行：
#        $env:FOLIA_BUNDLED_SOURCES = 'bodian,fnmusic,kugou,lxmusic,qq,spotify,ytm'
#        $env:ELECTRON = 'true'
#        npx vite build
#   2. 再运行本脚本同步 dist/ 到 entry/src/main/resources/rawfile/web，编译并签名 HAP。

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$webSrc   = Join-Path $repoRoot 'dist'
$webDest  = Join-Path $PSScriptRoot 'entry\src\main\resources\rawfile\web'

if (-not (Test-Path -LiteralPath $webSrc)) {
    throw "未找到前端构建产物: $webSrc，请先执行 npx vite build"
}

if (-not (Test-Path -LiteralPath $webDest)) {
    New-Item -ItemType Directory -Force -Path $webDest | Out-Null
}
robocopy.exe $webSrc $webDest /MIR /NFL /NDL /NJH /NJS /NP | Out-Null

Push-Location $PSScriptRoot
try {
    hvigorw assembleHap --mode module -p product=default -p buildMode=debug --no-daemon
} finally {
    Pop-Location
}

$inHap = Join-Path $PSScriptRoot 'entry\build\default\outputs\default\entry-default-unsigned.hap'
if (-not (Test-Path -LiteralPath $inHap)) {
    throw "未找到未签名 HAP: $inHap"
}

if (-not $env:OHOS_SIGN_BASE -or -not $env:OHOS_SIGN_PWD) {
    Write-Output "已生成未签名 HAP: $inHap（未设置 OHOS_SIGN_BASE / OHOS_SIGN_PWD，跳过自动签名）"
    exit 0
}

$java    = if ($env:OHOS_SDK_JAVA) { $env:OHOS_SDK_JAVA } else { 'java' }
$signJar = if ($env:OHOS_SIGN_JAR) { $env:OHOS_SIGN_JAR } else { 'hap-sign-tool.jar' }
$alias   = if ($env:OHOS_SIGN_ALIAS) { $env:OHOS_SIGN_ALIAS } else { 'debugKey' }
$p12     = $env:OHOS_SIGN_BASE + '.p12'
$cer     = $env:OHOS_SIGN_BASE + '.cer'
$p7b     = $env:OHOS_SIGN_BASE + '.p7b'
$outDir  = Join-Path $PSScriptRoot 'out'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$outHap  = Join-Path $outDir 'Folia-Mobile-harmony-signed.hap'

& $java -jar $signJar sign-app `
    -mode localSign `
    -keyAlias $alias `
    -keyPwd $env:OHOS_SIGN_PWD `
    -appCertFile $cer `
    -profileFile $p7b `
    -inFile $inHap `
    -signAlg SHA256withECDSA `
    -keystoreFile $p12 `
    -keystorePwd $env:OHOS_SIGN_PWD `
    -outFile $outHap `
    -compatibleVersion 26 `
    -signCode 1

Write-Output "签名完成: $outHap"
